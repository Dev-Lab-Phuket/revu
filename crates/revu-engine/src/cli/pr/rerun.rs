//! Pinned, dry-run-only replay through the ordinary PR guards and stages.
use std::{collections::BTreeMap, io::Write, path::Path};

use serde_json::{Value, json};

use crate::{
    cli::run_completion::put_run_input,
    feedback::command_host::CommandGuards,
    input::{
        chunk::ReviewChunk,
        git::{is_git_object_id, local::PrepareContext, snapshot::RecordedSnapshotCapture},
        pr::{HunkSpan, PrScope, PreparedPrInput},
        recorded_input::build_recorded_run_input,
        rerun::{RerunManifestV3, materialize_recorded_input, rerun_manifest_v3_digest},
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
    let materialized = materialize_recorded_input(
        context.git,
        root,
        context.tmp,
        &chunk.input,
        context.options,
        context.diagnostic,
    )?;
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
            prepared_changes: Vec::new(),
            head_blobs: None,
            reviewed_tree: String::new(),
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

pub(super) struct Record(Option<Vec<RerunManifestV3>>);
impl Record {
    pub fn manifest(&self) -> Value {
        self.0.as_ref().map_or_else(
            || json!({"chunks":[{"unavailable":"storage-unavailable"}]}),
            |refs| json!({"chunks":refs}),
        )
    }
    pub fn digest(&self, chunk: &str) -> Option<&str> {
        self.0
            .as_ref()?
            .iter()
            .find(|row| row.chunk_id == chunk)
            .map(|row| row.digest.as_str())
    }
}

pub(super) fn record(
    state: &mut StateDb,
    id: &str,
    repo: &str,
    chunks: &[ReviewChunk],
    warn: &dyn Fn(&str),
) -> Record {
    if chunks.is_empty() {
        return Record(Some(Vec::new()));
    }
    Record(
        (|| -> super::Result<_> {
            let mut input = build_recorded_run_input(chunks)?;
            // PR preparation carries a checkout path in ReviewInput.repo; persisted
            // history uses the verified provider identity, not a host path.
            input.repo = repo.to_owned();
            // Publish references only after the immutable input is committed.
            let input_ref = put_run_input(state, id, &input)?;
            let refs: Vec<_> = input
                .chunks
                .iter()
                .map(|chunk| RerunManifestV3 {
                    version: 3,
                    digest: rerun_manifest_v3_digest(&input_ref, &chunk.chunk.id),
                    input_ref: input_ref.clone(),
                    chunk_id: chunk.chunk.id.clone(),
                })
                .collect();
            if serde_json::to_vec(&refs)?.len()
                > crate::output::protocol::MAX_OUTPUT_EVENT_BYTES / 2
            {
                return Err("recorded chunk manifest too large".into());
            }
            Ok(refs)
        })()
        .map_err(|error| warn(&format!("Recorded PR rerun unavailable: {error}")))
        .ok(),
    )
}
