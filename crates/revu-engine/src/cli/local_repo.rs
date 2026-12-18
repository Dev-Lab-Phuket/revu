//! Canonical repository discovery and bounded legacy alias lookup.

use crate::input::git::{Git, GitError, GitOptions};
use revu_core::input::repo_identity::repo_key;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(1);

/// Discover the checkout root using the caller's Git limits. The shorter
/// best-effort legacy scan budget is passed explicitly by that caller.
pub fn local_review_root(
    git: &Git,
    cwd: &Path,
    options: GitOptions<'_>,
) -> Result<PathBuf, GitError> {
    let defaults = crate::input::git::git_options(16_384);
    let output = git.text(
        cwd,
        &["rev-parse", "--show-toplevel"],
        GitOptions {
            timeout: options.timeout.or(defaults.timeout),
            stdout_limit: options.stdout_limit.or(defaults.stdout_limit),
            ..options
        },
    )?;
    let path = output
        .as_deref()
        .and_then(|s| s.strip_suffix('\n'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| io::Error::other("invalid Git root output"))?;
    let path = PathBuf::from(path);
    Ok(path.canonicalize().unwrap_or(path))
}

pub fn safe_repo_key(git: &Git, root: &Path, options: GitOptions<'_>) -> Result<String, GitError> {
    let origin = match git.text(root, &["config", "--get", "remote.origin.url"], options) {
        Ok(origin) => origin,
        Err(error) if error.is_cancelled() => return Err(error),
        Err(_) => None,
    };
    Ok(repo_key(root, origin.as_deref()))
}

pub fn legacy_review_directories(git: &Git, root: &Path) -> Vec<PathBuf> {
    legacy_review_directories_with_budget(git, root, PROBE_TIMEOUT)
}

#[cfg(feature = "test-support")]
pub fn legacy_review_directories_for_test(
    git: &Git,
    root: &Path,
    budget: Duration,
) -> Vec<PathBuf> {
    legacy_review_directories_with_budget(git, root, budget)
}

fn legacy_review_directories_with_budget(git: &Git, root: &Path, budget: Duration) -> Vec<PathBuf> {
    let start = Instant::now();
    let Ok(Some(bytes)) = git.bytes(
        root,
        &["ls-tree", "-r", "-d", "-z", "HEAD"],
        GitOptions {
            stdout_limit: Some(262_144),
            timeout: Some(budget),
            ..GitOptions::default()
        },
    ) else {
        return Vec::new();
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Vec::new();
    };
    let mut directories = Vec::new();
    for entry in text.split('\0').take(64) {
        if start.elapsed() >= budget {
            break;
        }
        let Some((_, name)) = entry
            .strip_prefix("040000 tree ")
            .and_then(|s| s.split_once('\t'))
        else {
            continue;
        };
        if name.encode_utf16().count() > 4_096
            || name.split('/').count() > 32
            || name
                .split('/')
                .any(|part| matches!(part, "" | "." | ".." | ".git") || part.contains('\\'))
        {
            continue;
        }
        let candidate = root.join(name);
        if !fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.is_dir())
            || !candidate.canonicalize().is_ok_and(|path| path == candidate)
        {
            continue;
        }
        let remaining = budget.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            break;
        }
        if local_review_root(
            git,
            &candidate,
            GitOptions {
                timeout: Some(remaining),
                ..GitOptions::default()
            },
        )
        .is_ok_and(|path| path == root)
        {
            directories.push(candidate);
        }
    }
    directories
}
