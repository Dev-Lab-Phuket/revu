//! Frozen recorded input formats. Wire ordering is part of the digest.
use std::{collections::BTreeSet, io, sync::Arc};

use revu_core::{
    input::{DiffHunk, RecordedInputSnapshot, ReviewInput, ReviewMode},
    path::is_repo_relative_path,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::chunk::{
    CallerStatus, ChunkMeta, ChunkWork, LineRange, ReviewChunk, RuntimeChunkMeta, sha256,
};

pub const RECORDED_RUN_INPUT_VERSION: u8 = 2;
pub const MAX_RECORDED_RUN_INPUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum RecordError {
    #[error("cannot record empty chunks")]
    Empty,
    #[error("recorded chunks must share repository and snapshot")]
    Mixed,
    #[error("unsafe recorded rerun input")]
    Unsafe,
    #[error("recorded rerun input too large")]
    TooLarge,
    #[error("recorded chunk not found")]
    ChunkNotFound,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordedChunkSource {
    pub mode: ReviewMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    pub base_sha: String,
    pub head_sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_base_sha: Option<String>,
    pub changed_files: Vec<String>,
    pub hunks: Vec<DiffHunk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_instructions: Option<String>,
}

impl From<&ReviewChunk> for RecordedChunkSource {
    fn from(chunk: &ReviewChunk) -> Self {
        let input = &chunk.input;
        Self {
            mode: input.mode,
            pr: input.pr,
            base_sha: input.base_sha.clone(),
            head_sha: input.head_sha.clone(),
            target_base_sha: chunk.target_base_sha.clone(),
            changed_files: input.changed_files.clone(),
            hunks: input.hunks.clone(),
            author_instructions: input.author_instructions.clone(),
        }
    }
}

impl RecordedChunkSource {
    pub(super) fn restore(
        &self,
        repo: String,
        cwd: String,
        snapshot: Option<Arc<RecordedInputSnapshot>>,
        chunk: ChunkMeta,
        work: ChunkWork,
    ) -> ReviewChunk {
        ReviewChunk {
            input: ReviewInput {
                repo,
                cwd,
                mode: self.mode,
                pr: self.pr,
                base_sha: self.base_sha.clone(),
                head_sha: self.head_sha.clone(),
                changed_files: self.changed_files.clone(),
                hunks: self.hunks.clone(),
                author_instructions: self.author_instructions.clone(),
                source_snapshot: snapshot,
            },
            target_base_sha: self.target_base_sha.clone(),
            chunk: RuntimeChunkMeta::new(chunk),
            work,
        }
    }

    pub(super) fn valid(&self) -> bool {
        self.mode != ReviewMode::Scan
            && self.pr.is_none_or(positive)
            && safe_paths(&self.changed_files)
            && self.hunks.iter().all(|hunk| {
                self.changed_files.contains(&hunk.file)
                    && hunk.new_start <= MAX_SAFE_INTEGER
                    && hunk.new_lines <= MAX_SAFE_INTEGER
                    && hunk.added_lines.iter().copied().all(positive)
            })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordedChunk {
    pub source: RecordedChunkSource,
    pub chunk: ChunkMeta,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work: Option<ChunkWork>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordedRunInput {
    pub version: u8,
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_snapshot: Option<Arc<RecordedInputSnapshot>>,
    pub chunks: Vec<RecordedChunk>,
    #[serde(skip)]
    original_order: Option<Arc<OriginalOrder>>,
}

#[derive(Debug)]
struct OriginalOrder {
    compact: String,
    // Retain the stored order only as long as the typed payload is unmodified.
    typed_digest: String,
}

impl PartialEq for RecordedRunInput {
    fn eq(&self, other: &Self) -> bool {
        self.version == other.version
            && self.repo == other.repo
            && self.source_snapshot == other.source_snapshot
            && self.chunks == other.chunks
    }
}

pub fn build_recorded_run_input(chunks: &[ReviewChunk]) -> Result<RecordedRunInput, RecordError> {
    let first = chunks.first().ok_or(RecordError::Empty)?;
    if !chunks.iter().all(|chunk| {
        chunk.input.repo == first.input.repo
            && chunk.input.source_snapshot == first.input.source_snapshot
    }) {
        return Err(RecordError::Mixed);
    }
    let input = RecordedRunInput {
        version: RECORDED_RUN_INPUT_VERSION,
        repo: first.input.repo.clone(),
        source_snapshot: first.input.source_snapshot.clone(),
        original_order: None,
        chunks: chunks
            .iter()
            .map(|chunk| RecordedChunk {
                source: chunk.into(),
                chunk: chunk.chunk.wire.clone(),
                work: Some(chunk.work.clone()),
            })
            .collect(),
    };
    serialize_recorded_run_input(&input)?;
    Ok(input)
}

pub fn parse_recorded_run_input(bytes: &[u8]) -> Result<RecordedRunInput, RecordError> {
    if bytes.len() > MAX_RECORDED_RUN_INPUT_BYTES {
        return Err(RecordError::TooLarge);
    }
    // The shared input DTOs also accept unknown fields for non-recording consumers.
    // Validate these wire subobjects before typed deserialization can discard them.
    let json: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| RecordError::Unsafe)?;
    let keys = |value: &serde_json::Value, allowed: &[&str]| {
        value
            .as_object()
            .is_some_and(|fields| fields.keys().all(|key| allowed.contains(&key.as_str())))
    };
    if let Some(snapshot) = json.get("source_snapshot")
        && (!keys(snapshot, &["version", "patch", "entries", "digest"])
            || !snapshot["entries"].as_array().is_some_and(|entries| {
                entries
                    .iter()
                    .all(|entry| keys(entry, &["path", "mode", "oid", "deleted"]))
            }))
    {
        return Err(RecordError::Unsafe);
    }
    for chunk in json["chunks"].as_array().ok_or(RecordError::Unsafe)? {
        if !chunk["source"]["hunks"].as_array().is_some_and(|hunks| {
            hunks.iter().all(|hunk| {
                keys(
                    hunk,
                    &["file", "text", "new_start", "new_lines", "added_lines"],
                )
            })
        }) {
            return Err(RecordError::Unsafe);
        }
        if let Some(work) = chunk.get("work") {
            if work.is_null() {
                return Err(RecordError::Unsafe);
            }
            if let Some(declarations) = work["declarations"].as_array()
                && !declarations.iter().all(|item| {
                    keys(
                        item,
                        &[
                            "id",
                            "kind",
                            "name",
                            "start",
                            "end",
                            "exported",
                            "signature",
                            "file",
                            "text",
                        ],
                    )
                })
            {
                return Err(RecordError::Unsafe);
            }
        }
    }
    let mut input = serde_json::from_slice(bytes).map_err(|_| RecordError::Unsafe)?;
    let typed = serialize_typed(&input)?;
    // Valid records have named keys and safe integers, so compact ordered JSON
    // matches JSON.stringify. Do not retain a second payload for identical bytes.
    let compact = write_record_json(&json)?;
    if typed != compact {
        input.original_order = Some(Arc::new(OriginalOrder {
            compact,
            typed_digest: sha256(typed),
        }));
    }
    Ok(input)
}

#[derive(Default)]
struct BoundedJson(Vec<u8>);

impl io::Write for BoundedJson {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_RECORDED_RUN_INPUT_BYTES - self.0.len() {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn serialize_recorded_run_input(input: &RecordedRunInput) -> Result<String, RecordError> {
    let typed = serialize_typed(input)?;
    if let Some(original) = &input.original_order
        && sha256(&typed) == original.typed_digest
    {
        return Ok(original.compact.clone());
    }
    Ok(typed)
}

fn serialize_typed(input: &RecordedRunInput) -> Result<String, RecordError> {
    if !valid_record(input) {
        return Err(RecordError::Unsafe);
    }
    write_record_json(input)
}

fn write_record_json(value: &impl Serialize) -> Result<String, RecordError> {
    let mut bytes = BoundedJson::default();
    serde_json::to_writer(&mut bytes, value).map_err(|error| {
        if error.io_error_kind() == Some(io::ErrorKind::FileTooLarge) {
            RecordError::TooLarge
        } else {
            RecordError::Unsafe
        }
    })?;
    String::from_utf8(bytes.0).map_err(|_| RecordError::Unsafe)
}

pub fn recorded_run_input_digest(input: &RecordedRunInput) -> Result<String, RecordError> {
    serialize_recorded_run_input(input).map(sha256)
}

fn valid_record(input: &RecordedRunInput) -> bool {
    matches!(input.version, 1 | 2)
        && !input.repo.is_empty()
        && !input.chunks.is_empty()
        && unique(input.chunks.iter().map(|item| item.chunk.id.as_str()))
        && input.source_snapshot.as_ref().is_none_or(|snapshot| {
            snapshot
                .entries
                .iter()
                .all(|entry| is_repo_relative_path(&entry.path))
        })
        && input.chunks.iter().all(|record| {
            record.source.valid()
                && valid_chunk_meta(&record.chunk, &record.source.changed_files)
                && match (input.version, &record.work) {
                    (1, None) => true,
                    (2, Some(work)) => valid_work(work, record),
                    _ => false,
                }
        })
}

pub(super) fn valid_chunk_meta(chunk: &ChunkMeta, changed_files: &[String]) -> bool {
    !chunk.id.is_empty()
        && chunk.index < chunk.total
        && chunk.total as u64 <= MAX_SAFE_INTEGER
        && safe_paths(&chunk.files)
        && chunk.files.iter().all(|file| changed_files.contains(file))
        && chunk
            .other_files
            .iter()
            .all(|file| is_repo_relative_path(&file.path) && file.hunks as u64 <= MAX_SAFE_INTEGER)
}

fn valid_work(work: &ChunkWork, record: &RecordedChunk) -> bool {
    if work.semantic_id() != record.chunk.id {
        return false;
    }
    let source = &record.source;
    let present = |file: &String| record.chunk.files.contains(file);
    match work {
        ChunkWork::Ordinary { fallback, .. } => fallback
            .as_ref()
            .is_none_or(|fallback| source.changed_files.contains(&fallback.file)),
        ChunkWork::Body {
            file,
            ranges,
            owned_added,
            file_end,
            declarations,
            header,
            ..
        } => {
            if !present(file)
                || !positive(*file_end)
                || ranges.is_empty()
                || !valid_ranges(ranges, *file_end)
                || !valid_ranges(owned_added, *file_end)
                || header.file != *file
                || header.end > *file_end
                || !valid_slice(header.start, header.end, &header.text)
                || declarations.is_empty()
                || !unique(declarations.iter().map(|item| item.declaration.id.as_str()))
            {
                return false;
            }
            let inside = |start, end| {
                ranges
                    .iter()
                    .any(|range| range.contains(start) && range.contains(end))
            };
            let eligible: BTreeSet<_> = source
                .hunks
                .iter()
                .filter(|hunk| hunk.file == *file)
                .flat_map(|hunk| hunk.added_lines.iter().copied())
                .collect();
            declarations.iter().all(|item| {
                let d = &item.declaration;
                item.file == *file
                    && !d.id.is_empty()
                    && !d.name.is_empty()
                    && !d.signature.is_empty()
                    && valid_slice(d.start as u64, d.end as u64, &item.text)
                    && inside(d.start as u64, d.end as u64)
            }) && owned_added.iter().all(|range| {
                inside(range.start, range.end)
                    && eligible.range(range.start..=range.end).count() as u64
                        == range.end - range.start + 1
            })
        }
        ChunkWork::FileLevel {
            file,
            file_end,
            exports,
            callers,
            ..
        } => {
            present(file)
                && positive(*file_end)
                && unique(exports.iter().map(|item| item.id.as_str()))
                && exports.iter().all(|item| {
                    !item.id.is_empty()
                        && !item.name.is_empty()
                        && !item.signature.is_empty()
                        && (1..=*file_end).contains(&item.line)
                        && item.declaration_id.as_ref().is_none_or(|id| !id.is_empty())
                })
                && callers.callers.len() <= 40
                && (callers.status != CallerStatus::Unavailable || callers.callers.is_empty())
                && callers.callers.iter().all(|site| {
                    is_repo_relative_path(&site.file)
                        && positive(site.line)
                        && site.text.encode_utf16().count() <= 4001
                        && exports.iter().any(|item| item.name == site.export_name)
                })
        }
    }
}

fn safe_paths(paths: &[String]) -> bool {
    !paths.is_empty()
        && paths.iter().all(|file| is_repo_relative_path(file))
        && unique(paths.iter().map(String::as_str))
}

fn unique<'a>(mut values: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = BTreeSet::new();
    values.all(|value| seen.insert(value))
}

fn positive(value: u64) -> bool {
    (1..=MAX_SAFE_INTEGER).contains(&value)
}

fn valid_ranges(ranges: &[LineRange], max: u64) -> bool {
    ranges
        .iter()
        .all(|range| positive(range.start) && range.start <= range.end && range.end <= max)
        && ranges.windows(2).all(|w| w[0].end < w[1].start)
}

fn valid_slice(start: u64, end: u64, text: &str) -> bool {
    positive(start)
        && positive(end)
        && start <= end
        && text.split('\n').count() as u64 == end - start + 1
}
