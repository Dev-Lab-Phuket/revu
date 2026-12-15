//! Old-to-new line relocation and side-specific unified-diff coordinates.

use super::parse::{hunk_geometry, parse_name_status, parse_unified_diff, safe_source_path};
use crate::input::git::{Git, GitOptions, is_git_object_id};
use crate::input::reviewed_source::REVIEWED_SOURCE_BYTES;
use revu_core::input::repo_contracts::{ChangeStatus, PreparedChange};
use serde::{Deserialize, Serialize};
use std::path::Path;

const DIFF_BYTES: usize = 8 * 1024 * 1024;

fn git_options(stdout_limit: usize) -> GitOptions<'static> {
    GitOptions {
        stdout_limit: Some(stdout_limit),
        timeout: Some(std::time::Duration::from_secs(10)),
        ..GitOptions::default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LineMapStatus {
    Unchanged,
    Changed,
    Deleted,
    Renamed,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MapStatus {
    Unchanged,
    Moved,
    InChangedHunk,
    Deleted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum DiffSide {
    Left,
    Right,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffPosition<'a> {
    pub path: Option<&'a str>,
    pub line: u64,
    pub side: DiffSide,
    pub position: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MappedLine {
    pub line: u64,
    pub status: MapStatus,
}

#[derive(Debug)]
pub struct LineMapResult {
    pub status: LineMapStatus,
    pub new_path: Option<String>,
    pub change: Option<PreparedChange>,
    old_path: Option<String>,
    hunks: Vec<OldHunk>,
}

#[derive(Debug)]
struct OldHunk {
    old_start: u64,
    old_lines: u64,
    new_start: u64,
    new_lines: u64,
    rows: Vec<(u8, u64)>,
}

impl LineMapResult {
    fn unknown(old_path: Option<&str>, change: Option<PreparedChange>) -> Self {
        Self {
            status: LineMapStatus::Unknown,
            new_path: None,
            change,
            old_path: old_path.map(str::to_owned),
            hunks: Vec::new(),
        }
    }

    /// The old-to-new reference treats an insertion boundary as preceding the insertion.
    pub fn map_line(&self, old_line: u64) -> MappedLine {
        if self.status == LineMapStatus::Deleted {
            // The reference has no relocation hunks for an entirely deleted file.
            return MappedLine {
                line: old_line,
                status: MapStatus::Unchanged,
            };
        }
        let mut shift = 0i128;
        for h in &self.hunks {
            if old_line >= h.old_start && old_line < h.old_start + h.old_lines {
                let (mut old, mut new) = (h.old_start, h.new_start);
                for &(kind, _) in &h.rows {
                    if kind == b' ' && old == old_line {
                        return MappedLine {
                            line: new,
                            status: MapStatus::Unchanged,
                        };
                    }
                    if kind == b'-' && old == old_line {
                        break;
                    }
                    old += u64::from(kind != b'+');
                    new += u64::from(kind != b'-');
                }
                return MappedLine {
                    line: h.new_start.max(1),
                    status: MapStatus::InChangedHunk,
                };
            }
            if old_line < h.old_start || (h.old_lines == 0 && old_line == h.old_start) {
                break;
            }
            shift += i128::from(h.new_lines) - i128::from(h.old_lines);
        }
        MappedLine {
            line: u64::try_from(i128::from(old_line) + shift).unwrap_or(old_line),
            status: if shift == 0 {
                MapStatus::Unchanged
            } else {
                MapStatus::Moved
            },
        }
    }

    pub fn diff_position(&self, side: DiffSide, line: u64) -> Option<DiffPosition<'_>> {
        for h in &self.hunks {
            let mut current = match side {
                DiffSide::Left => h.old_start,
                DiffSide::Right => h.new_start,
            };
            for &(kind, position) in &h.rows {
                if matches!(
                    (side, kind),
                    (DiffSide::Left, b'+') | (DiffSide::Right, b'-')
                ) {
                    continue;
                }
                if current == line {
                    let path = match side {
                        DiffSide::Left => self.old_path.as_deref(),
                        DiffSide::Right => self.new_path.as_deref(),
                    };
                    return Some(DiffPosition {
                        path,
                        line,
                        side,
                        position,
                    });
                }
                current += 1;
            }
        }
        None
    }
}

pub fn map_old_to_new(
    git: &Git,
    repo: &Path,
    old_sha: &str,
    new_sha: &str,
    old_path: &str,
) -> LineMapResult {
    if !safe_source_path(old_path) {
        return LineMapResult::unknown(None, None);
    }
    let options = git_options(DIFF_BYTES);
    let Some((old, new)) = git
        .resolve_commit(repo, old_sha, options)
        .ok()
        .zip(git.resolve_commit(repo, new_sha, options).ok())
    else {
        return LineMapResult::unknown(Some(old_path), None);
    };
    let statuses = git.text(
        repo,
        &["diff", "--find-renames", "--name-status", "-z", &old, &new],
        options,
    );
    let Ok(Some(statuses)) = statuses else {
        return LineMapResult::unknown(Some(old_path), None);
    };
    let change = parse_name_status(&statuses).into_iter().find(|change| {
        change.old_path.as_deref() == Some(old_path)
            || (matches!(change.status, ChangeStatus::Added | ChangeStatus::Modified)
                && change.new_path.as_deref() == Some(old_path))
    });
    let deleted = change
        .as_ref()
        .is_some_and(|c| c.status == ChangeStatus::Deleted);
    let new_path = if deleted {
        None
    } else {
        Some(
            change
                .as_ref()
                .and_then(|c| c.new_path.as_deref())
                .unwrap_or(old_path),
        )
    };
    if new_path.is_some_and(|path| !safe_source_path(path)) {
        return LineMapResult::unknown(Some(old_path), change);
    }
    let mut args = vec![
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "-U0",
        &old,
        &new,
        "--",
        old_path,
    ];
    if let Some(path) = new_path.filter(|&path| path != old_path) {
        args.push(path);
    }
    let parsed = git
        .bytes(repo, &args, options)
        .ok()
        .flatten()
        .and_then(|bytes| parse_mapping(&bytes));
    let Some(hunks) = parsed else {
        return LineMapResult::unknown(Some(old_path), change);
    };
    let status = if deleted {
        LineMapStatus::Deleted
    } else if change
        .as_ref()
        .is_some_and(|c| c.status == ChangeStatus::Renamed)
    {
        LineMapStatus::Renamed
    } else if hunks.is_empty() {
        LineMapStatus::Unchanged
    } else {
        LineMapStatus::Changed
    };
    LineMapResult {
        status,
        new_path: new_path.map(str::to_owned),
        change,
        old_path: Some(old_path.to_owned()),
        hunks,
    }
}

pub fn map_blob_to_blob(git: &Git, repo: &Path, old_blob: &str, new_blob: &str) -> LineMapResult {
    let unknown = || LineMapResult::unknown(None, None);
    let options = git_options(DIFF_BYTES);
    for oid in [old_blob, new_blob] {
        if !is_git_object_id(oid)
            || !git
                .bytes(
                    repo,
                    &["cat-file", "-e", &format!("{oid}^{{blob}}")],
                    options,
                )
                .is_ok_and(|out| out.is_some())
        {
            return unknown();
        }
        let size = git
            .text(repo, &["cat-file", "-s", oid], git_options(128))
            .ok()
            .flatten()
            .and_then(|text| text.trim().parse::<usize>().ok());
        if !size.is_some_and(|n| n <= REVIEWED_SOURCE_BYTES) {
            return unknown();
        }
        let bytes = git
            .bytes(
                repo,
                &["cat-file", "blob", oid],
                git_options(REVIEWED_SOURCE_BYTES),
            )
            .ok()
            .flatten();
        if !bytes.is_some_and(|bytes| !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok()) {
            return unknown();
        }
    }
    let parsed = git
        .bytes(
            repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "-U0",
                old_blob,
                new_blob,
            ],
            options,
        )
        .ok()
        .flatten()
        .and_then(|bytes| parse_mapping(&bytes));
    let Some(hunks) = parsed else {
        return unknown();
    };
    LineMapResult {
        status: if hunks.is_empty() {
            LineMapStatus::Unchanged
        } else {
            LineMapStatus::Changed
        },
        new_path: None,
        change: None,
        old_path: None,
        hunks,
    }
}

fn parse_mapping(bytes: &[u8]) -> Option<Vec<OldHunk>> {
    let diff = std::str::from_utf8(bytes).ok()?;
    if diff.contains('\0')
        || diff.lines().any(|line| {
            (line.starts_with("Binary files ") && line.ends_with(" differ"))
                || line == "GIT binary patch"
        })
    {
        return None;
    }
    let shared = parse_unified_diff(diff).ok()?;
    let mut hunks: Vec<OldHunk> = Vec::new();
    let mut position = 0;
    let mut active = false;
    let mut started = false;
    for line in diff.lines() {
        if line.starts_with("diff --git ") {
            started = false;
            active = false;
        } else if let Some(geometry) = hunk_geometry(line, false).ok()? {
            position = if started { position + 1 } else { 0 };
            started = true;
            active = true;
            hunks.push(OldHunk {
                old_start: geometry.old_start,
                old_lines: geometry.old_count,
                new_start: geometry.new_start,
                new_lines: geometry.new_count,
                rows: Vec::new(),
            });
        } else if active {
            position += 1;
            match line.as_bytes().first().copied() {
                Some(kind @ (b' ' | b'+' | b'-')) => hunks.last_mut()?.rows.push((kind, position)),
                Some(b'\\') => {}
                _ => active = false,
            }
        }
    }
    if shared.len() != hunks.len()
        || hunks.iter().any(|h| {
            h.rows.iter().filter(|(kind, _)| *kind != b'+').count() as u64 != h.old_lines
                || h.rows.iter().filter(|(kind, _)| *kind != b'-').count() as u64 != h.new_lines
        })
    {
        return None;
    }
    Some(hunks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_rules_context_positions_and_parser_disagreement() {
        let diff = "diff --git a/a b/a\n@@ -2,3 +2,3 @@\n a\n-b\n+c\n d\n@@ -8 +8,2 @@\n e\n+f\n";
        let map = LineMapResult {
            status: LineMapStatus::Changed,
            new_path: Some("a".into()),
            old_path: Some("a".into()),
            change: None,
            hunks: parse_mapping(diff.as_bytes()).unwrap(),
        };
        assert_eq!(
            map.map_line(4),
            MappedLine {
                line: 4,
                status: MapStatus::Unchanged
            }
        );
        assert_eq!(map.diff_position(DiffSide::Left, 3).unwrap().position, 2);
        assert_eq!(map.diff_position(DiffSide::Right, 3).unwrap().position, 3);
        assert_eq!(map.diff_position(DiffSide::Right, 9).unwrap().position, 7);
        assert!(map.diff_position(DiffSide::Left, 9).is_none());
        let broken = "diff --git a/a b/a\n@@ -1,2 +1,2 @@\n@@ -1 +1 @@\n-a\n+b\n";
        assert!(parse_mapping(broken.as_bytes()).is_none());
    }
}
