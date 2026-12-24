//! Reconstruct recorded chunks and materialize only verified immutable inputs.
use std::{collections::BTreeMap, path::Path};

use revu_core::input::{DiffHunk, RecordedInputSnapshot, ReviewInput, ReviewMode};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::{
    chunk::{ChunkMeta, ChunkWork, ReviewChunk, framed, js_cmp, sha256},
    docs_contract::DOCS_CONTRACT_CHUNK_PREFIX,
    git::{
        Git, GitError, GitOptions, check_cancelled,
        local::required,
        snapshot::{SNAPSHOT_LIMIT, snapshot_payload},
    },
    recorded_input::{
        RecordError, RecordedChunkSource, RecordedRunInput, recorded_run_input_digest,
        valid_chunk_meta,
    },
    worktree::{Worktree, WorktreeError, WorktreeKind, add_worktree},
};
use crate::diff::parse::{changed_paths, safe_tree_path};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RerunManifestV3 {
    pub version: u8,
    pub input_ref: String,
    pub chunk_id: String,
    pub digest: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RerunManifestV2 {
    pub version: u8,
    pub source: InlineSource,
    pub chunk: ChunkMeta,
    pub rerun: RerunOptions,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RerunOptions {
    pub profile: String,
    pub post: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InlineSource {
    pub repo: String,
    pub mode: ReviewMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    pub base_sha: String,
    pub head_sha: String,
    pub changed_files: Vec<String>,
    pub hunks: Vec<DiffHunk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_instructions: Option<String>,
    pub snapshot: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub digest: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
pub enum ReconstructionError {
    #[error("rerun input unavailable")]
    Unavailable,
    #[error("documentation-contract rerun unsupported")]
    DocumentationContractUnsupported,
}

pub fn rerun_manifest_v3_digest(input_ref: &str, chunk_id: &str) -> String {
    framed("revu-rerun/v3", [input_ref, chunk_id])
}

pub(crate) fn recorded_rerun_manifests(
    input: &RecordedRunInput,
    input_ref: &str,
) -> Vec<RerunManifestV3> {
    input
        .chunks
        .iter()
        .map(|entry| manifest_v3(input_ref, &entry.chunk.id))
        .collect()
}

pub(crate) fn rerun_manifest_digests(
    rerun: &serde_json::Value,
) -> BTreeMap<&str, &serde_json::Value> {
    rerun["chunks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|manifest| Some((manifest["chunk_id"].as_str()?, &manifest["digest"])))
        .collect()
}

pub fn chunk_rerun_manifest_v3(
    input: &RecordedRunInput,
    chunk_id: &str,
) -> Result<RerunManifestV3, RecordError> {
    let input_ref = recorded_run_input_digest(input)?;
    if !input
        .chunks
        .iter()
        .any(|record| record.chunk.id == chunk_id)
    {
        return Err(RecordError::ChunkNotFound);
    }
    Ok(manifest_v3(&input_ref, chunk_id))
}

fn manifest_v3(input_ref: &str, chunk_id: &str) -> RerunManifestV3 {
    RerunManifestV3 {
        version: 3,
        digest: rerun_manifest_v3_digest(input_ref, chunk_id),
        input_ref: input_ref.to_owned(),
        chunk_id: chunk_id.to_owned(),
    }
}

pub fn reconstruct_recorded_chunk(
    input: &RecordedRunInput,
    manifest: &RerunManifestV3,
    cwd: &str,
) -> Result<ReviewChunk, ReconstructionError> {
    use ReconstructionError as E;
    if manifest.version != 3
        || recorded_run_input_digest(input).as_deref() != Ok(manifest.input_ref.as_str())
        || manifest.digest != rerun_manifest_v3_digest(&manifest.input_ref, &manifest.chunk_id)
    {
        return Err(E::Unavailable);
    }
    if manifest.chunk_id.starts_with(DOCS_CONTRACT_CHUNK_PREFIX) {
        return Err(E::DocumentationContractUnsupported);
    }
    let record = input
        .chunks
        .iter()
        .find(|record| record.chunk.id == manifest.chunk_id)
        .ok_or(E::Unavailable)?;
    Ok(record.source.restore(
        input.repo.clone(),
        cwd.to_owned(),
        input.source_snapshot.clone(),
        record.chunk.clone(),
        record
            .work
            .clone()
            .unwrap_or_else(|| ChunkWork::ordinary(&record.chunk.id)),
    ))
}

pub fn inline_manifest_digest(manifest: &RerunManifestV2) -> String {
    let mut payload = manifest.clone();
    payload.source.digest.clear();
    sha256(serde_json::to_vec(&payload).unwrap())
}

pub fn reconstruct_inline_chunk(
    manifest: &RerunManifestV2,
    cwd: &str,
) -> Result<ReviewChunk, ReconstructionError> {
    let source = &manifest.source;
    let recorded = RecordedChunkSource {
        mode: source.mode,
        pr: source.pr,
        base_sha: source.base_sha.clone(),
        head_sha: source.head_sha.clone(),
        target_base_sha: None,
        changed_files: source.changed_files.clone(),
        hunks: source.hunks.clone(),
        author_instructions: source.author_instructions.clone(),
    };
    if manifest.version != 2
        || source.repo.is_empty()
        || source.snapshot.is_empty()
        || source.digest != inline_manifest_digest(manifest)
        || manifest.rerun.profile != "deep"
        || manifest.rerun.post
        || !recorded.valid()
        || !valid_chunk_meta(&manifest.chunk, &source.changed_files)
    {
        return Err(ReconstructionError::Unavailable);
    }
    Ok(recorded.restore(
        source.repo.clone(),
        cwd.to_owned(),
        None,
        manifest.chunk.clone(),
        ChunkWork::ordinary(&manifest.chunk.id),
    ))
}

#[derive(Debug, Error)]
pub enum MaterializeError {
    #[error("rerun input unavailable: immutable snapshot missing")]
    SnapshotMissing,
    #[error("rerun input unavailable: invalid snapshot")]
    InvalidSnapshot,
    #[error("unsafe snapshot path: {0}")]
    UnsafePath(String),
    #[error("rerun input unavailable: invalid snapshot entry")]
    InvalidEntry,
    #[error("rerun input unavailable: snapshot digest mismatch")]
    DigestMismatch,
    #[error("rerun checkout {side} mismatch: expected {expected}, got {actual}")]
    CheckoutMismatch {
        side: &'static str,
        expected: String,
        actual: String,
    },
    #[error("rerun snapshot changed-file mismatch")]
    FilesMismatch,
    #[error("rerun snapshot deletion mismatch: {0}")]
    DeletionMismatch(String),
    #[error("rerun snapshot content mismatch: {0}")]
    ContentMismatch(String),
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    Worktree(#[from] WorktreeError),
}

#[must_use = "the caller must clean up the rerun worktree"]
pub struct MaterializedInput {
    pub input: ReviewInput,
    pub worktree: Worktree,
}

pub fn materialize_recorded_input(
    git: &Git,
    checkout: &Path,
    tmp: &Path,
    input: &ReviewInput,
    options: GitOptions<'_>,
    mut diagnostic: impl FnMut(&str),
) -> Result<MaterializedInput, MaterializeError> {
    check_cancelled(options.cancelled)?;
    // Changes-mode capture deliberately stores the staged representation.
    let (side, revision, snapshot) = if input.mode == ReviewMode::Staged {
        let snapshot = input
            .source_snapshot
            .as_ref()
            .ok_or(MaterializeError::SnapshotMissing)?;
        validate_snapshot(snapshot)?;
        ("base", &input.base_sha, Some(snapshot))
    } else {
        ("HEAD", &input.head_sha, None)
    };
    let options = GitOptions {
        stdin: None,
        ..options
    };
    let pr_git = git.for_pull_request();
    let git = if input.mode == ReviewMode::Pr {
        &pr_git
    } else {
        git
    };
    let worktree = add_worktree(
        git,
        checkout,
        tmp,
        WorktreeKind::Rerun,
        revision,
        options,
        &mut diagnostic,
    )?;
    let outcome = (|| {
        let git = worktree.git();
        let cwd = worktree.cwd();
        let actual = git.resolve_commit(cwd, "HEAD", options)?;
        if !actual.eq_ignore_ascii_case(revision) {
            return Err(MaterializeError::CheckoutMismatch {
                side,
                expected: revision.clone(),
                actual,
            });
        }
        if let Some(snapshot) = snapshot {
            required(git.bytes(
                cwd,
                &["apply", "--index", "--binary"],
                GitOptions {
                    stdin: Some(snapshot.patch.as_bytes()),
                    ..options
                },
            )?)?;
            verify_snapshot(git, cwd, snapshot, options)?;
        }
        check_cancelled(options.cancelled)?;
        Ok(ReviewInput {
            cwd: cwd.to_string_lossy().into_owned(),
            ..input.clone()
        })
    })();
    match outcome {
        Ok(input) => Ok(MaterializedInput { input, worktree }),
        Err(error) => {
            worktree.cleanup_after_failure(git, diagnostic);
            Err(error)
        }
    }
}

fn validate_snapshot(snapshot: &RecordedInputSnapshot) -> Result<(), MaterializeError> {
    let bytes = snapshot_payload(snapshot).map_err(|_| MaterializeError::InvalidSnapshot)?;
    if snapshot.patch.is_empty() || bytes.len() > SNAPSHOT_LIMIT {
        return Err(MaterializeError::InvalidSnapshot);
    }
    for entry in &snapshot.entries {
        if !safe_tree_path(&entry.path) {
            return Err(MaterializeError::UnsafePath(entry.path.clone()));
        }
        let valid = if entry.deleted {
            entry.mode.as_deref().unwrap_or_default().is_empty()
                && entry.oid.as_deref().unwrap_or_default().is_empty()
        } else {
            matches!(entry.mode.as_deref(), Some("100644" | "100755"))
                && entry.oid.as_ref().is_some_and(|oid| {
                    (40..=64).contains(&oid.len())
                        && oid
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                })
        };
        if !valid {
            return Err(MaterializeError::InvalidEntry);
        }
    }
    if snapshot.digest != sha256(bytes) {
        return Err(MaterializeError::DigestMismatch);
    }
    Ok(())
}

fn verify_snapshot(
    git: &Git,
    cwd: &Path,
    snapshot: &RecordedInputSnapshot,
    options: GitOptions<'_>,
) -> Result<(), MaterializeError> {
    let mut changed = changed_paths(
        &git.prepared_changes(cwd, &["--cached"], options)?
            .ok_or(MaterializeError::FilesMismatch)?,
    );
    let mut expected: Vec<_> = snapshot.entries.iter().map(|entry| &entry.path).collect();
    changed.sort_by(|a, b| js_cmp(a, b));
    expected.sort_by(|a, b| js_cmp(a, b));
    if !changed.iter().eq(expected) {
        return Err(MaterializeError::FilesMismatch);
    }
    for entry in &snapshot.entries {
        let actual = git
            .text(
                cwd,
                &[
                    "ls-files",
                    "-s",
                    "-z",
                    "--",
                    &format!(":(literal){}", entry.path),
                ],
                options,
            )?
            .ok_or_else(|| MaterializeError::ContentMismatch(entry.path.clone()))?;
        if entry.deleted {
            if !actual.is_empty() {
                return Err(MaterializeError::DeletionMismatch(entry.path.clone()));
            }
        } else {
            let expected = format!(
                "{} {} 0\t{}\0",
                entry.mode.as_deref().unwrap_or_default(),
                entry.oid.as_deref().unwrap_or_default(),
                entry.path
            );
            if actual != expected {
                return Err(MaterializeError::ContentMismatch(entry.path.clone()));
            }
        }
    }
    Ok(())
}
