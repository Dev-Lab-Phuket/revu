//! Owned detached checkouts. Cleanup never prunes unrelated registrations.

use super::git::{Git, GitError, GitOptions, bounded, check_cancelled, is_git_object_id};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum WorktreeError {
    #[error(transparent)]
    Git(#[from] GitError),
    #[error("could not prepare worktree: {0}")]
    Create(#[source] io::Error),
    #[error("worktree cleanup skipped: unsafe path")]
    UnsafePath,
    #[error("worktree cleanup left registration: {0}")]
    Registration(PathBuf),
    #[error(transparent)]
    Cleanup(#[from] io::Error),
}

#[derive(Clone, Copy)]
pub enum WorktreeKind {
    Review,
    Rerun,
    Pr,
}

impl WorktreeKind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Review => "revu-worktree-",
            Self::Rerun => "revu-rerun-",
            Self::Pr => "revu-pr-",
        }
    }
}

#[must_use = "the caller must clean up the owned worktree"]
#[derive(Debug)]
pub struct Worktree {
    repo: PathBuf,
    tmp: PathBuf,
    root: PathBuf,
    cwd: PathBuf,
    head: String,
    git: Git,
}

impl Worktree {
    pub(crate) fn create(
        git: &Git,
        repo: &Path,
        tmp: &Path,
        kind: WorktreeKind,
        head: &str,
    ) -> Result<Self, WorktreeError> {
        let repo = repo.canonicalize().map_err(WorktreeError::Create)?;
        let tmp = tmp.canonicalize().map_err(WorktreeError::Create)?;
        let root = tempfile::Builder::new()
            .prefix(kind.prefix())
            .tempdir_in(&tmp)
            .map_err(WorktreeError::Create)?
            .keep();
        let cwd = root.join(repo.file_name().unwrap_or_else(|| "repo".as_ref()));
        Ok(Self {
            repo,
            tmp,
            root,
            cwd,
            head: head.into(),
            git: if matches!(kind, WorktreeKind::Pr) {
                git.for_pull_request()
            } else {
                git.without_hooks()
            },
        })
    }
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }
    pub fn head(&self) -> &str {
        &self.head
    }
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The policy bound to this checkout, including all subsequent reads.
    pub fn git(&self) -> &Git {
        &self.git
    }

    pub fn cleanup(self, git: &Git) -> Result<(), WorktreeError> {
        let git = if self.git.is_pull_request() {
            self.git.clone()
        } else {
            git.without_hooks()
        };
        cleanup_worktree(&git, &self.repo, &self.cwd, &self.root, &self.tmp)
    }

    pub fn cleanup_after_failure(self, git: &Git, diagnostic: impl FnOnce(&str)) {
        if let Err(error) = self.cleanup(git) {
            let message = match error {
                WorktreeError::UnsafePath => error.to_string(),
                _ => format!("worktree cleanup failed: {}", bounded(&error.to_string())),
            };
            diagnostic(&message);
        }
    }
}

pub fn prepare_head_worktree(
    git: &Git,
    repo: &Path,
    tmp: &Path,
    options: GitOptions<'_>,
    diagnostic: impl FnOnce(&str),
) -> Result<Worktree, WorktreeError> {
    let head = git.resolve_commit(repo, "HEAD", options)?;
    add_worktree(
        git,
        repo,
        tmp,
        WorktreeKind::Review,
        &head,
        options,
        diagnostic,
    )
}

pub fn add_worktree(
    git: &Git,
    repo: &Path,
    tmp: &Path,
    kind: WorktreeKind,
    head: &str,
    options: GitOptions<'_>,
    diagnostic: impl FnOnce(&str),
) -> Result<Worktree, WorktreeError> {
    check_cancelled(options.cancelled)?;
    if !is_git_object_id(head) {
        return Err(GitError::InvalidObjectId.into());
    }
    let worktree = Worktree::create(git, repo, tmp, kind, head)?;
    let result = (|| {
        if worktree.git().is_pull_request() {
            return populate_pr_worktree(
                worktree.git(),
                &worktree.repo,
                worktree.cwd(),
                head,
                options,
            );
        }
        worktree.git().bytes(
            &worktree.repo,
            &[
                "worktree".as_ref(),
                "add".as_ref(),
                "--detach".as_ref(),
                worktree.cwd.as_os_str(),
                head.as_ref(),
            ],
            GitOptions {
                stdin: None,
                stdout_limit: None,
                stderr_limit: None,
                ..options
            },
        )?;
        check_cancelled(options.cancelled)
    })();
    if let Err(error) = result {
        worktree.cleanup_after_failure(git, diagnostic);
        return Err(error.into());
    }
    Ok(worktree)
}

/// Register first, then discover the effective filter config in the new
/// checkout itself before materializing any PR-controlled attributes.
pub fn populate_pr_worktree(
    git: &Git,
    repo: &Path,
    cwd: &Path,
    head: &str,
    options: GitOptions<'_>,
) -> Result<(), GitError> {
    if !is_git_object_id(head) {
        return Err(GitError::InvalidObjectId);
    }
    let git = git.for_pull_request();
    git.bytes(
        repo,
        &[
            "worktree".as_ref(),
            "add".as_ref(),
            "--detach".as_ref(),
            "--no-checkout".as_ref(),
            "--".as_ref(),
            cwd.as_os_str(),
            head.as_ref(),
        ],
        options,
    )?
    .ok_or(GitError::OutputLimit("worktree add"))?;
    git.bytes(cwd, &["read-tree", "--reset", "-u", head], options)?
        .ok_or(GitError::OutputLimit("read-tree"))?;
    check_cancelled(options.cancelled)
}

pub fn cleanup_worktree(
    git: &Git,
    repo: &Path,
    cwd: &Path,
    root: &Path,
    tmp: &Path,
) -> Result<(), WorktreeError> {
    let metadata = match fs::symlink_metadata(root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_dir() || metadata.is_symlink() {
        return Err(WorktreeError::UnsafePath);
    }
    let resolved_root = root.canonicalize()?;
    let resolved_tmp = tmp.canonicalize()?;
    let resolved_repo = repo.canonicalize()?;
    let process_cwd = std::env::current_dir()?.canonicalize()?;
    let relative = cwd
        .strip_prefix(root)
        .ok()
        .filter(|suffix| {
            !suffix.as_os_str().is_empty()
                && suffix
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
        })
        .ok_or(WorktreeError::UnsafePath)?;
    let resolved_cwd = match cwd.canonicalize() {
        Ok(path) => path,
        Err(error)
            if error.kind() == io::ErrorKind::NotFound && relative.components().count() == 1 =>
        {
            resolved_root.join(relative)
        }
        Err(error) => return Err(error.into()),
    };
    let owned_prefix = resolved_root.file_name().is_some_and(|name| {
        [WorktreeKind::Review, WorktreeKind::Rerun, WorktreeKind::Pr]
            .into_iter()
            .any(|kind| {
                name.as_encoded_bytes()
                    .starts_with(kind.prefix().as_bytes())
            })
    });
    if !owned_prefix
        || resolved_root.parent() != Some(resolved_tmp.as_path())
        || resolved_cwd == resolved_root
        || !resolved_cwd.starts_with(&resolved_root)
        || resolved_repo.starts_with(&resolved_root)
        || process_cwd.starts_with(&resolved_root)
    {
        return Err(WorktreeError::UnsafePath);
    }
    let git = git.without_hooks();
    let opts = GitOptions::default();
    let remove = || {
        git.bytes(
            repo,
            &[
                "worktree".as_ref(),
                "remove".as_ref(),
                "--force".as_ref(),
                cwd.as_os_str(),
            ],
            opts,
        )
    };
    let registered = || -> Result<bool, GitError> {
        let listing = git
            .bytes(repo, &["worktree", "list", "--porcelain", "-z"], opts)?
            .unwrap_or_default();
        Ok(listing.split(|&b| b == 0).any(|line| {
            line.strip_prefix(b"worktree ") == Some(cwd.as_os_str().as_encoded_bytes())
        }))
    };
    let _ = remove();
    match fs::remove_dir_all(resolved_root) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error.into()),
    }
    if registered()? {
        remove()?;
        if registered()? {
            return Err(WorktreeError::Registration(cwd.into()));
        }
    }
    Ok(())
}
