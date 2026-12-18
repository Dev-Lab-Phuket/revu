//! Confined, bounded source snapshots for finding-equivalence evidence.

use std::{io::Read, os::unix::fs::MetadataExt, path::Path};

use revu_core::types::Finding;
use serde::Serialize;

use crate::{
    input::chunk::sha256,
    tools::{
        path::open_absolute_nofollow,
        policy::{ToolPolicy, Worktree},
    },
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EquivalenceLimits {
    pub file_bytes: usize,
    pub window_lines: usize,
    pub window_bytes: usize,
    pub finding_bytes: usize,
    pub pair_bytes: usize,
    pub request_bytes: usize,
    pub response_bytes: usize,
    pub pairs: usize,
    pub batch_pairs: usize,
    pub requests: usize,
}

pub const EQUIVALENCE_LIMITS: EquivalenceLimits = EquivalenceLimits {
    file_bytes: 1024 * 1024,
    window_lines: 80,
    window_bytes: 16 * 1024,
    finding_bytes: 8 * 1024,
    pair_bytes: 40 * 1024,
    request_bytes: 224 * 1024,
    response_bytes: 16 * 1024,
    pairs: 20,
    batch_pairs: 5,
    requests: 4,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceSnapshot {
    pub lines: Vec<String>,
    pub digest: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SourceWindow {
    pub start: usize,
    pub end: usize,
    pub numbered: String,
    pub digest: String,
}

pub fn read_equivalence_source(
    root: &Path,
    path: &str,
    policy: &ToolPolicy,
) -> Option<SourceSnapshot> {
    if path.split('/').any(|part| part.is_empty() || part == ".") {
        return None;
    }
    let worktree = Worktree::bind(root).ok()?;
    let safe = worktree.resolve(path, policy).ok()?;
    if safe.path != path || safe.real_path != worktree.root().join(path) {
        return None;
    }

    let file = open_absolute_nofollow(&safe.real_path).ok()?;
    let before = file.metadata().ok()?;
    if !before.is_file() || before.len() > EQUIVALENCE_LIMITS.file_bytes as u64 {
        return None;
    }
    let mut bytes = Vec::with_capacity(before.len() as usize + 1);
    (&file)
        .take(before.len() + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let after = file.metadata().ok()?;
    let stamp = |meta: &std::fs::Metadata| {
        (
            meta.len(),
            meta.mtime(),
            meta.mtime_nsec(),
            meta.ctime(),
            meta.ctime_nsec(),
        )
    };
    if bytes.len() as u64 != before.len() || stamp(&before) != stamp(&after) {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    if text.contains('\0') {
        return None;
    }
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    Some(SourceSnapshot {
        lines: text.lines().map(str::to_owned).collect(),
        digest: sha256(&bytes),
    })
}

pub fn equivalence_window(
    snapshot: &SourceSnapshot,
    a: &Finding,
    b: &Finding,
) -> Option<SourceWindow> {
    let range = |finding: &Finding| {
        let start = usize::try_from(finding.line).ok()?;
        let end = usize::try_from(finding.end_line.unwrap_or(finding.line)).ok()?;
        (start > 0 && end >= start && end <= snapshot.lines.len()).then_some((start, end))
    };
    let (a_start, a_end) = range(a)?;
    let (b_start, b_end) = range(b)?;
    let start = a_start.min(b_start).saturating_sub(20).max(1);
    let end = a_end
        .max(b_end)
        .saturating_add(20)
        .min(snapshot.lines.len());
    if end - start + 1 > EQUIVALENCE_LIMITS.window_lines {
        return None;
    }
    let mut numbered = String::new();
    for (offset, source) in snapshot.lines[start - 1..end].iter().enumerate() {
        use std::fmt::Write as _;
        if offset > 0 {
            numbered.push('\n');
        }
        write!(numbered, "{}: {source}", start + offset).ok()?;
        if numbered.len() > EQUIVALENCE_LIMITS.window_bytes {
            return None;
        }
    }
    Some(SourceWindow {
        start,
        end,
        numbered,
        digest: snapshot.digest.clone(),
    })
}
