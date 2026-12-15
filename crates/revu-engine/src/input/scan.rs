//! Prepare committed HEAD scan files and deterministic directory chunks.

use super::chunk::{
    ChunkLimits, ChunkMeta, ChunkWork, ReviewChunk, RuntimeChunkMeta, Treatment, sha256,
};
use super::git::check_cancelled;
use super::git::local::{
    Checkout, PrepareContext, PrepareError, PreparedInput, required, review_input,
};
use super::git::snapshot::RecordedSnapshotCapture;
use super::worktree::prepare_head_worktree;
use crate::cli::local_repo::local_review_root;
use revu_core::input::{DiffHunk, ReviewInput, ReviewMode};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Path;

pub const SCAN_MAX_FILE_BYTES: usize = 1024 * 1024;
pub const SCAN_CHUNK_MAX_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanExclusionReason {
    Binary,
    Empty,
    Oversize,
    Symlink,
    Submodule,
    Unsafe,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ScanFile {
    pub path: String,
    pub oid: String,
    pub bytes: usize,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ScanExclusion {
    pub file: String,
    pub reason: ScanExclusionReason,
}

#[derive(Debug)]
pub struct ScanInput {
    pub prepared: PreparedInput,
    pub files: Vec<ScanFile>,
    pub exclusions: Vec<ScanExclusion>,
}

pub fn prepare_scan_input(
    context: PrepareContext<'_>,
    cwd: &Path,
) -> Result<ScanInput, PrepareError> {
    prepare_scan_with_reader(context, cwd, |path, max| {
        let mut bytes = Vec::new();
        File::open(path)?.take(max as u64).read_to_end(&mut bytes)?;
        Ok(bytes)
    })
}

/// The read seam lets fixtures inject rare I/O errors on the owned checkout.
pub fn prepare_scan_with_reader(
    context: PrepareContext<'_>,
    cwd: &Path,
    mut read: impl FnMut(&Path, usize) -> io::Result<Vec<u8>>,
) -> Result<ScanInput, PrepareError> {
    let repo = local_review_root(context.git, cwd, context.options)?;
    let worktree = prepare_head_worktree(
        context.git,
        &repo,
        context.tmp,
        context.options,
        context.diagnostic,
    )?;
    let result = (|| {
        let cwd = worktree.cwd();
        let head = worktree.head();
        let reviewed_tree = context.git.resolve_tree(cwd, head, context.options)?;
        let entries = required(context.git.text(
            cwd,
            &["ls-tree", "-r", "-z", head],
            context.options,
        )?)?;
        let mut files = Vec::new();
        let mut exclusions = Vec::new();
        for entry in entries.split('\0').filter(|s| !s.is_empty()) {
            check_cancelled(context.options.cancelled)?;
            let Some((header, path)) = entry.split_once('\t') else {
                continue;
            };
            let fields: Vec<_> = header.split(' ').collect();
            let [mode, kind @ ("blob" | "commit"), oid] = fields.as_slice() else {
                continue;
            };
            if !super::git::is_git_object_id(oid) || path.is_empty() {
                continue;
            }
            let reason = if !safe_scan_path(path) {
                Some(ScanExclusionReason::Unsafe)
            } else if *mode == "120000" {
                Some(ScanExclusionReason::Symlink)
            } else if *mode == "160000" || *kind == "commit" {
                Some(ScanExclusionReason::Submodule)
            } else if !matches!(*mode, "100644" | "100755") {
                Some(ScanExclusionReason::Unsafe)
            } else {
                None
            };
            let reason = match reason {
                Some(reason) => reason,
                None => {
                    let source = cwd.join(path);
                    let meta = fs::symlink_metadata(&source)?;
                    if !meta.is_file() {
                        ScanExclusionReason::Unsafe
                    } else if meta.len() > SCAN_MAX_FILE_BYTES as u64 {
                        ScanExclusionReason::Oversize
                    } else {
                        let raw = read(&source, SCAN_MAX_FILE_BYTES + 1)?;
                        if raw.len() > SCAN_MAX_FILE_BYTES {
                            ScanExclusionReason::Oversize
                        } else if raw.contains(&0) {
                            ScanExclusionReason::Binary
                        } else {
                            let text = String::from_utf8_lossy(&raw);
                            let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                            if text.is_empty() {
                                ScanExclusionReason::Empty
                            } else {
                                files.push(ScanFile {
                                    path: path.into(),
                                    oid: (*oid).into(),
                                    bytes: raw.len(),
                                    text: text.into(),
                                });
                                continue;
                            }
                        }
                    }
                }
            };
            exclusions.push(ScanExclusion {
                file: path.into(),
                reason,
            });
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        exclusions.sort_by(|a, b| a.file.cmp(&b.file));
        let input = review_input(
            &repo,
            cwd,
            ReviewMode::Scan,
            head.into(),
            head.into(),
            files.iter().map(full_hunk).collect(),
            files.iter().map(|f| f.path.clone()).collect(),
        );
        check_cancelled(context.options.cancelled)?;
        Ok((input, reviewed_tree, files, exclusions))
    })();
    match result {
        Ok((input, reviewed_tree, files, exclusions)) => Ok(ScanInput {
            prepared: PreparedInput {
                input,
                prepared_changes: vec![],
                head_blobs: None,
                reviewed_tree,
                snapshot: RecordedSnapshotCapture::unsupported(),
                checkout: Checkout::Worktree(worktree),
            },
            files,
            exclusions,
        }),
        Err(error) => {
            worktree.cleanup_after_failure(context.git, context.diagnostic);
            Err(error)
        }
    }
}

fn safe_scan_path(path: &str) -> bool {
    !path.contains('\\') && !path.split('/').any(|part| matches!(part, "" | "." | ".."))
}

fn file_lines(text: &str) -> impl Iterator<Item = &str> {
    text.split_terminator('\n')
}

fn full_hunk(file: &ScanFile) -> DiffHunk {
    let count = file_lines(&file.text).count() as u64;
    let mut text = format!("@@ -0,0 +1,{count} @@");
    for line in file_lines(&file.text) {
        text.push_str("\n+");
        text.push_str(line);
    }
    DiffHunk {
        file: file.path.clone(),
        text,
        new_start: 1,
        new_lines: count,
        added_lines: (1..=count).collect(),
    }
}

fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or(".", |(dir, _)| dir)
}

pub fn scan_chunk_id(
    head: &str,
    directory: &str,
    files: &[&ScanFile],
    limits: ChunkLimits,
) -> String {
    let mut fields = vec![
        "scan/v1".to_owned(),
        head.to_owned(),
        directory.to_owned(),
        limits.max_files.to_string(),
        limits.max_diff_lines.to_string(),
        SCAN_CHUNK_MAX_BYTES.to_string(),
    ];
    for file in files {
        fields.extend([file.path.clone(), file.oid.clone(), file.bytes.to_string()]);
    }
    sha256(fields.join("\0"))
}

pub fn scan_review_chunks(
    input: &ReviewInput,
    files: &[ScanFile],
    limits: ChunkLimits,
    treatments: Option<&BTreeMap<String, Treatment>>,
) -> Vec<ReviewChunk> {
    let selected: BTreeSet<_> = input.changed_files.iter().map(String::as_str).collect();
    let mut chunks = Vec::new();
    let treatments = treatments.filter(|map| !map.is_empty());
    let passes: &[_] = if treatments.is_some() {
        &[
            Some(Treatment::Full),
            Some(Treatment::Light),
            Some(Treatment::Skip),
        ]
    } else {
        &[None]
    };
    for &pass in passes {
        let mut directories = BTreeMap::<&str, Vec<&ScanFile>>::new();
        for file in files
            .iter()
            .filter(|file| selected.contains(file.path.as_str()))
        {
            if let Some(treatment) = pass
                && treatment
                    != treatments
                        .and_then(|map| map.get(&file.path))
                        .copied()
                        .unwrap_or(Treatment::Full)
            {
                continue;
            }
            directories
                .entry(directory(&file.path))
                .or_default()
                .push(file);
        }
        for (dir, files) in directories {
            let mut group = Vec::new();
            let (mut lines, mut bytes) = (0, 0);
            for file in files {
                let count = file_lines(&file.text).count();
                if !group.is_empty()
                    && (group.len() >= limits.max_files
                        || lines + count > limits.max_diff_lines
                        || bytes + file.bytes > SCAN_CHUNK_MAX_BYTES)
                {
                    chunks.push(scan_chunk(input, dir, &group, limits, pass));
                    group.clear();
                    (lines, bytes) = (0, 0);
                }
                group.push(file);
                lines += count;
                bytes += file.bytes;
                if count > limits.max_diff_lines || file.bytes > SCAN_CHUNK_MAX_BYTES {
                    chunks.push(scan_chunk(input, dir, &group, limits, pass));
                    group.clear();
                    (lines, bytes) = (0, 0);
                }
            }
            if !group.is_empty() {
                chunks.push(scan_chunk(input, dir, &group, limits, pass));
            }
        }
    }
    let total = chunks.len();
    for (index, chunk) in chunks.iter_mut().enumerate() {
        chunk.chunk.wire.index = index;
        chunk.chunk.wire.total = total;
    }
    chunks
}

fn scan_chunk(
    input: &ReviewInput,
    dir: &str,
    files: &[&ScanFile],
    limits: ChunkLimits,
    treatment: Option<Treatment>,
) -> ReviewChunk {
    let id = scan_chunk_id(&input.head_sha, dir, files, limits);
    let paths: Vec<_> = files.iter().map(|file| file.path.clone()).collect();
    let input = input.with_changes(
        files.iter().map(|file| full_hunk(file)).collect(),
        paths.clone(),
    );
    let work = ChunkWork::ordinary(&id);
    let mut chunk = RuntimeChunkMeta::new(ChunkMeta {
        id,
        index: 0,
        total: 0,
        files: paths,
        other_files: Default::default(),
    });
    chunk.gate_treatment = treatment;
    ReviewChunk {
        input,
        target_base_sha: None,
        chunk,
        work,
    }
}
