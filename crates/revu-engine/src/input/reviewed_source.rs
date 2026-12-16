//! Read reviewed bytes from a pinned Git object or a captured snapshot.

use super::git::{Git, GitError, GitOptions, check_cancelled, is_git_object_id, tree_fields};
use crate::diff::parse::{hunk_geometry, safe_source_path};
use revu_core::control::has_ascii_control;
use revu_core::input::DiffHunk;
use revu_core::input::repo_contracts::BaseTreeReadOutcome;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::{Duration, Instant};

/// Result of a bounded, no-follow checkout source read.
#[derive(Debug, PartialEq, Eq)]
pub enum CheckoutSource {
    Text(String),
    Missing,
    Unavailable,
}

/// Open each path component relative to a pinned descriptor. Neither a leaf
/// symlink nor a symlink replacing an ancestor can redirect the read.
pub fn read_checkout_source(root: &Path, path: &str, max_bytes: usize) -> CheckoutSource {
    use crate::tools::path::open_absolute_nofollow;
    use std::io::{ErrorKind, Read};

    if !safe_source_path(path) {
        return CheckoutSource::Unavailable;
    }
    let Ok(root) = root.canonicalize() else {
        return CheckoutSource::Unavailable;
    };
    let file = match open_absolute_nofollow(&root.join(path)) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return CheckoutSource::Missing,
        Err(_) => return CheckoutSource::Unavailable,
    };
    let Ok(stat) = file.metadata() else {
        return CheckoutSource::Unavailable;
    };
    if !stat.is_file() || stat.len() > max_bytes as u64 {
        return CheckoutSource::Unavailable;
    }
    let mut bytes = Vec::new();
    if file
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > max_bytes
    {
        return CheckoutSource::Unavailable;
    }
    CheckoutSource::Text(String::from_utf8_lossy(&bytes).into_owned())
}

pub const REVIEWED_SOURCE_BYTES: usize = 2 * 1024 * 1024;
pub const TREE_LIST_BYTES: usize = 3 * 1024 * 1024;
const TREE_BLOB_LIMIT: usize = 10_000;
const TREE_REQUEST_BYTES: usize = 2 * 1024 * 1024;
const TREE_PATHS_PER_CHUNK: usize = 1_000;

#[derive(Debug, PartialEq, Eq)]
pub enum ReviewedSource {
    Ok { text: String },
    SnapshotUnavailable,
    SnapshotMismatch,
    Oversized,
    Unsafe,
}

pub type ReviewedSources = BTreeMap<String, ReviewedSource>;

pub struct BaseTreeReader<'a> {
    pub git: &'a Git,
    pub cwd: &'a Path,
    /// A pinned tree or commit ID, never a moving reference.
    pub tree: &'a str,
}

impl BaseTreeReader<'_> {
    pub fn read(
        &self,
        path: &str,
        max_bytes: usize,
        deadline: Duration,
        cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<BaseTreeReadOutcome, GitError> {
        use BaseTreeReadOutcome::*;
        check_cancelled(cancelled)?;
        if !safe_tree_path(path) || deadline.is_zero() || !is_git_object_id(self.tree) {
            return Ok(Failure { size: None });
        }
        let started = Instant::now();
        let options = |limit| GitOptions {
            stdout_limit: Some(limit),
            timeout: Some(deadline.saturating_sub(started.elapsed())),
            cancelled,
            ..GitOptions::default()
        };
        let entry = self.git.bytes(
            self.cwd,
            &[
                "ls-tree",
                "-z",
                self.tree,
                "--",
                &format!(":(literal){path}"),
            ],
            options(TREE_LIST_BYTES),
        );
        let Some(entry) = unavailable(entry)? else {
            return Ok(Failure { size: None });
        };
        if entry.is_empty() {
            return Ok(Missing);
        }
        let Some((mode, kind, oid, found)) = std::str::from_utf8(&entry)
            .ok()
            .and_then(|s| s.strip_suffix('\0'))
            .and_then(tree_entry)
        else {
            return Ok(Failure { size: None });
        };
        if !regular_mode(mode) || kind != "blob" || found != path || oid.len() != self.tree.len() {
            return Ok(Failure { size: None });
        }
        let raw_size = self
            .git
            .text(self.cwd, &["cat-file", "-s", oid], options(32));
        let Some(size) = unavailable(raw_size)?.and_then(|s| s.trim_end().parse::<usize>().ok())
        else {
            return Ok(Failure { size: None });
        };
        if size > max_bytes {
            return Ok(Oversized { size });
        }
        match unavailable(
            self.git
                .bytes(self.cwd, &["cat-file", "blob", oid], options(max_bytes)),
        )? {
            Some(bytes) => Ok(Blob { bytes, size }),
            None => Ok(Failure { size: Some(size) }),
        }
    }
}

/// Read pinned blob IDs in the same count, request size and response bounds as the reference.
pub fn list_git_tree_blobs(
    git: &Git,
    cwd: &Path,
    tree: &str,
    paths: &BTreeSet<String>,
    options: GitOptions<'_>,
) -> Result<Option<BTreeMap<String, String>>, GitError> {
    if !is_git_object_id(tree) {
        return Err(GitError::InvalidObjectId);
    }
    if paths.len() > TREE_BLOB_LIMIT
        || paths.iter().any(|path| !safe_tree_path(path))
        || paths.iter().map(String::len).sum::<usize>() + paths.len().saturating_sub(1)
            > TREE_REQUEST_BYTES
    {
        return Ok(None);
    }
    check_cancelled(options.cancelled)?;
    match git.bytes(
        cwd,
        &[
            "rev-parse",
            "--quiet",
            "--verify",
            &format!("{tree}^{{object}}"),
        ],
        GitOptions {
            stdout_limit: Some(65),
            ..options
        },
    ) {
        Ok(Some(_)) => (),
        Ok(None) | Err(GitError::Exit { code: 1, .. }) => return Ok(None),
        Err(error) => return Err(error),
    }
    let mut blobs = BTreeMap::new();
    let mut seen = BTreeSet::new();
    let mut budget = TREE_LIST_BYTES;
    let mut sorted: Vec<_> = paths.iter().collect();
    sorted.sort_by(|a, b| super::chunk::js_cmp(a, b));
    for chunk in sorted.chunks(TREE_PATHS_PER_CHUNK) {
        let mut args = vec!["ls-tree".to_owned(), "-z".into(), tree.into(), "--".into()];
        args.extend(chunk.iter().map(|path| format!(":(literal){path}")));
        let bytes = git.bytes(
            cwd,
            &args,
            GitOptions {
                stdout_limit: Some(budget),
                stderr_limit: Some(4_000),
                ..options
            },
        )?;
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        budget -= bytes.len();
        if bytes.is_empty() {
            continue;
        }
        let Some(records) = std::str::from_utf8(&bytes)
            .ok()
            .and_then(|s| s.strip_suffix('\0'))
        else {
            return Ok(None);
        };
        for record in records.split('\0') {
            let Some((_, kind, oid, path)) = tree_entry(record) else {
                return Ok(None);
            };
            if oid.len() != tree.len() || !paths.contains(path) || !seen.insert(path.to_owned()) {
                return Ok(None);
            }
            if kind == "blob" {
                blobs.insert(path.to_owned(), oid.into());
            }
        }
    }
    Ok(Some(blobs))
}

/// Validate eligible added lines against the caller's captured bytes; do not read the checkout.
pub fn reviewed_snapshot(path: &str, bytes: Option<&[u8]>, hunks: &[DiffHunk]) -> ReviewedSource {
    if !safe_source_path(path) {
        return ReviewedSource::Unsafe;
    }
    let Some(bytes) = bytes else {
        return ReviewedSource::SnapshotUnavailable;
    };
    if bytes.len() > REVIEWED_SOURCE_BYTES {
        return ReviewedSource::Oversized;
    }
    let text = String::from_utf8_lossy(bytes);
    if !validate_hunks(&text, hunks.iter().filter(|hunk| hunk.file == path)) {
        return ReviewedSource::SnapshotMismatch;
    }
    ReviewedSource::Ok {
        text: text.into_owned(),
    }
}

pub fn load_reviewed_sources(
    hunks: &[DiffHunk],
    mut read: impl FnMut(&str) -> Result<ReviewedSource, GitError>,
    cancelled: Option<&dyn Fn() -> bool>,
) -> Result<ReviewedSources, GitError> {
    check_cancelled(cancelled)?;
    let mut added = BTreeMap::<&str, BTreeSet<u64>>::new();
    for hunk in hunks {
        added
            .entry(&hunk.file)
            .or_default()
            .extend(&hunk.added_lines);
    }
    let mut sources = BTreeMap::new();
    for (path, lines) in added {
        if lines.len() <= 400 {
            continue;
        }
        check_cancelled(cancelled)?;
        let source = if safe_source_path(path) {
            read(path)?
        } else {
            ReviewedSource::Unsafe
        };
        sources.insert(path.to_owned(), source);
    }
    check_cancelled(cancelled)?;
    Ok(sources)
}

pub fn read_reviewed_source(
    reader: &BaseTreeReader<'_>,
    path: &str,
    hunks: &[DiffHunk],
    deadline: Duration,
    cancelled: Option<&dyn Fn() -> bool>,
) -> Result<ReviewedSource, GitError> {
    if !safe_tree_path(path) {
        return Ok(ReviewedSource::Unsafe);
    }
    Ok(
        match reader.read(path, REVIEWED_SOURCE_BYTES, deadline, cancelled)? {
            BaseTreeReadOutcome::Blob { bytes, .. } => reviewed_snapshot(path, Some(&bytes), hunks),
            BaseTreeReadOutcome::Oversized { .. } => ReviewedSource::Oversized,
            _ => ReviewedSource::SnapshotUnavailable,
        },
    )
}

pub fn validates_reviewed_source(source: &str, hunks: &[DiffHunk]) -> bool {
    validate_hunks(source, hunks.iter())
}

fn validate_hunks<'a>(source: &str, hunks: impl Iterator<Item = &'a DiffHunk>) -> bool {
    let lines: Vec<_> = source.split('\n').map(strip_cr).collect();
    let mut eligible = BTreeSet::new();
    for hunk in hunks {
        let mut declared = BTreeSet::new();
        for &line in &hunk.added_lines {
            if line == 0 || !eligible.insert(line) || !declared.insert(line) {
                return false;
            }
        }
        let mut rows = hunk.text.split('\n').map(strip_cr);
        let Ok(Some(geometry)) = hunk_geometry(rows.next().unwrap_or_default(), true) else {
            return false;
        };
        if hunk.new_start != geometry.new_start || hunk.new_lines != geometry.new_count {
            return false;
        }
        let (mut old, mut new, mut line) =
            (geometry.old_count, geometry.new_count, geometry.new_start);
        for row in rows {
            if row == "\\ No newline at end of file" {
                continue;
            }
            match row.as_bytes().first() {
                Some(b'+') if new > 0 => {
                    if declared.remove(&line)
                        && line
                            .checked_sub(1)
                            .and_then(|n| usize::try_from(n).ok())
                            .and_then(|n| lines.get(n))
                            != Some(&&row[1..])
                    {
                        return false;
                    }
                    new -= 1;
                    line += 1;
                }
                Some(b'-') if old > 0 => old -= 1,
                Some(b' ') if old > 0 && new > 0 => {
                    old -= 1;
                    new -= 1;
                    line += 1;
                }
                _ => return false,
            }
        }
        if old != 0 || new != 0 || !declared.is_empty() {
            return false;
        }
    }
    true
}

fn strip_cr(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

fn unavailable<T>(result: Result<Option<T>, GitError>) -> Result<Option<T>, GitError> {
    match result {
        Err(error) if error.is_cancelled() => Err(error),
        Err(_) => Ok(None),
        result => result,
    }
}

pub(super) fn safe_tree_path(path: &str) -> bool {
    safe_source_path(path) && !has_ascii_control(path)
}

fn regular_mode(mode: &str) -> bool {
    mode.strip_prefix("100")
        .is_some_and(|s| s.len() == 3 && s.bytes().all(|b| matches!(b, b'0'..=b'7')))
}

fn tree_entry(record: &str) -> Option<(&str, &str, &str, &str)> {
    let (mode, kind, oid, path) = tree_fields(record)?;
    (!mode.is_empty()
        && mode.bytes().all(|b| b.is_ascii_digit())
        && !kind.is_empty()
        && kind.bytes().all(|b| b.is_ascii_lowercase())
        && safe_tree_path(path))
    .then_some((mode, kind, oid, path))
}
