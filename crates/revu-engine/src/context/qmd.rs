use super::process::{Cancel, capture, capture_streams_observing_spawn, check};
use crate::{
    cli::local_repo::qmd_repo_identity,
    input::{
        chunk::{js_cmp, sha256},
        git::{Git, GitOptions},
    },
    memory::learnings::clip_utf16,
};
use revu_core::{
    child_env::ChildEnv,
    config::{MAX_QMD_COLLECTIONS, valid_qmd_collection},
    control::js_whitespace,
    types::ReviewInput,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use std::{ffi::OsStr, io, path::Path, process::Command, time::Duration};

pub const QMD_RESULT_LIMIT: usize = 5;
pub const QMD_QUERY_MAX_BYTES: usize = 1_000;
pub const QMD_EVIDENCE_MAX_BYTES: usize = 8_000;
pub const QMD_RAW_STDOUT_MAX_BYTES: usize = 16_000;
pub const QMD_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QmdHit {
    pub uri: String,
    pub title: String,
    pub snippet: String,
    pub context: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QmdEvidence {
    pub hits: Vec<QmdHit>,
    pub digest: String,
}

/// A nonempty, validated set of collection arguments for one repository.
pub struct QmdScope(Vec<String>);

impl QmdScope {
    pub fn new(names: Vec<String>) -> Option<Self> {
        ((1..=MAX_QMD_COLLECTIONS).contains(&names.len())
            && names.iter().all(|name| valid_qmd_collection(name)))
        .then_some(Self(names))
    }

    pub fn resolve(
        host_context: &Value,
        git: &Git,
        cwd: &std::path::Path,
        expected_repo: Option<&str>,
        options: GitOptions<'_>,
    ) -> Option<Self> {
        let mappings = host_context["qmd_collections"].as_object()?;
        if host_context["qmd"] != true || mappings.is_empty() {
            return None;
        }
        let repo = qmd_repo_identity(git, cwd, options)?;
        if expected_repo.is_some_and(|expected| expected != repo) {
            return None;
        }
        let names = mappings.get(&repo)?.as_array()?;
        Self::new(
            names
                .iter()
                .map(|name| name.as_str().map(str::to_owned))
                .collect::<Option<_>>()?,
        )
    }

    pub fn collections(&self) -> &[String] {
        &self.0
    }
}

pub struct QmdOptions<'a> {
    pub scope: &'a QmdScope,
    pub executable: &'a OsStr,
    pub env: &'a ChildEnv,
    pub timeout: Duration,
    pub cancelled: Cancel<'a>,
}

pub fn qmd_evidence(
    input: &ReviewInput,
    options: QmdOptions<'_>,
    warn: impl FnMut(&str),
) -> io::Result<Option<QmdEvidence>> {
    evidence_observing_spawn(input, options, warn, |_| {})
}

#[cfg(feature = "test-support")]
pub fn qmd_evidence_observing_spawn(
    input: &ReviewInput,
    options: QmdOptions<'_>,
    warn: impl FnMut(&str),
    spawned: impl FnOnce(u32),
) -> io::Result<Option<QmdEvidence>> {
    evidence_observing_spawn(input, options, warn, spawned)
}

fn evidence_observing_spawn(
    input: &ReviewInput,
    options: QmdOptions<'_>,
    mut warn: impl FnMut(&str),
    spawned: impl FnOnce(u32),
) -> io::Result<Option<QmdEvidence>> {
    check(options.cancelled)?;
    let query = qmd_query(&input.changed_files);
    if query.is_empty() {
        return Ok(None);
    }
    if !host_index_exists(options.env) {
        warn("qmd context unavailable: host index missing");
        return Ok(None);
    }
    let mut command = host_command(options.executable, options.env);
    command
        .args(["search", "--json", "-n"])
        .arg(QMD_RESULT_LIMIT.to_string());
    for collection in options.scope.collections() {
        command.args(["-c", collection]);
    }
    // Changed paths are positional data, never CLI flags.
    command.args(["--", &query]);
    let result = capture_streams_observing_spawn(
        &mut command,
        options.timeout,
        QMD_RAW_STDOUT_MAX_BYTES,
        options.cancelled,
        false,
        spawned,
    );
    check(options.cancelled)?;
    let raw = match result {
        Ok((status, bytes, _, false)) if status.success() => bytes,
        Ok((_, _, _, false)) => {
            warn("qmd context unavailable: search failed");
            return Ok(None);
        }
        Err(e) if e.kind() == io::ErrorKind::Interrupted => return Err(e),
        _ => {
            warn("qmd context unavailable: unavailable or malformed");
            return Ok(None);
        }
    };
    let Ok(data) = serde_json::from_slice(&raw) else {
        warn("qmd context unavailable: unavailable or malformed");
        return Ok(None);
    };
    Ok(normalize(data, options.scope))
}

fn host_command(executable: &OsStr, env: &ChildEnv) -> Command {
    let mut command = Command::new(executable);
    // Do not run in the reviewed checkout or autodiscover a project index.
    command
        .current_dir("/")
        .env_clear()
        .envs(env)
        .env_remove("INDEX_PATH")
        .args(["--index", "index"]);
    if let Some(path) = env.get(OsStr::new("PATH")) {
        let absolute = std::env::split_paths(path).filter(|dir| dir.is_absolute());
        let path = std::env::join_paths(absolute)
            .ok()
            .filter(|path| !path.is_empty());
        command.env("PATH", path.unwrap_or_else(|| "/usr/bin:/bin".into()));
    }
    command
}

// Match the named index used by host_command without asking QMD to open it:
// even a search or collection listing would initialize a missing database.
fn host_index_exists(env: &ChildEnv) -> bool {
    let path = |name| env.get(OsStr::new(name)).filter(|value| !value.is_empty());
    let cache = path("XDG_CACHE_HOME")
        .map(|dir| Path::new("/").join(dir))
        .or_else(|| path("HOME").map(|home| Path::new("/").join(home).join(".cache")));
    cache.is_some_and(|dir| dir.join("qmd/index.sqlite").is_file())
}

pub enum QmdCollectionHealth {
    Unavailable,
    Available(Option<usize>),
}

/// Inspect only an authorized collection. Discard all subprocess text.
pub fn collection_health(options: &QmdOptions<'_>, collection: &str) -> QmdCollectionHealth {
    use QmdCollectionHealth::{Available, Unavailable};
    if !options
        .scope
        .collections()
        .iter()
        .any(|name| name == collection)
        || !host_index_exists(options.env)
    {
        return Unavailable;
    }
    let run = |args: &[&str]| {
        capture(
            host_command(options.executable, options.env).args(args),
            options.timeout,
            QMD_RAW_STDOUT_MAX_BYTES,
            options.cancelled,
        )
    };
    let Ok((status, bytes, truncated)) = run(&["ls", collection]) else {
        return Unavailable;
    };
    if truncated {
        return match run(&["collection", "show", collection]) {
            Ok((status, _, false)) if status.success() => Available(None),
            _ => Unavailable,
        };
    }
    if !status.success() {
        return Unavailable;
    }
    let count = std::str::from_utf8(&bytes).ok().and_then(|text| {
        if text.trim_end() == format!("No files found in collection: {collection}") {
            return Some(0);
        }
        let prefix = format!("  qmd://{collection}/");
        let mut count = 0;
        for line in text.lines() {
            let (metadata, path) = line.split_once(&prefix)?;
            if metadata.is_empty() || path.is_empty() {
                return None;
            }
            count += 1;
        }
        (count > 0).then_some(count)
    });
    Available(count)
}

pub fn qmd_query(files: &[String]) -> String {
    let mut files: Vec<_> = files
        .iter()
        .map(|file| clean(file, 500))
        .filter(|file| !file.is_empty())
        .collect();
    files.sort_by(|a, b| js_cmp(a, b));
    files.dedup();
    let mut query = String::new();
    for file in files {
        let delimiter = !query.is_empty();
        if query.len() + usize::from(delimiter) + file.len() > QMD_QUERY_MAX_BYTES {
            break;
        }
        if delimiter {
            query.push(' ');
        }
        query.push_str(&file);
    }
    query
}

fn normalize(data: Value, scope: &QmdScope) -> Option<QmdEvidence> {
    let rows = data
        .as_array()
        .or_else(|| data.get("results")?.as_array())?;
    let mut normalized: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let field = |name| row.get(name).and_then(Value::as_str).unwrap_or_default();
            let file = field("file");
            let snippet = field("snippet");
            if snippet.is_empty() || !authorized_uri(file, scope) {
                return None;
            }
            let hit = QmdHit {
                uri: file.to_owned(),
                title: clean(field("title"), 300),
                snippet: clean(snippet, 2000),
                // QMD mixes index-wide and collection context without provenance.
                context: String::new(),
            };
            Some((serde_json::to_string(&hit).ok()?, hit))
        })
        .collect();
    normalized.sort_by(|a, b| js_cmp(&a.0, &b.0));
    normalized.dedup_by(|a, b| a.0 == b.0);
    let mut hits = Vec::new();
    let mut keys = Vec::new();
    let mut bytes = 2;
    for (key, hit) in normalized.into_iter().take(QMD_RESULT_LIMIT) {
        bytes += key.len() + usize::from(!hits.is_empty());
        if bytes > QMD_EVIDENCE_MAX_BYTES {
            break;
        }
        hits.push(hit);
        keys.push(key);
    }
    if hits.is_empty() {
        return None;
    }
    let payload = format!("{{\"hits\":[{}]}}", keys.join(","));
    Some(QmdEvidence {
        hits,
        digest: sha256(payload),
    })
}

fn authorized_uri(uri: &str, scope: &QmdScope) -> bool {
    let Some((collection, path)) = uri
        .strip_prefix("qmd://")
        .and_then(|rest| rest.split_once('/'))
    else {
        return false;
    };
    // QMD prints filenames literally, so `#`, `?` and `%` are ordinary characters.
    // Still refuse escapes that a later decoder could read as path syntax.
    let lower = path.to_ascii_lowercase();
    scope.collections().iter().any(|name| name == collection)
        && uri.encode_utf16().count() <= 1000
        && !path.chars().any(char::is_control)
        && !path.contains(['\\', '`', '<', '>'])
        && !["%2e", "%2f", "%5c"]
            .iter()
            .any(|escape| lower.contains(escape))
        && path
            .split('/')
            .all(|part| !matches!(part.trim_matches(js_whitespace), "" | "." | ".."))
}

fn clean(value: &str, max: usize) -> String {
    let value: String = value
        .chars()
        .map(|c| if c.is_ascii_control() { ' ' } else { c })
        .collect();
    let value = value
        .replace("<!--", "< !--")
        .replace("-->", "-- >")
        .replace("```", "` ` `");
    clip_utf16(value.trim_matches(js_whitespace), max).into()
}
