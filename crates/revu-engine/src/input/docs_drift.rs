//! Bounded projections of unchanged documentation from the pinned base tree.
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
    time::Duration,
};

use regex::Regex;
use revu_core::{
    control::js_whitespace,
    input::repo_contracts::{BaseTreeReadOutcome, PreparedChange},
    path::is_repo_relative_path,
};
use serde::Serialize;
use thiserror::Error;

use super::{
    chunk::{
        ChunkWork, LineRange, ProjectedDiffRow, ReviewChunk, RowClassification, project_owned_rows,
        sha256,
    },
    git::{GitError, check_cancelled},
    selection::{FileClassification, classify_file},
};

pub const DOCS_DRIFT_SELECTOR_VERSION: &str = "docs-drift-v1";
const PROBES: usize = 64;
const READ_BYTES: usize = 262144;
const RUN_BYTES: usize = 1048576;
const DEADLINE: Duration = Duration::from_secs(5);
const BLOCK_BYTES: usize = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum OmittedBytes {
    Known(usize),
    Unknown(UnknownBytes),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UnknownBytes {
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DocumentationOmission {
    pub documents: usize,
    pub sections: usize,
    pub source_bytes: OmittedBytes,
}
impl Default for DocumentationOmission {
    fn default() -> Self {
        Self {
            documents: 0,
            sections: 0,
            source_bytes: OmittedBytes::Known(0),
        }
    }
}
impl DocumentationOmission {
    fn charge(&mut self, size: Option<usize>) {
        self.source_bytes = match (self.source_bytes, size) {
            (OmittedBytes::Known(before), Some(size)) => {
                OmittedBytes::Known(before.saturating_add(size).min(1_000_000))
            }
            _ => OmittedBytes::Unknown(UnknownBytes::Unknown),
        };
    }
    fn omit_section(&mut self, size: usize) {
        self.sections = (self.sections + 1).min(1_000_000);
        self.charge(Some(size));
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DocumentationClaim {
    pub id: String,
    pub base_sha: String,
    pub path: String,
    pub start: usize,
    pub end: usize,
    pub text: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DocumentationProjection {
    pub selector_version: &'static str,
    pub base_sha: String,
    pub claims: Vec<DocumentationClaim>,
    pub omissions: DocumentationOmission,
    pub digest: String,
    pub block: String,
}
#[derive(Debug, Clone)]
pub struct DocsTask {
    pub file: String,
    pub owned_added: Vec<LineRange>,
    pub classification: Option<FileClassification>,
    pub trivial: bool,
}
#[derive(Debug, Clone)]
pub struct DocumentationSelectionTask {
    pub task_key: String,
    pub files: Vec<DocsTask>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkDocumentation {
    pub owned_added_by_file: BTreeMap<String, Vec<LineRange>>,
    pub projection: DocumentationProjection,
}

#[derive(Debug, Error)]
pub enum DocumentationError {
    #[error("duplicate chunk id with differing geometry: {0}")]
    DuplicateGeometry(String),
    #[error(transparent)]
    Git(#[from] GitError),
}

fn normalize_docs_path(path: &str) -> Option<&str> {
    (is_repo_relative_path(path)
        && !path.contains(['\\', '\0'])
        && !path.starts_with('\u{feff}')
        && !path.split('/').any(|part| matches!(part, "" | "." | "..")))
    .then_some(path)
}

pub fn prepared_document_paths(changes: &[PreparedChange]) -> BTreeSet<&str> {
    changes
        .iter()
        .flat_map(|change| [&change.old_path, &change.new_path])
        .filter_map(|path| normalize_docs_path(path.as_deref()?))
        .collect()
}

pub fn docs_candidates(file: &str) -> Vec<String> {
    let Some(mut file) = normalize_docs_path(file) else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    while let Some((parent, _)) = file.rsplit_once('/') {
        paths.push(format!("{parent}/README.md"));
        file = parent;
    }
    paths.extend(["README.md".into(), "docs/DESIGN.md".into()]);
    paths
}

fn eligible(task: &DocsTask) -> bool {
    task.classification == Some(FileClassification::Source)
        && !task.trivial
        && !task.owned_added.is_empty()
        && normalize_docs_path(&task.file).is_some()
}

struct Section {
    start: usize,
    end: usize,
    text: String,
    heading: String,
    preamble: bool,
}
fn sections(text: &str) -> Option<Vec<Section>> {
    static FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^ {0,3}(~{3,}|`{3,})").unwrap());
    static HEADING: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^ {0,3}#{1,6}(?: |$)(.*)$").unwrap());
    let lines: Vec<_> = text.split('\n').collect();
    let mut heads = vec![(0, "", true)];
    let mut open = None;
    for (index, line) in lines.iter().enumerate() {
        let fence = FENCE.captures(line).and_then(|captures| captures.get(1));
        if let Some((byte, len)) = open {
            if fence.is_some_and(|m| {
                m.as_str().as_bytes()[0] == byte
                    && m.len() >= len
                    && line[m.end()..].trim_matches(js_whitespace).is_empty()
            }) {
                open = None;
            }
            continue;
        }
        if let Some(fence) = fence {
            open = Some((fence.as_str().as_bytes()[0], fence.len()));
            continue;
        }
        if let Some(heading) = HEADING.captures(line).and_then(|m| m.get(1)) {
            heads.push((index, heading.as_str(), false));
        }
    }
    if open.is_some() {
        return None;
    }
    Some(
        heads
            .iter()
            .enumerate()
            .filter_map(|(i, &(start, heading, preamble))| {
                let end = heads.get(i + 1).map_or(lines.len(), |head| head.0);
                let text = lines[start..end].join("\n");
                (!text.is_empty()).then(|| Section {
                    start: start + 1,
                    end,
                    text,
                    heading: heading.to_owned(),
                    preamble,
                })
            })
            .collect(),
    )
}

fn section_matches(section: &Section, file: &str) -> bool {
    const GENERIC: &[&str] = &[
        "src", "lib", "app", "apps", "packages", "test", "tests", "index", "mod",
    ];
    let text = format!("{}\n{}", section.heading, section.text).to_lowercase();
    let basename = file.rsplit('/').next().unwrap_or(file);
    text.contains(&file.to_lowercase())
        || text.contains(&format!("`{}`", basename.to_lowercase()))
        || file
            .split('/')
            .filter(|part| part.encode_utf16().count() >= 3 && !GENERIC.contains(part))
            .any(|part| text.contains(&format!("`{}`", part.to_lowercase())))
}

fn omit_document(
    omissions: &mut DocumentationOmission,
    omitted: &mut BTreeSet<String>,
    path: &str,
    size: Option<usize>,
) {
    if omitted.insert(path.to_owned()) {
        omissions.documents = (omissions.documents + 1).min(1_000_000);
        omissions.charge(size);
    }
}
fn outcome_size(outcome: &BaseTreeReadOutcome) -> Option<usize> {
    match outcome {
        BaseTreeReadOutcome::Blob { bytes, .. } => Some(bytes.len()),
        BaseTreeReadOutcome::Oversized { size } => Some(*size),
        BaseTreeReadOutcome::Failure { size } => *size,
        BaseTreeReadOutcome::Missing => None,
    }
}

fn project_from_cache(
    base: &str,
    tasks: &[DocsTask],
    changed: &BTreeSet<&str>,
    reads: &BTreeMap<String, BaseTreeReadOutcome>,
    admitted: &BTreeSet<String>,
    cancelled: Option<&dyn Fn() -> bool>,
) -> Result<DocumentationProjection, GitError> {
    let mut unique = BTreeSet::new();
    let mut tasks: Vec<_> = tasks
        .iter()
        .filter(|task| eligible(task))
        .filter(|task| {
            unique.insert((
                task.file.as_str(),
                serde_json::to_string(&task.owned_added).unwrap(),
            ))
        })
        .collect();
    tasks.sort_by(|a, b| a.file.cmp(&b.file));
    let mut omissions = DocumentationOmission::default();
    let mut omitted = BTreeSet::new();
    let mut texts = BTreeMap::new();
    let mut documents = Vec::new();
    let mut candidates: Vec<_> = tasks
        .into_iter()
        .enumerate()
        .flat_map(|(index, task)| {
            docs_candidates(&task.file)
                .into_iter()
                .enumerate()
                .map(move |(rank, path)| (index, task.file.as_str(), rank, path))
        })
        .collect();
    candidates.sort_by(|a, b| {
        a.1.cmp(b.1)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });
    let mut nearest = BTreeSet::new();
    for (index, file, _, path) in candidates {
        check_cancelled(cancelled)?;
        let ancestor = path.ends_with("/README.md");
        if ancestor && nearest.contains(&index) {
            continue;
        }
        if !admitted.contains(&path) {
            omit_document(&mut omissions, &mut omitted, &path, None);
            continue;
        }
        let Some(outcome) = reads
            .get(&path)
            .filter(|outcome| !matches!(outcome, BaseTreeReadOutcome::Missing))
        else {
            continue;
        };
        if ancestor {
            nearest.insert(index);
        }
        if changed.contains(path.as_str()) {
            omit_document(&mut omissions, &mut omitted, &path, outcome_size(outcome));
            continue;
        }
        let bytes = match outcome {
            BaseTreeReadOutcome::Blob { bytes, .. } if bytes.len() <= READ_BYTES => bytes,
            BaseTreeReadOutcome::Blob { .. } => {
                omit_document(&mut omissions, &mut omitted, &path, None);
                continue;
            }
            _ => {
                omit_document(&mut omissions, &mut omitted, &path, outcome_size(outcome));
                continue;
            }
        };
        let text = texts.entry(path.clone()).or_insert_with(|| {
            std::str::from_utf8(bytes).ok().map(|s| {
                s.strip_prefix('\u{feff}')
                    .unwrap_or(s)
                    .replace("\r\n", "\n")
            })
        });
        if text.as_ref().is_none_or(String::is_empty) {
            omit_document(&mut omissions, &mut omitted, &path, Some(bytes.len()));
            continue;
        }
        documents.push((path, file));
    }
    let mut docs = BTreeSet::new();
    let mut parsed = BTreeMap::new();
    let mut ranges = BTreeSet::new();
    let mut claims: Vec<DocumentationClaim> = Vec::new();
    for (path, file) in &documents {
        check_cancelled(cancelled)?;
        let text = texts[path].as_deref().unwrap();
        let items = parsed
            .entry(path.as_str())
            .or_insert_with(|| sections(text));
        let Some(items) = items else {
            omit_document(&mut omissions, &mut omitted, path, Some(text.len()));
            continue;
        };
        let first_heading = items
            .iter()
            .find(|section| !section.preamble)
            .map(|section| section.start);
        for item in items.iter().filter(|section| {
            section_matches(section, file)
                || path == "README.md" && (section.preamble || Some(section.start) == first_heading)
        }) {
            if !ranges.insert((path, item.start, item.end)) {
                continue;
            }
            if !docs.contains(path) && docs.len() >= 3 {
                omit_document(&mut omissions, &mut omitted, path, Some(text.len()));
                continue;
            }
            let same: Vec<_> = claims.iter().filter(|claim| claim.path == *path).collect();
            if same.len() >= 2
                || item.text.len() > 2048
                || same.iter().map(|claim| claim.text.len()).sum::<usize>() + item.text.len() > 4096
            {
                omissions.omit_section(item.text.len());
                continue;
            }
            let digest = hash(&(
                DOCS_DRIFT_SELECTOR_VERSION,
                path,
                item.start,
                item.end,
                &item.text,
            ));
            claims.push(DocumentationClaim {
                id: format!("docs:{digest}"),
                base_sha: base.to_owned(),
                path: path.clone(),
                start: item.start,
                end: item.end,
                text: item.text.clone(),
            });
            docs.insert(path);
        }
    }
    let mut kept = Vec::new();
    for claim in claims {
        kept.push(claim);
        if render_documentation_claims(base, &kept, &omissions).len() > BLOCK_BYTES {
            omissions.omit_section(kept.pop().unwrap().text.len());
        }
    }
    let mut block = render_documentation_claims(base, &kept, &omissions);
    while block.len() > BLOCK_BYTES {
        let Some(claim) = kept.pop() else {
            break;
        };
        omissions.omit_section(claim.text.len());
        block = render_documentation_claims(base, &kept, &omissions);
    }
    check_cancelled(cancelled)?;
    Ok(DocumentationProjection {
        selector_version: DOCS_DRIFT_SELECTOR_VERSION,
        base_sha: base.to_owned(),
        digest: hash(&(DOCS_DRIFT_SELECTOR_VERSION, base, &kept, &omissions)),
        claims: kept,
        omissions,
        block,
    })
}

pub fn render_documentation_claims(
    base: &str,
    claims: &[DocumentationClaim],
    omissions: &DocumentationOmission,
) -> String {
    let mut block = format!(
        "## Repository documentation claims (non-authoritative evidence)\nselector: {DOCS_DRIFT_SELECTOR_VERSION}\nbase: {base}"
    );
    for claim in claims {
        block.push_str(&format!(
            "\n\n[{}] {}:{}-{}\n{}",
            claim.id, claim.path, claim.start, claim.end, claim.text
        ));
    }
    block.push_str(&format!(
        "\n\nomitted: {}",
        serde_json::to_string(omissions).unwrap()
    ));
    block
}
fn hash(value: &impl Serialize) -> String {
    sha256(serde_json::to_vec(value).unwrap())
}

/// A reader must be tied to the selected base and must not fall back to checkout content.
pub fn select_documentation_projections(
    base: &str,
    tasks: &[DocumentationSelectionTask],
    changes: &[PreparedChange],
    mut read: impl FnMut(&str, usize, Duration) -> Result<BaseTreeReadOutcome, GitError>,
    cancelled: Option<&dyn Fn() -> bool>,
) -> Result<BTreeMap<String, DocumentationProjection>, GitError> {
    check_cancelled(cancelled)?;
    let mut requests: Vec<_> = tasks
        .iter()
        .flat_map(|task| {
            task.files
                .iter()
                .filter(|file| eligible(file))
                .flat_map(|file| {
                    docs_candidates(&file.file)
                        .into_iter()
                        .enumerate()
                        .map(|(rank, path)| {
                            (file.file.as_str(), rank, path, task.task_key.as_str())
                        })
                })
        })
        .collect();
    requests.sort();
    let mut probes: BTreeMap<&str, BTreeSet<String>> = BTreeMap::new();
    let mut nearest = BTreeSet::new();
    let mut reads = BTreeMap::new();
    let mut used = 0;
    for (file, _, path, key) in requests {
        check_cancelled(cancelled)?;
        let paths = probes.entry(key).or_default();
        let ancestor = path.ends_with("/README.md");
        if ancestor && nearest.contains(&(key, file))
            || paths.len() >= PROBES && !paths.contains(&path)
        {
            continue;
        }
        paths.insert(path.clone());
        let outcome = match reads.entry(path) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let outcome = if used >= RUN_BYTES {
                    BaseTreeReadOutcome::Failure { size: None }
                } else {
                    match read(entry.key(), READ_BYTES.min(RUN_BYTES - used), DEADLINE) {
                        Ok(outcome) => outcome,
                        Err(error) if error.is_cancelled() => return Err(error),
                        Err(_) => BaseTreeReadOutcome::Failure { size: None },
                    }
                };
                check_cancelled(cancelled)?;
                let charge = if matches!(outcome, BaseTreeReadOutcome::Missing) {
                    0
                } else {
                    outcome_size(&outcome).unwrap_or(READ_BYTES)
                };
                used = used.saturating_add(charge).min(RUN_BYTES);
                entry.insert(outcome)
            }
        };
        if ancestor && !matches!(outcome, BaseTreeReadOutcome::Missing) {
            nearest.insert((key, file));
        }
    }
    let mut sorted: Vec<_> = tasks.iter().collect();
    let first = |task: &DocumentationSelectionTask| {
        task.files
            .iter()
            .filter(|file| eligible(file))
            .map(|file| file.file.clone())
            .min()
            .unwrap_or_default()
    };
    sorted.sort_by_cached_key(|task| (first(task), &task.task_key));
    let empty = BTreeSet::new();
    let changed = prepared_document_paths(changes);
    let mut result = BTreeMap::new();
    for task in sorted {
        let key = &task.task_key;
        let projection = project_from_cache(
            base,
            &task.files,
            &changed,
            &reads,
            probes.get(key.as_str()).unwrap_or(&empty),
            cancelled,
        )?;
        result.insert(key.clone(), projection);
    }
    check_cancelled(cancelled)?;
    Ok(result)
}

pub fn documentation_scope(chunk: &ReviewChunk) -> BTreeMap<String, Vec<LineRange>> {
    let mut ownership = BTreeMap::new();
    let mut all_rows = Vec::new();
    match &chunk.work {
        ChunkWork::FileLevel { .. } => return ownership,
        ChunkWork::Body {
            file,
            file_end,
            ranges,
            owned_added,
            ..
        } => {
            if *file_end == 0
                || *file_end >= 1 << 53
                || classify_file(file) != FileClassification::Source
                || !owned_added.iter().all(|range| {
                    range.start > 0
                        && range.end >= range.start
                        && range.end <= *file_end
                        && ranges.iter().any(|owner| {
                            owner.start > 0
                                && owner.end < 1 << 53
                                && owner.contains(range.start)
                                && owner.contains(range.end)
                        })
                })
            {
                return ownership;
            }
            let hunks: Vec<_> = chunk
                .input
                .hunks
                .iter()
                .filter(|h| h.file == *file)
                .cloned()
                .collect();
            let rows = project_owned_rows(&hunks, ranges, owned_added, Some(*file_end));
            let added = row_ranges(&rows);
            if !added.is_empty() && !whitespace_only(&rows) {
                ownership.insert(file.clone(), added);
            }
            return ownership;
        }
        ChunkWork::Ordinary { .. } => {}
    }
    let files: BTreeSet<_> = chunk
        .chunk
        .wire
        .files
        .iter()
        .filter(|file| classify_file(file) == FileClassification::Source)
        .collect();
    let mut by_file: BTreeMap<&String, Vec<_>> = BTreeMap::new();
    for hunk in &chunk.input.hunks {
        if files.contains(&hunk.file) {
            by_file.entry(&hunk.file).or_default().push(hunk.clone());
        }
    }
    for (file, hunks) in &by_file {
        let added = compact_ranges(
            hunks
                .iter()
                .flat_map(|hunk| hunk.added_lines.iter().copied()),
        );
        if added.is_empty() {
            continue;
        }
        let rows = project_owned_rows(hunks, &added, &added, None);
        let ranges = row_ranges(&rows);
        if !ranges.is_empty() {
            ownership.insert((*file).clone(), ranges);
        }
        all_rows.extend(rows);
    }
    if whitespace_only(&all_rows) {
        ownership.clear();
    }
    ownership
}
fn compact_ranges(lines: impl Iterator<Item = u64>) -> Vec<LineRange> {
    let lines: BTreeSet<_> = lines.filter(|&line| line > 0 && line < 1 << 53).collect();
    let mut compact: Vec<LineRange> = Vec::new();
    for line in lines {
        if let Some(last) = compact.last_mut().filter(|last| last.end + 1 == line) {
            last.end = line;
        } else {
            compact.push(LineRange {
                start: line,
                end: line,
            });
        }
    }
    compact
}
fn row_ranges(rows: &[ProjectedDiffRow<'_>]) -> Vec<LineRange> {
    compact_ranges(
        rows.iter()
            .filter(|row| row.classification == RowClassification::ReportableAdded)
            .map(|row| row.new_line),
    )
}
fn whitespace_only(rows: &[ProjectedDiffRow<'_>]) -> bool {
    let chars = |kind| {
        rows.iter()
            .filter(move |row| row.classification == kind)
            .flat_map(|row| row.text.chars())
            .filter(|&ch| !js_whitespace(ch))
    };
    chars(RowClassification::ReportableAdded).eq(chars(RowClassification::ReportableDeletion))
}

pub fn prepare_chunk_documentation(
    base: &str,
    chunks: &[ReviewChunk],
    changes: &[PreparedChange],
    read: impl FnMut(&str, usize, Duration) -> Result<BaseTreeReadOutcome, GitError>,
    cancelled: Option<&dyn Fn() -> bool>,
) -> Result<BTreeMap<String, ChunkDocumentation>, DocumentationError> {
    let mut unique: BTreeMap<&str, &ReviewChunk> = BTreeMap::new();
    let mut scopes = BTreeMap::new();
    for chunk in chunks {
        let id = &chunk.chunk.wire.id;
        if let Some(previous) = unique.insert(id, chunk) {
            if chunk.chunk.wire.files != previous.chunk.wire.files
                || chunk.input.hunks != previous.input.hunks
                || chunk.work != previous.work
            {
                return Err(DocumentationError::DuplicateGeometry(id.clone()));
            }
        } else {
            scopes.insert(id.clone(), documentation_scope(chunk));
        }
    }
    let tasks: Vec<_> = scopes
        .iter()
        .map(|(id, scope)| DocumentationSelectionTask {
            task_key: id.clone(),
            files: scope
                .iter()
                .map(|(file, ranges)| DocsTask {
                    file: file.clone(),
                    owned_added: ranges.clone(),
                    classification: Some(FileClassification::Source),
                    trivial: false,
                })
                .collect(),
        })
        .collect();
    let projections = select_documentation_projections(base, &tasks, changes, read, cancelled)?;
    Ok(projections
        .into_iter()
        .map(|(id, projection)| {
            let scope = scopes
                .remove(&id)
                .expect("projection has corresponding scope");
            (
                id,
                ChunkDocumentation {
                    owned_added_by_file: scope,
                    projection,
                },
            )
        })
        .collect())
}
