//! Prepare local input from pinned commits or an isolated, captured patch.

use super::{Git, GitError, GitOptions, check_cancelled, is_git_object_id};
use crate::cli::local_repo::local_review_root;
use crate::diff::parse::{DiffParseError, changed_paths, parse_unified_diff, safe_tree_path};
use crate::input::reviewed_source::{BaseTreeReader, list_git_tree_blobs};
use crate::input::worktree::{Worktree, WorktreeError, WorktreeKind, add_worktree};
use revu_core::input::repo_contracts::PreparedChange;
use revu_core::input::{DiffHunk, ReviewInput, ReviewMode};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use thiserror::Error;

use super::snapshot::{RecordedSnapshotCapture, SnapshotUnavailable, capture_index_snapshot};

#[derive(Debug, Error)]
pub enum PrepareError {
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    Worktree(#[from] WorktreeError),
    #[error(transparent)]
    Diff(#[from] DiffParseError),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("no staged changes")]
    NoStagedChanges,
    #[error("no tracked changes")]
    NoTrackedChanges,
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Provider(crate::input::pr_provider::ProviderError),
}

#[derive(Clone, Copy)]
pub struct PrepareContext<'a> {
    pub git: &'a Git,
    pub tmp: &'a Path,
    pub options: GitOptions<'a>,
    pub diagnostic: &'a dyn Fn(&str),
}

#[must_use = "successful input owns a checkout; call cleanup when finished"]
#[derive(Debug)]
pub struct PreparedInput {
    pub input: ReviewInput,
    pub prepared_changes: Vec<PreparedChange>,
    pub head_blobs: Option<BTreeMap<String, String>>,
    /// Pinned post-image tree for callers, including the isolated index in staged mode.
    pub reviewed_tree: String,
    pub snapshot: RecordedSnapshotCapture,
    pub(crate) checkout: Worktree,
}

/// Host-owned view of a selected local input and its already captured post-image.
/// The logical repository key in `input` is not a filesystem path.
#[derive(Clone, Debug)]
pub struct LocalComparison {
    pub(crate) input: ReviewInput,
    pub(crate) repository: PathBuf,
    pub(crate) reviewed_tree: String,
}

impl LocalComparison {
    pub fn input(&self) -> &ReviewInput {
        &self.input
    }

    pub fn repository(&self) -> &Path {
        &self.repository
    }
}

impl PreparedInput {
    /// Bind the graph candidate to the captured checkout, not to the live index
    /// or the current HEAD of the original checkout.
    pub fn local_comparison(
        &self,
        selected: &ReviewInput,
        repository: &Path,
    ) -> Option<LocalComparison> {
        let pinned = &self.input;
        (matches!(pinned.mode, ReviewMode::Branch | ReviewMode::Staged)
            && selected.mode == pinned.mode
            && selected.repo == pinned.repo
            && selected.cwd == pinned.cwd
            && Path::new(&pinned.cwd) == self.cwd()
            && selected.base_sha == pinned.base_sha
            && selected.head_sha == pinned.head_sha
            && pinned.head_sha == self.checkout.head()
            && is_git_object_id(&self.reviewed_tree))
        .then(|| LocalComparison {
            input: selected.clone(),
            repository: repository.to_owned(),
            reviewed_tree: self.reviewed_tree.clone(),
        })
    }

    pub fn cwd(&self) -> &Path {
        self.checkout.cwd()
    }

    pub fn cleanup(self, git: &Git) -> Result<(), WorktreeError> {
        self.checkout.cleanup(git)
    }

    pub fn git(&self) -> &Git {
        self.checkout.git()
    }

    pub fn base_reader<'a>(&'a self, git: &'a Git) -> BaseTreeReader<'a> {
        BaseTreeReader {
            git: if self.git().is_pull_request() {
                self.git()
            } else {
                git
            },
            cwd: self.cwd(),
            tree: &self.input.base_sha,
        }
    }

    pub fn source_reader<'a>(&'a self, git: &'a Git) -> BaseTreeReader<'a> {
        BaseTreeReader {
            git: if self.git().is_pull_request() {
                self.git()
            } else {
                git
            },
            cwd: self.cwd(),
            tree: &self.reviewed_tree,
        }
    }
}

pub fn prepare_branch_input(
    context: PrepareContext<'_>,
    cwd: &Path,
    base_ref: Option<&str>,
) -> Result<PreparedInput, PrepareError> {
    let repo = local_review_root(context.git, cwd, context.options)?;
    let head = context.git.resolve_commit(&repo, "HEAD", context.options)?;
    let base = context.git.resolve_base(&repo, base_ref, context.options)?;
    let base = context
        .git
        .merge_base(&repo, &base, &head, context.options)?;
    prepare_committed(context, &repo, base, head)
}

pub fn prepare_commit_input(
    context: PrepareContext<'_>,
    cwd: &Path,
    revision: &str,
) -> Result<PreparedInput, PrepareError> {
    let repo = local_review_root(context.git, cwd, context.options)?;
    let head = context
        .git
        .resolve_commit(&repo, revision, context.options)?;
    let parents = required(context.git.text(
        &repo,
        &["rev-list", "--parents", "-n", "1", &head],
        context.options,
    )?)?;
    let base = match parents.split_whitespace().nth(1) {
        Some(parent) => parent.to_owned(),
        None => required(context.git.text(
            &repo,
            &["hash-object", "-t", "tree", "--stdin"],
            context.options,
        )?)?
        .trim_end()
        .to_owned(),
    };
    if !is_git_object_id(&base) {
        return Err(GitError::InvalidObjectId.into());
    }
    prepare_committed(context, &repo, base, head)
}

fn prepare_committed(
    context: PrepareContext<'_>,
    repo: &Path,
    base: String,
    head: String,
) -> Result<PreparedInput, PrepareError> {
    in_worktree(context, repo, &head, |checkout| {
        let cwd = checkout.cwd();
        let context = PrepareContext {
            git: checkout.git(),
            ..context
        };
        let range = [base.as_str(), head.as_str()];
        let hunks = comparison_hunks(context, cwd, &range)?;
        let prepared = comparison_changes(context, cwd, &range)?;
        let tree = context.git.resolve_tree(cwd, &head, context.options)?;
        let input = review_input(
            repo,
            cwd,
            ReviewMode::Branch,
            base,
            head.clone(),
            hunks,
            changed_paths(&prepared),
        );
        let blobs = optional_blobs(context, cwd, &tree, &input.changed_files)?;
        Ok((
            input,
            prepared,
            tree,
            blobs,
            RecordedSnapshotCapture::unsupported(),
        ))
    })
}

pub fn prepare_staged_input(
    context: PrepareContext<'_>,
    cwd: &Path,
) -> Result<PreparedInput, PrepareError> {
    prepare_patch(context, cwd, true)
}

pub fn prepare_all_changes_input(
    context: PrepareContext<'_>,
    cwd: &Path,
) -> Result<PreparedInput, PrepareError> {
    prepare_patch(context, cwd, false)
}

fn prepare_patch(
    context: PrepareContext<'_>,
    cwd: &Path,
    staged: bool,
) -> Result<PreparedInput, PrepareError> {
    let repo = local_review_root(context.git, cwd, context.options)?;
    let head = context.git.resolve_commit(&repo, "HEAD", context.options)?;
    let mut args = vec!["diff", "--no-ext-diff", "--binary", "--find-renames"];
    if staged {
        args.push("--cached");
    }
    args.push(&head);
    let patch = required(context.git.bytes(&repo, &args, context.options)?)?;
    if patch.is_empty() {
        return Err(if staged {
            PrepareError::NoStagedChanges
        } else {
            PrepareError::NoTrackedChanges
        });
    }
    in_worktree(context, &repo, &head, |checkout| {
        let cwd = checkout.cwd();
        let context = PrepareContext {
            git: checkout.git(),
            ..context
        };
        required(context.git.bytes(
            cwd,
            &["apply", "--index", "--binary"],
            GitOptions {
                stdin: Some(&patch),
                ..context.options
            },
        )?)?;
        let prepared = comparison_changes(context, cwd, &["--cached"])?;
        let hunks = parse_unified_diff(&String::from_utf8_lossy(&patch))?;
        let mut input = review_input(
            &repo,
            cwd,
            ReviewMode::Staged,
            head.clone(),
            head.clone(),
            hunks,
            changed_paths(&prepared),
        );
        let tree = required(context.git.text(cwd, &["write-tree"], context.options)?)?
            .trim_end()
            .to_owned();
        if !is_git_object_id(&tree) {
            return Err(GitError::InvalidObjectId.into());
        }
        let blobs = optional_blobs(context, cwd, &tree, &input.changed_files)?;
        // Changed-file presentation normalizes backslashes; validate actual Git paths first.
        let has_unsafe_path = prepared.iter().any(|change| {
            change
                .new_path
                .iter()
                .chain(change.old_path.iter().filter(|_| {
                    change.status != revu_core::input::repo_contracts::ChangeStatus::Copied
                }))
                .any(|path| !safe_tree_path(path))
        });
        let snapshot = if has_unsafe_path {
            RecordedSnapshotCapture::Unavailable(SnapshotUnavailable::Unsafe)
        } else {
            capture_index_snapshot(context.git, cwd, &input.changed_files, context.options)?
        };
        input.source_snapshot = snapshot.snapshot().cloned();
        Ok((input, prepared, tree, blobs, snapshot))
    })
}

type PreparedParts = (
    ReviewInput,
    Vec<PreparedChange>,
    String,
    Option<BTreeMap<String, String>>,
    RecordedSnapshotCapture,
);

fn in_worktree(
    context: PrepareContext<'_>,
    repo: &Path,
    head: &str,
    build: impl FnOnce(&Worktree) -> Result<PreparedParts, PrepareError>,
) -> Result<PreparedInput, PrepareError> {
    let checkout = add_worktree(
        context.git,
        repo,
        context.tmp,
        WorktreeKind::Review,
        head,
        context.options,
        context.diagnostic,
    )?;
    match build(&checkout).and_then(|parts| {
        check_cancelled(context.options.cancelled)?;
        Ok(parts)
    }) {
        Ok((input, prepared_changes, reviewed_tree, head_blobs, snapshot)) => Ok(PreparedInput {
            input,
            prepared_changes,
            reviewed_tree,
            head_blobs,
            snapshot,
            checkout,
        }),
        Err(error) => {
            checkout.cleanup_after_failure(context.git, context.diagnostic);
            Err(error)
        }
    }
}

pub(crate) fn required<T>(value: Option<T>) -> Result<T, GitError> {
    value.ok_or_else(|| io::Error::other("git output exceeded its bound").into())
}

pub(crate) fn comparison_changes(
    context: PrepareContext<'_>,
    cwd: &Path,
    range: &[&str],
) -> Result<Vec<PreparedChange>, GitError> {
    required(context.git.prepared_changes(cwd, range, context.options)?)
}

pub(crate) fn comparison_hunks(
    context: PrepareContext<'_>,
    cwd: &Path,
    range: &[&str],
) -> Result<Vec<DiffHunk>, PrepareError> {
    let mut args = vec!["diff", "--no-ext-diff", "--find-renames"];
    args.extend_from_slice(range);
    let diff = required(context.git.text(cwd, &args, context.options)?)?;
    Ok(parse_unified_diff(&diff)?)
}

pub(crate) fn optional_blobs(
    context: PrepareContext<'_>,
    cwd: &Path,
    tree: &str,
    paths: &[String],
) -> Result<Option<BTreeMap<String, String>>, GitError> {
    match list_git_tree_blobs(
        context.git,
        cwd,
        tree,
        &paths.iter().cloned().collect(),
        context.options,
    ) {
        Err(error) if !error.is_cancelled() => Ok(None),
        result => result,
    }
}

pub(crate) fn review_input(
    repo: &Path,
    cwd: &Path,
    mode: ReviewMode,
    base_sha: String,
    head_sha: String,
    hunks: Vec<DiffHunk>,
    changed_files: Vec<String>,
) -> ReviewInput {
    ReviewInput {
        repo: repo.to_string_lossy().into_owned(),
        cwd: cwd.to_string_lossy().into_owned(),
        mode,
        pr: None,
        base_sha,
        head_sha,
        hunks,
        changed_files,
        author_instructions: None,
        source_snapshot: None,
    }
}
