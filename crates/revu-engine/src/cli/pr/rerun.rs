//! Pinned, dry-run-only replay through the ordinary PR guards and stages.
use std::{collections::BTreeMap, io::Write, path::Path};

use serde_json::{Value, json};

use crate::{
    cli::run_completion::put_run_input,
    feedback::command_host::CommandGuards,
    input::{
        chunk::ReviewChunk,
        git::{
            is_git_object_id,
            local::{PrepareContext, comparison_changes, optional_blobs},
            snapshot::RecordedSnapshotCapture,
        },
        pr::{HunkSpan, PrScope, PreparedPrInput},
        recorded_input::build_recorded_run_input,
        rerun::{materialize_recorded_input, recorded_rerun_manifests},
    },
};

use super::{PrOptions, PrOutput, PrRef, Result, StateDb, run_pr_inner};

pub async fn run_pr_exact_chunk(
    options: PrOptions<'_>,
    stream: impl Write,
    run_id: &str,
    chunk: ReviewChunk,
) -> Result<PrOutput> {
    if !options.dry_run || options.post || options.force || options.profile != Some("deep") {
        return Err("exact PR rerun requires deep profile, dry run, and no guard bypass".into());
    }
    run_pr_inner(
        options,
        stream,
        Some(run_id),
        Some(chunk),
        None,
        CommandGuards::default(),
    )
    .await
}

pub(super) fn prepare(
    context: PrepareContext<'_>,
    root: &Path,
    reference: &PrRef,
    chunk: &mut ReviewChunk,
) -> Result<PreparedPrInput> {
    let target_base = chunk
        .target_base_sha
        .as_deref()
        .filter(|sha| is_git_object_id(sha))
        .ok_or("recorded PR target base unavailable")?
        .to_owned();
    if chunk.input.repo != reference.repo
        || chunk.input.pr != Some(reference.number)
        || chunk.input.mode != revu_core::types::ReviewMode::Pr
    {
        return Err("recorded chunk belongs to another pull request".into());
    }
    let mut materialized = materialize_recorded_input(
        context.git,
        root,
        context.tmp,
        &chunk.input,
        context.options,
        context.diagnostic,
    )?;
    let pinned = (|| -> Result<_> {
        let context = PrepareContext {
            git: materialized.worktree.git(),
            ..context
        };
        let cwd = materialized.worktree.cwd();
        let input = &materialized.input;
        let range = [input.base_sha.as_str(), input.head_sha.as_str()];
        let changes = comparison_changes(context, cwd, &range)?;
        let tree = context
            .git
            .resolve_tree(cwd, &input.head_sha, context.options)?;
        let blobs = optional_blobs(context, cwd, &tree, &input.changed_files)?;
        Ok((changes, tree, blobs))
    })();
    let (prepared_changes, reviewed_tree, head_blobs) = match pinned {
        Ok(pinned) => pinned,
        Err(error) => {
            materialized
                .worktree
                .cleanup_after_failure(context.git, context.diagnostic);
            return Err(error);
        }
    };
    // The persisted slug was validated above; context resolves the trusted checkout path.
    materialized.input.repo = root.to_string_lossy().into_owned();
    chunk.input = materialized.input.clone();
    let mut lines = BTreeMap::<String, Vec<u64>>::new();
    let mut spans = BTreeMap::<String, Vec<HunkSpan>>::new();
    for hunk in &chunk.input.hunks {
        lines
            .entry(hunk.file.clone())
            .or_default()
            .extend(&hunk.added_lines);
        if hunk.new_lines > 0 {
            spans.entry(hunk.file.clone()).or_default().push(HunkSpan {
                start: hunk.new_start,
                end: hunk.new_start.saturating_add(hunk.new_lines - 1),
            });
        }
    }
    Ok(PreparedPrInput {
        reference: reference.clone(),
        prepared: crate::input::git::local::PreparedInput {
            input: materialized.input,
            prepared_changes,
            head_blobs,
            reviewed_tree,
            snapshot: RecordedSnapshotCapture::unsupported(),
            checkout: materialized.worktree,
        },
        scope: PrScope::Full,
        scope_reason: "recorded chunk".into(),
        target_base_sha: target_base,
        full_added_lines: lines,
        full_hunk_spans: spans,
        scoped_files: None,
        delta_hunks: None,
        delta_unverifiable_files: None,
    })
}

pub(super) fn record(
    state: &mut StateDb,
    id: &str,
    repo: &str,
    chunks: &[ReviewChunk],
    warn: &dyn Fn(&str),
) -> Value {
    let recorded = (|| -> Result<_> {
        let mut input = build_recorded_run_input(chunks)?;
        // Persist the provider identity, not the host checkout path.
        input.repo = repo.to_owned();
        let input_ref = put_run_input(state, id, &input)?;
        Ok(recorded_rerun_manifests(&input, &input_ref))
    })();
    match recorded {
        Ok(chunks) => json!({"chunks":chunks}),
        Err(error) => {
            warn(&format!("Recorded PR rerun unavailable: {error}"));
            json!({"chunks":[{"unavailable":"storage-unavailable"}]})
        }
    }
}
