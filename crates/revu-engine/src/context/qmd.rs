use super::process::{Cancel, capture_streams_observing_spawn, check};
use crate::{
    input::chunk::{js_cmp, sha256},
    memory::learnings::clip_utf16,
};
use revu_core::{child_env::ChildEnv, control::js_whitespace, types::ReviewInput};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use std::{ffi::OsStr, io, process::Command, time::Duration};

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

pub struct QmdOptions<'a> {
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
    let result = capture_streams_observing_spawn(
        Command::new(options.executable)
            .current_dir(&input.cwd)
            .env_clear()
            .envs(options.env)
            .args(["search", &query, "--json", "-n", "5"]),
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
    let Ok(data) = serde_json::from_str(&String::from_utf8_lossy(&raw)) else {
        warn("qmd context unavailable: unavailable or malformed");
        return Ok(None);
    };
    Ok(normalize(data))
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

fn normalize(data: Value) -> Option<QmdEvidence> {
    let rows = data
        .as_array()
        .or_else(|| data.get("results")?.as_array())?;
    let mut normalized: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let field = |name| row.get(name).and_then(Value::as_str).unwrap_or_default();
            let file = field("file");
            let snippet = field("snippet");
            if file.is_empty() || snippet.is_empty() {
                return None;
            }
            let uri = if file.starts_with("qmd://") {
                clean(file, 1000)
            } else {
                format!("qmd://{}", clean(file, 1000))
            };
            let hit = QmdHit {
                uri,
                title: clean(field("title"), 300),
                snippet: clean(snippet, 2000),
                context: clean(field("context"), 300),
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
