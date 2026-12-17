//! Unified diff hunks and NUL-delimited change metadata.

use regex::Regex;
use revu_core::control::has_ascii_control;
use revu_core::input::DiffHunk;
use revu_core::input::repo_contracts::{ChangeStatus, PreparedChange};
use revu_core::path::is_repo_relative_path;
use std::sync::LazyLock;
use thiserror::Error;

static FILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^diff --git (?:"a/(.*)"|a/([^\t]+)) (?:"b/(.*)"|b/(.+))$"#).unwrap()
});
static HUNK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@").unwrap()
});

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DiffParseError {
    #[error("unparseable diff hunk file header")]
    HunkFile,
    #[error("unparseable diff file header: {0}")]
    FileMarker(String),
    #[error("unparseable diff hunk coordinates")]
    Coordinates,
}

#[derive(PartialEq, Eq)]
pub(crate) struct Geometry {
    pub old_start: u64,
    pub old_count: u64,
    pub new_start: u64,
    pub new_count: u64,
}

pub(crate) fn hunk_geometry(line: &str, strict: bool) -> Result<Option<Geometry>, DiffParseError> {
    const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
    let Some(header) = HUNK.captures(line) else {
        return Ok(None);
    };
    let suffix = &line[header.get(0).unwrap().end()..];
    if strict && !suffix.is_empty() && !suffix.starts_with(' ') {
        return Ok(None);
    }
    let number = |index| {
        header.get(index).map_or(Ok(1), |m| {
            m.as_str()
                .parse::<u64>()
                .ok()
                .filter(|&n| n <= MAX_SAFE_INTEGER)
                .ok_or(DiffParseError::Coordinates)
        })
    };
    Ok(Some(Geometry {
        old_start: number(1)?,
        old_count: number(2)?,
        new_start: number(3)?,
        new_count: number(4)?,
    }))
}

pub fn parse_unified_diff(diff: &str) -> Result<Vec<DiffHunk>, DiffParseError> {
    let mut hunks = Vec::new();
    let mut file = String::new();
    let mut hunk: Option<DiffHunk> = None;
    let (mut old_remaining, mut new_remaining, mut new_line) = (0u64, 0u64, 0u64);
    for line in diff
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
    {
        if let Some(active) = &mut hunk {
            active.text.push('\n');
            active.text.push_str(line);
            match line.as_bytes().first() {
                Some(b'\\') => continue,
                Some(b'+') => {
                    active.added_lines.push(new_line);
                    new_line += 1;
                    new_remaining = new_remaining.saturating_sub(1);
                }
                Some(b'-') => old_remaining = old_remaining.saturating_sub(1),
                _ => {
                    old_remaining = old_remaining.saturating_sub(1);
                    new_remaining = new_remaining.saturating_sub(1);
                    new_line += 1;
                }
            }
        } else if line.starts_with("diff --git ") {
            file = FILE
                .captures(line)
                .and_then(|m| {
                    m.get(3)
                        .or_else(|| m.get(4))
                        .map(|item| normalized(item.as_str()))
                })
                .unwrap_or_default();
        } else if let Some(marker) = line.strip_prefix("+++ ") {
            if marker != "/dev/null" {
                let path = marker.split('\t').next().unwrap_or_default();
                file = normalized(
                    path.strip_prefix("b/")
                        .ok_or_else(|| DiffParseError::FileMarker(marker.to_owned()))?,
                );
            }
        } else if let Some(geometry) = hunk_geometry(line, false)? {
            if file.is_empty() {
                return Err(DiffParseError::HunkFile);
            }
            old_remaining = geometry.old_count;
            new_remaining = geometry.new_count;
            new_line = geometry.new_start;
            hunk = Some(DiffHunk {
                file: file.clone(),
                text: line.into(),
                new_start: new_line,
                new_lines: new_remaining,
                added_lines: Vec::new(),
            });
        }
        if old_remaining == 0
            && new_remaining == 0
            && let Some(done) = hunk.take()
        {
            hunks.push(done);
        }
    }
    hunks.extend(hunk);
    Ok(hunks)
}

pub fn parse_name_status(output: &str) -> Vec<PreparedChange> {
    let mut fields = output.split('\0').filter(|field| !field.is_empty());
    let mut changes = Vec::new();
    while let (Some(code), Some(path)) = (fields.next(), fields.next()) {
        use ChangeStatus::*;
        let (status, old_path, new_path) = match code.as_bytes().first() {
            Some(b'A') => (Added, None, Some(path)),
            Some(b'D') => (Deleted, Some(path), None),
            Some(b'R') | Some(b'C') => {
                let Some(destination) = fields.next() else {
                    break;
                };
                (
                    if code.starts_with('R') {
                        Renamed
                    } else {
                        Copied
                    },
                    Some(path),
                    Some(destination),
                )
            }
            _ => (Modified, None, Some(path)),
        };
        changes.push(PreparedChange {
            status,
            old_path: old_path.map(str::to_owned),
            new_path: new_path.map(str::to_owned),
        });
    }
    changes
}

pub fn changed_paths(changes: &[PreparedChange]) -> Vec<String> {
    let mut paths: Vec<_> = changes
        .iter()
        .flat_map(|change| {
            [
                change
                    .old_path
                    .as_deref()
                    .filter(|_| change.status != ChangeStatus::Copied),
                change.new_path.as_deref(),
            ]
        })
        .flatten()
        .map(|path| path.replace('\\', "/"))
        .filter(|path| safe_source_path(path))
        .collect();
    crate::rules::config::js_sort(&mut paths);
    paths.dedup();
    paths
}

pub(crate) fn safe_source_path(path: &str) -> bool {
    safe_git_path(path) && is_repo_relative_path(path) && !path.contains('\0')
}

pub(crate) fn safe_tree_path(path: &str) -> bool {
    safe_source_path(path) && !has_ascii_control(path)
}

pub(crate) fn safe_git_path(path: &str) -> bool {
    !path.contains('\\') && !path.split('/').any(|part| matches!(part, "" | "." | ".."))
}

fn normalized(path: &str) -> String {
    path.strip_prefix('"')
        .and_then(|path| path.strip_suffix('"'))
        .map_or_else(|| path.to_owned(), |path| path.replace("\\\"", "\""))
        .replace('\\', "/")
}
