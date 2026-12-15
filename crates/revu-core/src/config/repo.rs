use super::schema::{apply, login_field, repo_rule, runtime_rule, transform_repo};
use super::{BUILT_INS, Config, ConfigError};
use crate::rules::config::{RepoConfigSource, resolve_repo_config};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

const MAX_REPO_CONFIG_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct RepoRuntime {
    pub overrides: Value,
    pub diagnostics: Vec<String>,
}

pub fn repo_runtime_overrides(root: &Path) -> RepoRuntime {
    repo_runtime_overrides_with(|file| read_repo_config(&root.join(file)))
}

fn read_repo_config(path: &Path) -> io::Result<Option<String>> {
    let invalid = |message| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{}: {message}", path.display()),
        )
    };
    match fs::symlink_metadata(path) {
        Ok(info) if !info.is_file() => return Err(invalid("expected a regular file")),
        Ok(_) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if !info.is_file() {
        return Err(invalid("expected a regular file"));
    }
    let too_large = || invalid("repository config exceeds 1 MiB");
    if info.len() > MAX_REPO_CONFIG_BYTES {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    file.take(MAX_REPO_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_REPO_CONFIG_BYTES {
        return Err(too_large());
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| invalid("expected UTF-8"))
}

pub fn repo_runtime_overrides_with(
    read: impl FnMut(&str) -> io::Result<Option<String>>,
) -> RepoRuntime {
    let mut result = RepoRuntime {
        overrides: json!({}),
        diagnostics: Vec::new(),
    };
    let selected = match resolve_repo_config(".revu.yaml", read) {
        Ok(Some(config)) if config.source == RepoConfigSource::Yaml => config,
        Ok(_) => return result,
        Err(error) => {
            result
                .diagnostics
                .push(format!("Repo config ignored: {error}"));
            return result;
        }
    };
    result.diagnostics = selected
        .ignored
        .iter()
        .map(|path| format!("{}: ignored {path}", selected.path))
        .collect();
    match parse_runtime(&selected.text) {
        Ok(overrides) => result.overrides = overrides,
        Err(error) => result
            .diagnostics
            .push(format!("{}: revu ignored: {error}", selected.path)),
    }
    result
}

fn parse_runtime(text: &str) -> Result<Value, ConfigError> {
    let value: Value =
        serde_yaml_ng::from_str(text).map_err(|e| ConfigError::Invalid(e.to_string()))?;
    let revu = &value["revu"];
    if !revu.is_object() && !revu.is_array() {
        return Ok(json!({}));
    }
    let mut overrides = apply(&runtime_rule(), Some(revu), "revu")?.unwrap();
    login_field(&mut overrides, "revu")?;
    if let Some(agents) = overrides["agents"].as_array() {
        let mut names = HashSet::new();
        for (i, agent) in agents.iter().enumerate() {
            if !names.insert(agent["name"].as_str().unwrap().to_ascii_lowercase()) {
                return Err(ConfigError::Invalid(format!(
                    "revu.agents[{i}]: agent names must be unique"
                )));
            }
        }
    }
    Ok(overrides)
}

pub fn apply_repo_runtime_overrides(
    repo: Option<&Value>,
    root: &Path,
    overrides: &Value,
) -> Result<Option<Value>, ConfigError> {
    let runtime = apply(&runtime_rule(), Some(overrides), "revu")?.unwrap();
    if repo.is_none() && runtime.as_object().unwrap().is_empty() {
        return Ok(None);
    }
    let mut input = repo
        .cloned()
        .unwrap_or_else(|| json!({"path":root.to_string_lossy()}));
    let input_object = input
        .as_object_mut()
        .ok_or_else(|| ConfigError::Invalid("repo: expected object".into()))?;
    for (key, value) in runtime.as_object().unwrap() {
        input_object.insert(key.clone(), value.clone());
    }
    let mut resolved = apply(&repo_rule(), Some(&input), "repo")?.unwrap();
    transform_repo(&mut resolved, "repo")?;
    if let Some(agents) = input.get("agents") {
        resolved["agents"] = agents.clone();
    }
    Ok(Some(resolved))
}

pub fn resolve_repo_runtime_config(
    config: &Config,
    repo: Option<&Value>,
    root: &Path,
) -> Result<(Option<Value>, Vec<String>), ConfigError> {
    let runtime = repo_runtime_overrides(root);
    if let Some(profile) = runtime.overrides["profile"].as_str()
        && !BUILT_INS.contains(&profile)
        && config["profiles"].get(profile).is_none()
    {
        return Err(ConfigError::Invalid(format!(
            "unknown profile \"{profile}\" in {}/.revu.yaml",
            root.display()
        )));
    }
    let effective = apply_repo_runtime_overrides(repo, root, &runtime.overrides)?;
    Ok((effective, runtime.diagnostics))
}
