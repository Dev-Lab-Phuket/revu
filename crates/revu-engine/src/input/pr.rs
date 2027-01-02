//! Prepare an offline-injectable PR comparison pinned to provider revisions.

pub mod base_recovery;
mod incremental;

pub use crate::pipeline::pr_snapshot::PrSnapshotOptions;
use crate::pipeline::{linked, pr_snapshot};

use revu_core::types::ReviewInput;

use self::base_recovery::{FETCH_TIMEOUT, ensure_base_commit};
use self::incremental::{Comparison, Scoped, full_added_lines, scope};
use super::git::check_cancelled;
use super::git::local::{
    PrepareContext, PrepareError, PreparedInput, comparison_changes, comparison_hunks,
    optional_blobs, required, review_input,
};
use super::git::snapshot::RecordedSnapshotCapture;
use super::pr_provider::{PrInfo, PrRef, VcsProvider};
use super::selection::{SelectionOptions, select_review_input};
use super::worktree::{Worktree, WorktreeKind};
use crate::cli::local_repo::local_review_root;
use crate::diff::parse::changed_paths;
pub use incremental::PrScope;
use revu_core::input::{DiffHunk, ReviewMode};
use revu_core::path::parse_github_origin;
use revu_core::profile::is_stronger_profile;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Duration;

#[derive(Default)]
pub struct PreparePrOptions<'a> {
    pub incremental_from: Option<&'a str>,
    pub reviewed_base_sha: Option<&'a str>,
    pub reviewed_tree_oid: Option<&'a str>,
    pub reviewed_blobs: Option<&'a BTreeMap<String, String>>,
    pub full: bool,
    pub fresh: bool,
    pub requested_profile: Option<&'a str>,
    pub reviewed_profile: Option<&'a str>,
    pub selection_options: SelectionOptions<'a>,
    pub fetch_timeout: Option<Duration>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HunkSpan {
    pub start: u64,
    pub end: u64,
}

#[derive(Debug)]
pub struct PreparedPrInput {
    pub reference: PrRef,
    pub prepared: PreparedInput,
    pub scope: PrScope,
    pub scope_reason: String,
    pub target_base_sha: String,
    pub full_added_lines: BTreeMap<String, Vec<u64>>,
    pub full_hunk_spans: BTreeMap<String, Vec<HunkSpan>>,
    pub scoped_files: Option<Vec<String>>,
    pub delta_hunks: Option<Vec<DiffHunk>>,
    pub delta_unverifiable_files: Option<BTreeSet<String>>,
}

impl PreparedPrInput {
    /// Scope context evidence without changing the base/head or the full
    /// comparison metadata used for GitHub comment placement.
    pub(crate) fn context_input(&self, selected: &ReviewInput) -> std::io::Result<ReviewInput> {
        let pinned = &self.prepared.input;
        if selected.mode != ReviewMode::Pr
            || selected.repo != pinned.repo
            || selected.cwd != pinned.cwd
            || selected.base_sha != pinned.base_sha
            || selected.head_sha != pinned.head_sha
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "PR context comparison does not match the pinned checkout",
            ));
        }
        let mut input = selected.clone();
        if let Some(scoped) = &self.scoped_files {
            let paths: BTreeSet<_> = scoped
                .iter()
                .map(String::as_str)
                .chain(selected.hunks.iter().map(|h| h.file.as_str()))
                .collect();
            input
                .changed_files
                .retain(|file| paths.contains(file.as_str()));
        }
        Ok(input)
    }

    /// QMD topic input narrowed to signed changed lines shared by the latest
    /// push and the selected PR comparison. Unverifiable files keep their hunks.
    pub fn delta_context_input(&self, selected: &ReviewInput) -> std::io::Result<ReviewInput> {
        let mut input = self.context_input(selected)?;
        if let Some(delta) = &self.delta_hunks {
            let mut selected_lines: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
            for hunk in &selected.hunks {
                selected_lines.entry(&hunk.file).or_default().extend(
                    hunk.text
                        .split('\n')
                        .skip(1)
                        .filter(|line| line.starts_with(['+', '-'])),
                );
            }
            input.hunks.retain(|hunk| {
                self.delta_unverifiable_files
                    .as_ref()
                    .is_some_and(|files| files.contains(&hunk.file))
            });
            input.hunks.extend(delta.iter().filter_map(|hunk| {
                filter_topic_hunk(hunk, selected_lines.get(hunk.file.as_str())?)
            }));
        }
        Ok(input)
    }

    pub async fn prepare_context_snapshot(
        &self,
        selected: &ReviewInput,
        options: &PrSnapshotOptions<'_>,
    ) -> std::io::Result<Option<crate::context::snapshot::SnapshotPreparation>> {
        pr_snapshot::prepare(&self.context_input(selected)?, options).await
    }

    /// Pass a host-minted binding independently of the configured context provider.
    /// Only install the corresponding ToolPolicy binding when this returns a handler.
    pub fn snapshot_reviewer_tools(
        &self,
        snapshot: &crate::context::snapshot::SnapshotPreparation,
        host: &crate::tools::policy::GitNexusBinding,
    ) -> Option<Box<dyn crate::tools::policy::ToolHandler>> {
        pr_snapshot::reviewer_tools(&self.prepared.input, snapshot, host)
    }

    pub async fn context_risk(
        &self,
        selected: &super::selection::SelectionResult,
        snapshot: Option<&crate::context::snapshot::SnapshotPreparation>,
        options: &PrSnapshotOptions<'_>,
    ) -> std::io::Result<Option<crate::stages::risk::RiskStageResult>> {
        pr_snapshot::risk(
            self.prepared.git(),
            &self.context_input(&selected.input)?,
            &selected.classifications,
            snapshot,
            options,
        )
        .await
    }

    pub async fn collect_linked_context(
        &self,
        selected: &ReviewInput,
        links: &[String],
        trivial: bool,
        env: &revu_core::child_env::ChildEnv,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> std::io::Result<Option<crate::context::linked::LinkedEvidence>> {
        self.collect_linked_context_with_outcomes(selected, links, trivial, env, cancel)
            .await
            .map(|result| result.map(|collection| collection.evidence))
    }

    pub(crate) async fn collect_linked_context_with_outcomes(
        &self,
        selected: &ReviewInput,
        links: &[String],
        trivial: bool,
        env: &revu_core::child_env::ChildEnv,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> std::io::Result<Option<crate::context::linked::LinkedCollection>> {
        linked::collect(&self.context_input(selected)?, links, trivial, env, cancel).await
    }
}

fn filter_topic_hunk(hunk: &DiffHunk, selected_lines: &BTreeSet<&str>) -> Option<DiffHunk> {
    let mut lines = hunk.text.split('\n');
    let mut text = lines.next()?.to_owned();
    let mut original_additions = hunk.added_lines.iter().copied();
    let mut added_lines = Vec::new();
    let mut removed_additions = 0;
    let mut has_changes = false;
    for line in lines {
        let is_addition = line.starts_with('+');
        let addition = if is_addition {
            original_additions.next()
        } else {
            None
        };
        if is_addition || line.starts_with('-') {
            if !selected_lines.contains(line) {
                removed_additions += u64::from(is_addition);
                continue;
            }
            has_changes = true;
            added_lines.extend(addition);
        }
        text.push('\n');
        text.push_str(line);
    }
    // Preserve the original header and head coordinates for this topic-only view.
    has_changes.then(|| DiffHunk {
        file: hunk.file.clone(),
        text,
        new_start: hunk.new_start,
        new_lines: hunk.new_lines - removed_additions,
        added_lines,
    })
}

pub enum PrRequest<'a> {
    Number(u64),
    Ref(&'a PrRef),
}

pub fn prepare_pr_input(
    context: PrepareContext<'_>,
    cwd: &Path,
    request: PrRequest<'_>,
    provider: &dyn VcsProvider,
    options: &PreparePrOptions<'_>,
) -> Result<PreparedPrInput, PrepareError> {
    with_pinned_pr(
        context,
        cwd,
        request,
        provider,
        options.fetch_timeout,
        |repo, origin, info, checkout, base, head| {
            let context = PrepareContext {
                git: checkout.git(),
                ..context
            };
            let cwd = checkout.cwd();
            let range = [base.as_str(), head.as_str()];
            let changes = comparison_changes(context, cwd, &range)?;
            let changed = changed_paths(&changes);
            let full_hunks = comparison_hunks(context, cwd, &range)?;
            let tree = context.git.resolve_tree(cwd, &head, context.options)?;
            let blobs = optional_blobs(context, cwd, &tree, &changed)?;
            let mut chosen = scope(
                context,
                Comparison {
                    cwd,
                    base: &base,
                    head: &head,
                    tree: &tree,
                    blobs: blobs.as_ref(),
                    full_hunks: &full_hunks,
                },
                options,
            )?;
            let mut input = review_input(
                repo,
                cwd,
                ReviewMode::Pr,
                base,
                info.head_sha.clone(),
                std::mem::take(&mut chosen.hunks),
                changed,
            );
            input.pr = Some(info.number);
            if chosen.scope == PrScope::Incremental {
                let reason = if options.fresh {
                    Some("re-review requested with --fresh".to_owned())
                } else if is_stronger_profile(options.requested_profile, options.reviewed_profile) {
                    Some(format!(
                        "profile {} stronger than last reviewed {}",
                        options.requested_profile.unwrap_or_default(),
                        options.reviewed_profile.unwrap_or_default()
                    ))
                } else {
                    None
                };
                if let Some(reason) = reason {
                    let selection = &options.selection_options;
                    let eligible = !select_review_input(
                        context.git,
                        &input,
                        SelectionOptions {
                            review_ignore: selection.review_ignore,
                            repo_ignore: selection.repo_ignore,
                            full_hunks: selection.full_hunks,
                        },
                    )
                    .input
                    .hunks
                    .is_empty();
                    if !eligible {
                        chosen = Scoped::full(&full_hunks, reason);
                        input.hunks = std::mem::take(&mut chosen.hunks);
                    }
                }
            }
            let mut spans = BTreeMap::<String, Vec<HunkSpan>>::new();
            for hunk in full_hunks.iter().filter(|hunk| hunk.new_lines > 0) {
                spans.entry(hunk.file.clone()).or_default().push(HunkSpan {
                    start: hunk.new_start,
                    end: hunk.new_start + hunk.new_lines - 1,
                });
            }
            let added = full_added_lines(&full_hunks);
            Ok((
                input, changes, tree, blobs, chosen, spans, added, origin, info,
            ))
        },
    )
    .map(
        |(
            (
                input,
                prepared_changes,
                reviewed_tree,
                head_blobs,
                chosen,
                full_hunk_spans,
                full_added_lines,
                origin,
                info,
            ),
            checkout,
        )| PreparedPrInput {
            reference: PrRef {
                repo: origin,
                number: info.number,
            },
            prepared: PreparedInput {
                input,
                prepared_changes,
                reviewed_tree,
                head_blobs,
                checkout,
                snapshot: RecordedSnapshotCapture::unsupported(),
            },
            scope: chosen.scope,
            scope_reason: chosen.reason,
            target_base_sha: info.base_sha,
            full_hunk_spans,
            full_added_lines,
            scoped_files: chosen.files,
            delta_hunks: chosen.delta_hunks,
            delta_unverifiable_files: chosen.unverifiable,
        },
    )
}

/// Materialize and verify the same exact checkout for every read-only PR comparison.
/// A consumer chooses how much of the comparison to read before taking ownership.
pub(crate) fn with_pinned_pr<T>(
    context: PrepareContext<'_>,
    cwd: &Path,
    request: PrRequest<'_>,
    provider: &dyn VcsProvider,
    fetch_timeout: Option<Duration>,
    prepare: impl FnOnce(&Path, String, PrInfo, &Worktree, String, String) -> Result<T, PrepareError>,
) -> Result<(T, Worktree), PrepareError> {
    let git = context.git.for_pull_request();
    let context = PrepareContext {
        git: &git,
        ..context
    };
    let repo = local_review_root(context.git, cwd, context.options)?;
    let origin = required(context.git.text(
        &repo,
        &["config", "--get", "remote.origin.url"],
        context.options,
    )?)?;
    let origin =
        parse_github_origin(&origin).map_err(|error| PrepareError::Message(error.to_string()))?;
    let by_number;
    let reference = match request {
        PrRequest::Number(number) => {
            by_number = PrRef {
                repo: origin.clone(),
                number,
            };
            &by_number
        }
        PrRequest::Ref(reference) => reference,
    };
    assert_repo(&origin, &reference.repo)?;
    check_cancelled(context.options.cancelled)?;
    let info = provider
        .pr_info(reference)
        .map_err(PrepareError::Provider)?;
    assert_repo(&origin, &info.repo)?;
    if info.number != reference.number {
        return Err(PrepareError::Message(format!(
            "PR metadata number mismatch: expected {}, got {}",
            reference.number, info.number
        )));
    }
    check_cancelled(context.options.cancelled)?;
    let fetch = provider.fetch_git(&info, &repo, context.git, context.options);
    let fetch = fetch.map_err(PrepareError::Provider)?;
    provider
        .fetch_head(&info, &repo, &fetch, context.options)
        .map_err(PrepareError::Provider)?;
    ensure_base_commit(
        &fetch,
        &repo,
        &info.base_sha,
        &info.base_ref,
        fetch_timeout.unwrap_or(FETCH_TIMEOUT),
        context.options,
    )?;
    let checkout = Worktree::create(
        context.git,
        &repo,
        context.tmp,
        WorktreeKind::Pr,
        &info.head_sha,
    )?;
    let result = (|| {
        let cwd = checkout.cwd();
        provider
            .checkout_worktree(&info, cwd, &repo, context.git, context.options)
            .map_err(PrepareError::Provider)?;
        let head = context.git.resolve_commit(cwd, "HEAD", context.options)?;
        if !head.eq_ignore_ascii_case(&info.head_sha) {
            return Err(PrepareError::Message(format!(
                "PR checkout HEAD mismatch: expected {}, got {head}",
                info.head_sha
            )));
        }
        let base = context.git.merge_base(
            cwd,
            &info.base_sha.to_ascii_lowercase(),
            &head,
            context.options,
        )?;
        let output = prepare(&repo, origin, info, &checkout, base, head)?;
        check_cancelled(context.options.cancelled)?;
        Ok(output)
    })();
    match result {
        Ok(output) => Ok((output, checkout)),
        Err(error) => {
            checkout.cleanup_after_failure(context.git, context.diagnostic);
            Err(error)
        }
    }
}

fn assert_repo(origin: &str, expected: &str) -> Result<(), PrepareError> {
    if origin.eq_ignore_ascii_case(expected) {
        Ok(())
    } else {
        Err(PrepareError::Message(format!(
            "local repo origin {origin} does not match PR base {expected}"
        )))
    }
}
