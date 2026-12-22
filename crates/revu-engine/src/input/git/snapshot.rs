//! Bounded recorded-input snapshots of the isolated reviewed index.

use super::{Git, GitError, GitOptions, check_cancelled, is_git_object_id};
use crate::diff::parse::safe_tree_path;
use crate::input::chunk::sha256;
use revu_core::input::{RecordedInputEntry, RecordedInputSnapshot};
use serde::Serialize;
use std::{path::Path, sync::Arc};

pub const SNAPSHOT_LIMIT: usize = 4_000_000;

impl Git {
    /// Only the disposable graph clone may use local file transport.
    pub(crate) fn with_snapshot_transport(&self, allow_file: bool) -> Self {
        let mut git = self.clone();
        let protocols = if allow_file { "file" } else { "" };
        git.env
            .insert("GIT_ALLOW_PROTOCOL".into(), protocols.into());
        git
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SnapshotUnavailable {
    Unsupported,
    Unsafe,
    TooLarge,
    CaptureFailed,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RecordedSnapshotCapture {
    Ok(Arc<RecordedInputSnapshot>),
    Unavailable(SnapshotUnavailable),
}

impl RecordedSnapshotCapture {
    pub fn unsupported() -> Self {
        Self::Unavailable(SnapshotUnavailable::Unsupported)
    }

    pub fn snapshot(&self) -> Option<&Arc<RecordedInputSnapshot>> {
        match self {
            Self::Ok(snapshot) => Some(snapshot),
            Self::Unavailable(_) => None,
        }
    }
}

#[derive(Serialize)]
struct Payload<'a> {
    version: revu_core::types::SnapshotVersion,
    patch: &'a str,
    entries: &'a [RecordedInputEntry],
}

/// Canonical payload follows the reference's JSON key insertion order.
pub fn snapshot_payload(snapshot: &RecordedInputSnapshot) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec(&Payload {
        version: snapshot.version,
        patch: &snapshot.patch,
        entries: &snapshot.entries,
    })
}

pub fn snapshot_digest(snapshot: &RecordedInputSnapshot) -> Result<String, serde_json::Error> {
    Ok(sha256(snapshot_payload(snapshot)?))
}

pub fn capture_index_snapshot(
    git: &Git,
    cwd: &Path,
    changed: &[String],
    options: GitOptions<'_>,
) -> Result<RecordedSnapshotCapture, GitError> {
    use RecordedSnapshotCapture::{Ok as Captured, Unavailable};
    use SnapshotUnavailable::*;
    check_cancelled(options.cancelled)?;
    let bounded = |limit: usize| GitOptions {
        stdout_limit: Some(options.stdout_limit.unwrap_or(limit).min(limit)),
        ..options
    };
    let patch = match git.text(
        cwd,
        &[
            "diff",
            "--no-ext-diff",
            "--cached",
            "--binary",
            "--find-renames",
        ],
        bounded(SNAPSHOT_LIMIT),
    ) {
        Ok(Some(patch)) if !patch.is_empty() => patch,
        Ok(None) => return Ok(Unavailable(TooLarge)),
        Err(error) if error.is_cancelled() => return Err(error),
        _ => return Ok(Unavailable(CaptureFailed)),
    };
    let mut entries = Vec::new();
    for path in changed {
        check_cancelled(options.cancelled)?;
        if !safe_tree_path(path) {
            return Ok(Unavailable(Unsafe));
        }
        let output = match git.text(
            cwd,
            &["ls-files", "-s", "-z", "--", &format!(":(literal){path}")],
            bounded(SNAPSHOT_LIMIT),
        ) {
            Ok(Some(output)) => output,
            Err(error) if error.is_cancelled() => return Err(error),
            _ => return Ok(Unavailable(CaptureFailed)),
        };
        let entry = if output.is_empty() {
            RecordedInputEntry {
                path: path.clone(),
                mode: None,
                oid: None,
                deleted: true,
            }
        } else {
            let Some((meta, found)) = output.strip_suffix('\0').and_then(|s| s.split_once('\t'))
            else {
                return Ok(Unavailable(CaptureFailed));
            };
            let fields: Vec<_> = meta.split(' ').collect();
            let [mode, oid, "0"] = fields.as_slice() else {
                return Ok(Unavailable(CaptureFailed));
            };
            if found != path || !is_git_object_id(oid) {
                return Ok(Unavailable(CaptureFailed));
            }
            if !matches!(*mode, "100644" | "100755") {
                return Ok(Unavailable(Unsafe));
            }
            RecordedInputEntry {
                path: path.clone(),
                mode: Some((*mode).into()),
                oid: Some((*oid).into()),
                deleted: false,
            }
        };
        entries.push(entry);
    }
    let mut snapshot = RecordedInputSnapshot {
        version: revu_core::types::SnapshotVersion,
        patch,
        entries,
        digest: String::new(),
    };
    let Ok(payload) = snapshot_payload(&snapshot) else {
        return Ok(Unavailable(CaptureFailed));
    };
    check_cancelled(options.cancelled)?;
    if payload.len() > SNAPSHOT_LIMIT {
        return Ok(Unavailable(TooLarge));
    }
    snapshot.digest = sha256(payload);
    Ok(Captured(Arc::new(snapshot)))
}
