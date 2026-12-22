//! Host and repository configuration are distinct trust boundaries.
mod repo;
mod routing;
mod schema;

use crate::path::{canonical_path, expand_path, lexical_absolute};
pub use repo::{
    RepoRuntime, apply_repo_runtime_overrides, repo_runtime_overrides, repo_runtime_overrides_with,
    resolve_repo_runtime_config,
};
pub use routing::{DIRECT_MIGRATION, direct_url};
pub use schema::{
    DEFAULT_DECISION_HTTP_URL, MAX_QMD_COLLECTIONS, parse_decision_http_url, valid_qmd_collection,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("could not read config: {0}")]
    Read(#[from] std::io::Error),
    #[error("could not parse TOML: {0}")]
    Parse(#[from] toml::de::Error),
    #[error("{0}")]
    Invalid(String),
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(transparent)]
pub struct Config {
    value: Value,
    // Host paths must be resolved before selecting any repository checkout.
    // Keep the configured string unchanged in the public config representation.
    #[serde(skip)]
    github_app_key: PathBuf,
}
impl Config {
    pub fn as_value(&self) -> &Value {
        &self.value
    }

    pub fn github_app_key(&self) -> &Path {
        &self.github_app_key
    }
}
impl std::ops::Deref for Config {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.value
    }
}

pub fn default_config_dir(home: Option<&Path>, xdg: Option<&Path>) -> PathBuf {
    if let Some(xdg) = xdg {
        // XDG's explicitly empty value is not treated as an absent override.
        return if xdg.as_os_str().is_empty() {
            PathBuf::from("/revu")
        } else {
            xdg.join("revu")
        };
    }
    match home {
        None => PathBuf::from(".config/revu"),
        Some(home) if home == Path::new(".") => PathBuf::from(".config/revu"),
        Some(home) if home.as_os_str().is_empty() => PathBuf::from("/.config/revu"),
        Some(home) => home.join(".config/revu"),
    }
}

pub fn default_config_path(home: Option<&Path>, xdg: Option<&Path>) -> PathBuf {
    default_config_dir(home, xdg).join("config.toml")
}

pub fn load_config(
    explicit: Option<&Path>,
    home: Option<&Path>,
    xdg: Option<&Path>,
    cwd: &Path,
) -> Result<Config, ConfigError> {
    let default = default_config_path(home, xdg);
    let path = cwd.join(explicit.unwrap_or(&default));
    match fs::read_to_string(path) {
        Ok(data) => {
            let mut raw: toml::Table = toml::from_str(&data)?;
            // An implicit checkout-relative config cannot authorize host QMD access.
            if explicit.is_none()
                && default.is_relative()
                && let Some(context) = raw.get_mut("context").and_then(toml::Value::as_table_mut)
            {
                context.remove("qmd");
                context.remove("qmd_collections");
            }
            resolve_config(toml_to_json(toml::Value::Table(raw)), home, cwd)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            resolve_config(json!({}), home, cwd)
        }
        Err(error) => Err(error.into()),
    }
}

pub fn parse_config(text: &str, home: Option<&Path>, cwd: &Path) -> Result<Config, ConfigError> {
    let raw: toml::Table = toml::from_str(text)?;
    resolve_config(toml_to_json(toml::Value::Table(raw)), home, cwd)
}

fn toml_to_json(value: toml::Value) -> Value {
    match value {
        toml::Value::String(v) => Value::String(v),
        toml::Value::Integer(v) => json!(v),
        toml::Value::Boolean(v) => json!(v),
        // JSON cannot represent these numbers. Keep the key present so typed
        // fields reject it, while the schema can strip unknown keys as usual.
        toml::Value::Float(v) if !v.is_finite() => Value::Null,
        toml::Value::Float(v) => json!(v),
        toml::Value::Datetime(_) => Value::Null,
        toml::Value::Array(v) => Value::Array(v.into_iter().map(toml_to_json).collect()),
        toml::Value::Table(v) => {
            Value::Object(v.into_iter().map(|(k, v)| (k, toml_to_json(v))).collect())
        }
    }
}

pub(crate) const OVERRIDES: [&str; 5] = [
    "samples",
    "chunk_max_files",
    "chunk_max_lines",
    "max_tool_reads",
    "reviewers",
];
const BUILT_INS: [&str; 5] = ["standard", "deep", "quick", "triage", "scan"];

fn resolve_config(mut raw: Value, home: Option<&Path>, cwd: &Path) -> Result<Config, ConfigError> {
    let has_profile = raw["review"].get("profile").is_some();
    // loadConfig in the reference spreads the raw review into an object before
    // validation. Non-table review values therefore contribute no known fields.
    if raw.get("review").is_some_and(|review| !review.is_object()) {
        raw["review"] = json!({});
    }
    let overrides = |raw: &Value| {
        OVERRIDES
            .into_iter()
            .filter(|key| raw.get(key).is_some())
            .collect::<Vec<_>>()
    };
    let review_overrides = overrides(&raw["review"]);
    let profile_overrides: serde_json::Map<_, _> = raw["profiles"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, profile)| {
            let keys = overrides(profile);
            (!keys.is_empty()).then(|| (name.clone(), json!(keys)))
        })
        .collect();
    let mut aliases = Vec::new();
    if let Some(review) = raw.get_mut("review").and_then(Value::as_object_mut) {
        if let Some(legacy) = review.get("min_severity").cloned() {
            aliases.push("min_severity");
            review.insert("inline_min_severity".into(), legacy);
            review.insert("nitpicks".into(), json!(true));
        }
        if let Some(legacy) = review.get("max_comments").cloned() {
            aliases.push("max_comments");
            review.insert("max_inline".into(), legacy);
        }
    }
    routing::check_engine_migration(&raw["engine"])?;
    let mut parsed = schema::host(&raw)?;
    routing::validate(&mut parsed["engine"])?;
    parsed["review_explicit_overrides"] = json!(review_overrides);
    parsed["profile_explicit_overrides"] = json!(profile_overrides);
    parsed["legacy_review_keys"] = json!(aliases);
    parsed["review_profile_explicit"] = json!(has_profile);
    let profiles = parsed["profiles"].clone();
    let known = |name: &str| BUILT_INS.contains(&name) || profiles.get(name).is_some();
    if !known(parsed["review"]["profile"].as_str().unwrap()) {
        return Err(ConfigError::Invalid(
            "review.profile: unknown review profile".into(),
        ));
    }
    let repos = parsed["repos"].as_array_mut().unwrap();
    for (i, repo) in repos.iter_mut().enumerate() {
        if repo["profile"].as_str().is_some_and(|v| !known(v)) {
            return Err(ConfigError::Invalid(format!(
                "repos[{i}].profile: unknown repo profile"
            )));
        }
        let canon = |v: &Value| {
            canonical_path(v.as_str().unwrap(), home, cwd)
                .to_string_lossy()
                .into_owned()
        };
        repo["path"] = json!(canon(&repo["path"]));
        repo["linked"] = json!(
            repo["linked"]
                .as_array()
                .unwrap()
                .iter()
                .map(canon)
                .collect::<Vec<_>>()
        );
    }
    if repos
        .iter()
        .any(|repo| !repo["linked"].as_array().unwrap().is_empty())
    {
        let mut paths = HashMap::new();
        for (i, repo) in repos.iter().enumerate() {
            if let Some(old) = paths.insert(repo["path"].as_str().unwrap(), i) {
                return Err(ConfigError::Invalid(format!(
                    "repos[{i}].path duplicates canonical repos[{old}].path"
                )));
            }
        }
        for (i, repo) in repos.iter().enumerate() {
            let mut links = HashMap::new();
            for (j, link) in repo["linked"].as_array().unwrap().iter().enumerate() {
                let link = link.as_str().unwrap();
                let problem = if repo["path"] == link {
                    Some("must not reference itself".into())
                } else if let Some(old) = links.insert(link, j) {
                    Some(format!("duplicates linked[{old}]"))
                } else if !paths.contains_key(link) {
                    Some("must reference a configured repo".into())
                } else {
                    None
                };
                if let Some(problem) = problem {
                    return Err(ConfigError::Invalid(format!(
                        "repos[{i}].linked[{j}] {problem}"
                    )));
                }
            }
        }
    }
    let github_app_key = expand_path(
        parsed["github"]["private_key_path"]
            .as_str()
            .expect("validated key path"),
        home,
        cwd,
    );
    let github_app_key = lexical_absolute(&github_app_key, cwd);
    Ok(Config {
        value: parsed,
        github_app_key,
    })
}
