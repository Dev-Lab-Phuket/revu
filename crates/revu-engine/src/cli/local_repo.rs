//! Canonical repository discovery and bounded legacy alias lookup.

use crate::input::git::{Git, GitError, GitOptions, git_options};
use revu_core::{input::repo_identity::repo_key, path::parse_github_origin};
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
    let output = git
        .text(
            cwd,
            &["rev-parse", "--show-toplevel"],
            with_identity_limits(options),
        )?
        .ok_or(GitError::OutputLimit("rev-parse --show-toplevel"))?;
    let path = output
        .strip_suffix('\n')
        .filter(|s| !s.is_empty())
        .ok_or_else(|| io::Error::other("invalid Git root output"))?;
    let path = PathBuf::from(path);
    Ok(path.canonicalize().unwrap_or(path))
}

/// Non-checkouts and confirmed bare repositories have no working-tree root.
pub fn optional_review_root(
    git: &Git,
    cwd: &Path,
    options: GitOptions<'_>,
) -> Result<Option<PathBuf>, GitError> {
    let git = git.with_c_locale();
    match local_review_root(&git, cwd, options) {
        Ok(root) => Ok(Some(root)),
        Err(GitError::Exit {
            code: 128, stderr, ..
        }) if stderr.trim_end()
            == "fatal: not a git repository (or any of the parent directories): .git"
            || (stderr
                .starts_with("fatal: not a git repository (or any parent up to mount point ")
                && stderr.trim_end().ends_with(
                    ")\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
                )) =>
        {
            Ok(None)
        }
        Err(error) => {
            if matches!(&error, GitError::Exit { code: 128, stderr, .. }
                if stderr.trim_end() == "fatal: this operation must be run in a work tree")
            {
                match git.text(
                    cwd,
                    &["rev-parse", "--is-bare-repository"],
                    with_identity_limits(options),
                ) {
                    Ok(Some(output)) if output.trim_end() == "true" => return Ok(None),
                    Err(GitError::Cancelled) => return Err(GitError::Cancelled),
                    _ => (), // Keep the original root error unless bare status is confirmed.
                }
            }
            Err(identity_error(error))
        }
    }
}

pub fn safe_repo_key(git: &Git, root: &Path, options: GitOptions<'_>) -> Result<String, GitError> {
    const COMMAND: &str = "config --get remote.origin.url";
    let origin = match git.text(
        root,
        &["config", "--get", "remote.origin.url"],
        with_identity_limits(options),
    ) {
        Ok(Some(origin)) => Some(origin),
        Err(GitError::Exit {
            code: 1, stderr, ..
        }) if stderr.is_empty() => None,
        Ok(None) => return Err(identity_error(GitError::OutputLimit(COMMAND))),
        Err(error) => return Err(identity_error(error)),
    };
    Ok(repo_key(root, origin.as_deref()))
}

/// QMD needs exactly one checkout-local origin, not a state key or a
/// worktree/global config override. Git reads the shared config for linked worktrees.
pub(crate) fn qmd_repo_identity(git: &Git, cwd: &Path, options: GitOptions<'_>) -> Option<String> {
    let options = with_identity_limits(options);
    let root = local_review_root(git, cwd, options).ok()?;
    let origin = git
        .text(
            &root,
            &[
                "config",
                "--local",
                "--no-includes",
                "--get-all",
                "remote.origin.url",
            ],
            options,
        )
        .ok()??;
    let origin = origin.strip_suffix('\n')?;
    if origin.contains(['\n', '\r']) {
        return None;
    }
    parse_github_origin(origin).ok()
}

/// Linked worktrees share the main checkout's index, not the reviewed branch's files.
pub(crate) fn qmd_main_root(
    git: &Git,
    cwd: &Path,
    options: GitOptions<'_>,
) -> Result<Option<PathBuf>, GitError> {
    let output = git
        .bytes(
            cwd,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--git-dir",
                "--git-common-dir",
            ],
            with_identity_limits(options),
        )?
        .ok_or(GitError::OutputLimit("rev-parse QMD root"))?;
    let text = std::str::from_utf8(&output).map_err(io::Error::other)?;
    let mut lines = text.split_terminator('\n');
    let (Some(top), Some(dir), Some(common), None) =
        (lines.next(), lines.next(), lines.next(), lines.next())
    else {
        return Err(io::Error::other("invalid Git directory output").into());
    };
    let common = Path::new(common);
    let root = if Path::new(dir) == common {
        Path::new(top)
    } else if common.ends_with(".git") {
        common
            .parent()
            .ok_or_else(|| io::Error::other("missing Git parent"))?
    } else {
        return Ok(None);
    };
    Ok(Some(root.canonicalize()?))
}

fn identity_error(error: GitError) -> GitError {
    if error.is_cancelled() {
        error
    } else {
        GitError::RepositoryIdentity(Box::new(error))
    }
}

fn with_identity_limits(options: GitOptions<'_>) -> GitOptions<'_> {
    let defaults = git_options(16_384);
    GitOptions {
        timeout: options.timeout.or(defaults.timeout),
        stdout_limit: options.stdout_limit.or(defaults.stdout_limit),
        ..options
    }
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
