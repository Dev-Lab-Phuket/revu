//! Chunk planning over selected diff hunks and pinned source.
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::{Arc, LazyLock},
};

use regex::Regex;
use revu_core::{
    input::{
        DiffHunk, ReviewInput,
        declarations::{Declaration, DeclarationKind, DeclarationParse, parse_declarations},
    },
    types::MatchedRule,
};
use serde::{Deserialize, Deserializer, Serialize, Serializer, ser::SerializeSeq};
use sha2::{Digest, Sha256};

use super::{
    reviewed_source::{ReviewedSource, ReviewedSources, validates_reviewed_source},
    selection::{FileClassification, classify_file},
};

#[derive(Clone, Copy, Debug)]
pub struct ChunkLimits {
    pub max_files: usize,
    pub max_diff_lines: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Treatment {
    Full,
    Light,
    Skip,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LineRange {
    pub start: u64,
    pub end: u64,
}

impl LineRange {
    pub fn contains(&self, line: u64) -> bool {
        self.start <= line && line <= self.end
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceSlice {
    pub file: String,
    pub start: u64,
    pub end: u64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeclarationRef {
    #[serde(flatten)]
    pub declaration: Declaration,
    pub file: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportRef {
    pub id: String,
    pub name: String,
    pub kind: DeclarationKind,
    pub line: u64,
    pub signature: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declaration_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CallerStatus {
    Ok,
    Partial,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CallerSite {
    pub export_name: String,
    pub file: String,
    pub line: u64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CallerContext {
    pub status: CallerStatus,
    pub callers: Vec<CallerSite>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FallbackReason {
    SnapshotUnavailable,
    SnapshotMismatch,
    Oversized,
    Unsafe,
    Unsupported,
    NoDeclarations,
    OversizedDeclaration,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChunkFallback {
    pub file: String,
    pub reason: FallbackReason,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum ChunkWork {
    Ordinary {
        semantic_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fallback: Option<ChunkFallback>,
    },
    Body {
        semantic_id: String,
        file: String,
        declarations: Vec<DeclarationRef>,
        ranges: Vec<LineRange>,
        file_end: u64,
        owned_added: Vec<LineRange>,
        header: SourceSlice,
    },
    FileLevel {
        semantic_id: String,
        file: String,
        file_end: u64,
        exports: Vec<ExportRef>,
        callers: CallerContext,
    },
}

impl ChunkWork {
    pub fn semantic_id(&self) -> &str {
        match self {
            Self::Ordinary { semantic_id, .. }
            | Self::Body { semantic_id, .. }
            | Self::FileLevel { semantic_id, .. } => semantic_id,
        }
    }
    pub fn ordinary(id: &str) -> Self {
        Self::Ordinary {
            semantic_id: id.to_owned(),
            fallback: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OtherFile {
    pub path: String,
    pub hunks: usize,
}

/// A view of one treatment group's sorted file counts, excluding the chunk's files.
#[derive(Clone, Debug, Default)]
pub struct OtherFiles {
    all: Arc<[OtherFile]>,
    excluded: Arc<BTreeSet<String>>,
}

impl OtherFiles {
    pub fn iter(&self) -> impl Iterator<Item = &OtherFile> {
        self.all
            .iter()
            .filter(|file| !self.excluded.contains(&file.path))
    }
}

impl PartialEq for OtherFiles {
    fn eq(&self, other: &Self) -> bool {
        (Arc::ptr_eq(&self.all, &other.all) && self.excluded == other.excluded)
            || self.iter().eq(other.iter())
    }
}

impl Eq for OtherFiles {}

impl Serialize for OtherFiles {
    fn serialize<S: Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        let mut seq = out.serialize_seq(None)?;
        for file in self.iter() {
            seq.serialize_element(file)?;
        }
        seq.end()
    }
}

impl<'de> Deserialize<'de> for OtherFiles {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        Ok(Self {
            all: Vec::<OtherFile>::deserialize(input)?.into(),
            ..Self::default()
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChunkMeta {
    pub id: String,
    pub index: usize,
    pub total: usize,
    pub files: Vec<String>,
    pub other_files: OtherFiles,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ReviewChunk {
    #[serde(flatten)]
    pub input: ReviewInput,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_base_sha: Option<String>,
    pub chunk: RuntimeChunkMeta,
    pub work: ChunkWork,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RuntimeChunkMeta {
    #[serde(flatten)]
    pub wire: ChunkMeta,
    pub classification: &'static str,
    pub classification_mix: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gate_treatment: Option<Treatment>,
}

impl RuntimeChunkMeta {
    pub fn new(wire: ChunkMeta) -> Self {
        let classification_mix = [
            (FileClassification::Source, "source"),
            (FileClassification::Test, "test"),
            (FileClassification::Docs, "docs"),
            (FileClassification::Config, "config"),
        ]
        .into_iter()
        .filter_map(|(kind, label)| {
            wire.files
                .iter()
                .any(|file| classify_file(file) == kind)
                .then_some(label)
        })
        .collect::<Vec<_>>();
        let classification = match classification_mix.as_slice() {
            [only] => only,
            _ => "mixed",
        };
        Self {
            wire,
            classification,
            classification_mix,
            gate_treatment: None,
        }
    }
}

pub type RulesByFile = BTreeMap<String, Vec<MatchedRule>>;

/// Hunk treatments are indexed by position in the selected input, not by hunk value.
#[derive(Default)]
pub struct ChunkOptions<'a> {
    pub sources: Option<&'a ReviewedSources>,
    pub file_treatments: Option<&'a BTreeMap<String, Treatment>>,
    pub hunk_treatments: Option<&'a BTreeMap<usize, Treatment>>,
    pub target_base_sha: Option<&'a str>,
}

pub fn chunk_rules<'a>(
    rules: &'a RulesByFile,
    chunk: &ReviewChunk,
) -> Vec<(&'a str, &'a [MatchedRule])> {
    let mut selected: Vec<_> = rules
        .iter()
        .filter(|(file, _)| chunk.chunk.wire.files.contains(file))
        .map(|(file, rules)| (file.as_str(), rules.as_slice()))
        .collect();
    selected.sort_by(|a, b| locale_cmp(a.0, b.0));
    selected
}

pub fn chunk_review_input(
    input: &ReviewInput,
    rules: &RulesByFile,
    limits: ChunkLimits,
    options: ChunkOptions<'_>,
) -> Vec<ReviewChunk> {
    let mut chunks = if options.file_treatments.is_some() || options.hunk_treatments.is_some() {
        let mut result = Vec::new();
        for treatment in [Treatment::Full, Treatment::Light, Treatment::Skip] {
            let hunks: Vec<_> = input
                .hunks
                .iter()
                .enumerate()
                .filter_map(|(index, hunk)| {
                    let file = options
                        .file_treatments
                        .and_then(|map| map.get(&hunk.file))
                        .copied();
                    let hunk_treatment = options
                        .hunk_treatments
                        .and_then(|map| map.get(&index))
                        .copied();
                    let actual = if file == Some(Treatment::Full) {
                        Treatment::Full
                    } else {
                        hunk_treatment.or(file).unwrap_or(Treatment::Full)
                    };
                    (treatment == actual).then_some(hunk)
                })
                .collect();
            let files = hunks
                .iter()
                .map(|hunk| hunk.file.as_str())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            result.extend(
                plan(input, files, &hunks, rules, limits, options.sources)
                    .into_iter()
                    .map(|mut chunk| {
                        chunk.chunk.gate_treatment = Some(treatment);
                        chunk
                    }),
            );
        }
        let files: Vec<_> = input
            .changed_files
            .iter()
            .filter(|file| !input.hunks.iter().any(|hunk| &hunk.file == *file))
            .map(String::as_str)
            .collect();
        if let Some(first) = files.first() {
            let explicit = |path: &str| {
                options
                    .file_treatments
                    .and_then(|map| map.get(path))
                    .copied()
            };
            let treatment = explicit(first)
                .filter(|value| files.iter().all(|file| explicit(file) == Some(*value)))
                .unwrap_or(Treatment::Full);
            result.extend(
                plan(input, files, &[], rules, limits, options.sources)
                    .into_iter()
                    .map(|mut chunk| {
                        chunk.chunk.gate_treatment = Some(treatment);
                        chunk
                    }),
            );
        }
        result
    } else {
        plan(
            input,
            input
                .changed_files
                .iter()
                .filter(|file| {
                    input.hunks.is_empty() || input.hunks.iter().any(|hunk| &hunk.file == *file)
                })
                .map(String::as_str)
                .collect(),
            &input.hunks.iter().collect::<Vec<_>>(),
            rules,
            limits,
            options.sources,
        )
    };
    let total = chunks.len();
    for (index, chunk) in chunks.iter_mut().enumerate() {
        chunk.chunk.wire.index = index;
        chunk.chunk.wire.total = total;
        chunk.target_base_sha = options.target_base_sha.map(str::to_owned);
    }
    chunks
}

fn plan(
    input: &ReviewInput,
    mut files: Vec<&str>,
    hunks: &[&DiffHunk],
    rules: &RulesByFile,
    limits: ChunkLimits,
    sources: Option<&ReviewedSources>,
) -> Vec<ReviewChunk> {
    files.sort_by(|a, b| js_cmp(a, b));
    let mut counts = BTreeMap::new();
    for hunk in hunks {
        *counts.entry(hunk.file.as_str()).or_default() += 1;
    }
    let mut counts: Vec<_> = counts
        .into_iter()
        .map(|(path, hunks)| OtherFile {
            path: path.into(),
            hunks,
        })
        .collect();
    counts.sort_by(|a, b| locale_cmp(&a.path, &b.path));
    let counts: Arc<[_]> = counts.into();
    let mut result = Vec::new();
    files.retain(|file| {
        let file_hunks = matching_hunks(hunks, |path| path == *file);
        if file_hunks
            .iter()
            .flat_map(|h| &h.added_lines)
            .collect::<BTreeSet<_>>()
            .len()
            <= 400
        {
            return true;
        }
        let source = sources.and_then(|sources| sources.get(*file));
        match declaration_chunks(input, file, &file_hunks, &counts, source) {
            Ok(chunks) => result.extend(chunks),
            Err(reason) => result.push(ordinary(
                input,
                &file_hunks,
                &[*file],
                &counts,
                Some(ChunkFallback {
                    file: (*file).to_owned(),
                    reason,
                }),
            )),
        }
        false
    });
    let (code, other): (Vec<_>, Vec<_>) = files.into_iter().partition(|file| {
        matches!(
            classify_file(file),
            FileClassification::Source | FileClassification::Test
        )
    });
    for files in [code, other] {
        if files.is_empty() {
            continue;
        }
        let picked = matching_hunks(hunks, |path| files.contains(&path));
        result.extend(ordinary_chunks(
            input, &files, &picked, rules, limits, &counts,
        ));
    }
    result
}

fn matching_hunks<'a>(hunks: &[&'a DiffHunk], matches: impl Fn(&str) -> bool) -> Vec<&'a DiffHunk> {
    hunks
        .iter()
        .copied()
        .filter(|hunk| matches(&hunk.file))
        .collect()
}

fn ordinary_chunks(
    input: &ReviewInput,
    files: &[&str],
    hunks: &[&DiffHunk],
    rules: &RulesByFile,
    limits: ChunkLimits,
    counts: &Arc<[OtherFile]>,
) -> Vec<ReviewChunk> {
    let lines = |hunk: &&DiffHunk| hunk.text.split('\n').count();
    let max_lines = |only_tests| {
        if only_tests {
            limits.max_diff_lines.saturating_mul(2)
        } else {
            limits.max_diff_lines
        }
    };
    let is_test = |file: &str| classify_file(file) == FileClassification::Test;
    if files.len() <= limits.max_files
        && hunks.iter().map(lines).sum::<usize>()
            <= max_lines(files.iter().all(|file| is_test(file)))
    {
        return vec![ordinary(input, hunks, files, counts, None)];
    }
    let mut items: Vec<_> = files
        .iter()
        .map(|&file| {
            let key = group_key(&input.cwd, file, rules.get(file).map_or(&[], Vec::as_slice));
            let size = hunks
                .iter()
                .filter(|hunk| hunk.file == file)
                .map(lines)
                .sum::<usize>();
            (key, file, size)
        })
        .collect();
    items.sort_by(|a, b| locale_cmp(&a.0, &b.0).then_with(|| locale_cmp(a.1, b.1)));
    let mut groups = Vec::new();
    let mut group = Vec::new();
    let mut group_lines: usize = 0;
    let mut only_tests = true;
    for (_, file, size) in items {
        let test = is_test(file);
        let oversized = size > max_lines(test);
        if !group.is_empty()
            && (oversized
                || group.len() >= limits.max_files
                || group_lines.saturating_add(size) > max_lines(only_tests && test))
        {
            groups.push(std::mem::take(&mut group));
            group_lines = 0;
            only_tests = true;
        }
        if oversized {
            groups.push(vec![file]);
        } else {
            group.push(file);
            group_lines += size;
            only_tests &= test;
        }
    }
    if !group.is_empty() {
        groups.push(group);
    }
    groups
        .into_iter()
        .map(|mut files| {
            files.sort_by(|a, b| js_cmp(a, b));
            ordinary(
                input,
                &matching_hunks(hunks, |file| files.contains(&file)),
                &files,
                counts,
                None,
            )
        })
        .collect()
}

fn group_key(cwd: &str, file: &str, rules: &[MatchedRule]) -> String {
    let mut directories: Vec<_> = rules
        .iter()
        .filter_map(|rule| {
            let dir = Path::new(&rule.source).parent()?;
            let relative = if dir.is_absolute() {
                dir.strip_prefix(cwd).ok()?
            } else {
                dir
            };
            let dir = relative.to_str()?.replace('\\', "/");
            (!dir.is_empty()
                && (file == dir
                    || file
                        .strip_prefix(&dir)
                        .is_some_and(|rest| rest.starts_with('/'))))
            .then_some(dir)
        })
        .collect();
    directories.sort_by(|a, b| {
        b.split('/')
            .count()
            .cmp(&a.split('/').count())
            .then_with(|| b.encode_utf16().count().cmp(&a.encode_utf16().count()))
            .then_with(|| locale_cmp(a, b))
    });
    let prefix = directories.first().map_or("", String::as_str);
    let rest = file
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('/'))
        .unwrap_or(file);
    format!(
        "{prefix}\0{}\0{file}",
        rest.split('/').next().unwrap_or_default()
    )
}

fn ordinary(
    input: &ReviewInput,
    hunks: &[&DiffHunk],
    files: &[&str],
    counts: &Arc<[OtherFile]>,
    fallback: Option<ChunkFallback>,
) -> ReviewChunk {
    static HEADER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^@@ -[0-9]+(?:,[0-9]+)? \+[0-9]+(?:,[0-9]+)? @@").unwrap());
    let files_json = files
        .iter()
        .map(|file| serde_json::to_string(&["file", file]).unwrap());
    let mut hunk_json: Vec<_> = hunks
        .iter()
        .map(|hunk| {
            let text = hunk.text.replace("\r\n", "\n");
            serde_json::to_string(&["hunk", &hunk.file, &HEADER.replace(&text, "@@ -# +# @@")])
                .unwrap()
        })
        .collect();
    hunk_json.sort_by(|a, b| js_cmp(a, b));
    let id = framed("ordinary/v1", files_json.chain(hunk_json));
    with_meta(
        input,
        hunks,
        files,
        counts,
        ChunkWork::Ordinary {
            semantic_id: id,
            fallback,
        },
    )
}

fn with_meta(
    input: &ReviewInput,
    hunks: &[&DiffHunk],
    files: &[&str],
    counts: &Arc<[OtherFile]>,
    work: ChunkWork,
) -> ReviewChunk {
    let files: Vec<_> = files.iter().map(|file| (*file).to_owned()).collect();
    let other_files = OtherFiles {
        all: Arc::clone(counts),
        excluded: Arc::new(files.iter().cloned().collect()),
    };
    let input = input.with_changes(
        hunks.iter().map(|hunk| (*hunk).clone()).collect(),
        files.clone(),
    );
    let chunk = RuntimeChunkMeta::new(ChunkMeta {
        id: work.semantic_id().to_owned(),
        index: 0,
        total: 1,
        files,
        other_files,
    });
    ReviewChunk {
        input,
        target_base_sha: None,
        chunk,
        work,
    }
}

pub(crate) fn js_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

// ASCII weights captured from the reference's default locale collation. Non-ASCII
// uses invariant lowercase ordering until full Unicode collation is wired.
pub(crate) fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    const ASCII: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";
    let primary = |ch: char| {
        ASCII
            .find(ch)
            .map_or(128 + u32::from(ch), |index| index as u32)
    };
    let visible = |ch: &char| !ch.is_ascii_control();
    a.chars()
        .filter(visible)
        .flat_map(char::to_lowercase)
        .map(primary)
        .cmp(
            b.chars()
                .filter(visible)
                .flat_map(char::to_lowercase)
                .map(primary),
        )
        .then_with(|| {
            a.chars()
                .filter(visible)
                .map(char::is_uppercase)
                .cmp(b.chars().filter(visible).map(char::is_uppercase))
        })
}

pub(crate) fn sha256(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

pub(crate) fn framed<S: AsRef<str>>(version: &str, values: impl IntoIterator<Item = S>) -> String {
    let values: Vec<_> = values.into_iter().collect();
    let fields: Vec<_> = std::iter::once(version)
        .chain(values.iter().map(AsRef::as_ref))
        .collect();
    sha256(serde_json::to_vec(&fields).unwrap())
}

const DECLARATION_GROUP_LINES: u64 = 300;

fn declaration_chunks(
    input: &ReviewInput,
    file: &str,
    hunks: &[&DiffHunk],
    counts: &Arc<[OtherFile]>,
    source: Option<&ReviewedSource>,
) -> Result<Vec<ReviewChunk>, FallbackReason> {
    use FallbackReason as F;
    let text = match source {
        Some(ReviewedSource::Ok { text }) => text,
        None | Some(ReviewedSource::SnapshotUnavailable) => return Err(F::SnapshotUnavailable),
        Some(ReviewedSource::SnapshotMismatch) => return Err(F::SnapshotMismatch),
        Some(ReviewedSource::Oversized) => return Err(F::Oversized),
        Some(ReviewedSource::Unsafe) => return Err(F::Unsafe),
    };
    let source_hunks: Vec<_> = hunks.iter().map(|hunk| (*hunk).clone()).collect();
    if !validates_reviewed_source(text, &source_hunks) {
        return Err(F::SnapshotMismatch);
    }
    let declarations = match parse_declarations(file, text) {
        DeclarationParse::Ok { declarations } => declarations,
        DeclarationParse::Unsupported => return Err(F::Unsupported),
        DeclarationParse::NoDeclarations => return Err(F::NoDeclarations),
    };
    let lines: Vec<_> = text
        .split_terminator('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let file_end = lines.len() as u64;
    if declarations.is_empty() || declarations.windows(2).any(|w| w[0].start >= w[1].start) {
        return Err(F::SnapshotMismatch);
    }
    if declarations
        .iter()
        .any(|item| item.end - item.start + 1 > DECLARATION_GROUP_LINES as usize)
    {
        return Err(F::OversizedDeclaration);
    }
    let mut groups: Vec<(LineRange, Vec<&Declaration>)> = Vec::new();
    for (i, item) in declarations.iter().enumerate() {
        let start = if i == 0 { 1 } else { item.start as u64 };
        let end = declarations
            .get(i + 1)
            .map_or(file_end, |next| next.start as u64 - 1);
        if let Some((range, items)) = groups
            .last_mut()
            .filter(|(range, _)| end - range.start < DECLARATION_GROUP_LINES)
        {
            range.end = end;
            items.push(item);
        } else {
            groups.push((LineRange { start, end }, vec![item]));
        }
    }
    let ranges: Vec<_> = groups.iter().map(|(range, _)| range.clone()).collect();
    let ownership = own_rows(hunks, &ranges).ok_or(F::SnapshotMismatch)?;
    let mut chunks = Vec::new();
    for ((range, items), owned) in groups.into_iter().zip(ownership) {
        if owned.hunks.is_empty() {
            continue;
        }
        let id = framed(
            "body/v1",
            std::iter::once(file).chain(items.iter().map(|item| item.id.as_str())),
        );
        let declarations = items
            .into_iter()
            .map(|item| DeclarationRef {
                declaration: item.clone(),
                file: file.to_owned(),
                text: lines[item.start - 1..item.end].join("\n"),
            })
            .collect();
        let end = lines.len().min(40);
        chunks.push(with_meta(
            input,
            &owned.hunks,
            &[file],
            counts,
            ChunkWork::Body {
                semantic_id: id,
                file: file.to_owned(),
                declarations,
                ranges: vec![range],
                file_end,
                owned_added: owned.added,
                header: SourceSlice {
                    file: file.to_owned(),
                    start: 1,
                    end: end as u64,
                    text: lines[..end].join("\n"),
                },
            },
        ));
    }
    if !chunks.is_empty() {
        let exports = declarations
            .into_iter()
            .filter(|item| item.exported)
            .map(|item| ExportRef {
                declaration_id: Some(item.id.clone()),
                id: item.id,
                name: item.name,
                kind: item.kind,
                line: item.start as u64,
                signature: item.signature,
            })
            .collect();
        chunks.push(with_meta(
            input,
            hunks,
            &[file],
            counts,
            ChunkWork::FileLevel {
                semantic_id: framed("file/v1", [file]),
                file: file.to_owned(),
                file_end,
                exports,
                callers: CallerContext {
                    status: CallerStatus::Unavailable,
                    callers: Vec::new(),
                },
            },
        ));
    }
    Ok(chunks)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DiffRowKind {
    Added,
    Deletion,
    Context,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiffRow<'a> {
    pub kind: DiffRowKind,
    pub old_line: u64,
    pub new_line: u64,
    pub text: &'a str,
}

pub(crate) fn hunk_rows(hunk: &DiffHunk) -> Option<Vec<DiffRow<'_>>> {
    use crate::diff::parse::hunk_geometry;
    let mut lines = hunk
        .text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line));
    let geometry = hunk_geometry(lines.next()?, false).ok()??;
    if hunk.new_start != geometry.new_start || hunk.new_lines != geometry.new_count {
        return None;
    }
    let (mut old, mut new) = (geometry.old_start, hunk.new_start);
    let mut rows = Vec::new();
    for line in lines {
        if line == "\\ No newline at end of file" {
            continue;
        }
        let (kind, anchor) = match line.as_bytes().first() {
            Some(b'+') => (DiffRowKind::Added, new),
            Some(b' ') => (DiffRowKind::Context, new),
            Some(b'-') => (
                DiffRowKind::Deletion,
                if geometry.new_count == 0 {
                    new + 1
                } else {
                    new
                },
            ),
            _ => return None,
        };
        rows.push(DiffRow {
            kind,
            old_line: old,
            new_line: anchor,
            text: &line[1..],
        });
        if kind != DiffRowKind::Deletion {
            new += 1;
        }
        if kind != DiffRowKind::Added {
            old += 1;
        }
    }
    (old - geometry.old_start == geometry.old_count && new - hunk.new_start == geometry.new_count)
        .then_some(rows)
}

#[derive(Default)]
struct Ownership<'a> {
    hunks: Vec<&'a DiffHunk>,
    added: Vec<LineRange>,
}

fn own_rows<'a>(hunks: &[&'a DiffHunk], groups: &[LineRange]) -> Option<Vec<Ownership<'a>>> {
    let mut owners: Vec<_> = groups.iter().map(|_| Ownership::default()).collect();
    let mut seen = BTreeSet::new();
    let expected: BTreeSet<_> = hunks
        .iter()
        .flat_map(|hunk| hunk.added_lines.iter().copied())
        .collect();
    let owner = |line| groups.iter().position(|range| range.contains(line));
    for &hunk in hunks {
        let mut touched = BTreeSet::new();
        let mut deleting = false;
        for row in hunk_rows(hunk)? {
            if row.kind == DiffRowKind::Deletion {
                if !deleting {
                    let index = owner(row.new_line).or_else(|| {
                        (row.new_line == groups.last()?.end + 1).then_some(groups.len() - 1)
                    })?;
                    touched.insert(index);
                }
                deleting = true;
            } else {
                deleting = false;
                if row.kind == DiffRowKind::Added && hunk.added_lines.contains(&row.new_line) {
                    let index = owner(row.new_line)?;
                    if !seen.insert(row.new_line) {
                        return None;
                    }
                    owners[index].added.push(LineRange {
                        start: row.new_line,
                        end: row.new_line,
                    });
                    touched.insert(index);
                }
            }
        }
        for index in touched {
            owners[index].hunks.push(hunk);
        }
    }
    if seen != expected {
        return None;
    }
    for owner in &mut owners {
        owner.added.sort_by_key(|range| range.start);
        let mut ranges: Vec<LineRange> = Vec::new();
        for range in std::mem::take(&mut owner.added) {
            if let Some(last) = ranges.last_mut().filter(|last| last.end + 1 == range.start) {
                last.end = range.end;
            } else {
                ranges.push(range);
            }
        }
        owner.added = ranges;
    }
    Some(owners)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RowClassification {
    ReportableAdded,
    ReportableDeletion,
    ContextOnly,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProjectedDiffRow<'a> {
    pub classification: RowClassification,
    pub old_line: u64,
    pub new_line: u64,
    pub text: &'a str,
}

pub fn project_owned_rows<'a>(
    hunks: &'a [DiffHunk],
    ranges: &[LineRange],
    owned_added: &[LineRange],
    file_end: Option<u64>,
) -> Vec<ProjectedDiffRow<'a>> {
    if file_end.is_some_and(|end| {
        end == 0
            || ranges
                .iter()
                .any(|range| range.start == 0 || range.start > range.end || range.end > end)
    }) {
        return Vec::new();
    }
    let mut out = Vec::new();
    for rows in hunks.iter().filter_map(hunk_rows) {
        if file_end.is_some_and(|end| {
            rows.iter()
                .any(|row| row.kind != DiffRowKind::Deletion && row.new_line > end)
        }) {
            continue;
        }
        for row in rows {
            let terminal = row.kind == DiffRowKind::Deletion
                && file_end.is_some_and(|end| {
                    end.checked_add(1) == Some(row.new_line)
                        && ranges.iter().any(|range| range.end == end)
                });
            if !terminal && !ranges.iter().any(|range| range.contains(row.new_line)) {
                continue;
            }
            let classification = match row.kind {
                DiffRowKind::Deletion => RowClassification::ReportableDeletion,
                DiffRowKind::Added
                    if owned_added.iter().any(|range| range.contains(row.new_line)) =>
                {
                    RowClassification::ReportableAdded
                }
                _ => RowClassification::ContextOnly,
            };
            out.push(ProjectedDiffRow {
                classification,
                old_line: row.old_line,
                new_line: row.new_line,
                text: row.text,
            });
        }
    }
    out
}

pub fn is_reportable_span(rows: &[ProjectedDiffRow<'_>], start: u64, end: u64) -> bool {
    if start == 0 || start > end || end - start >= rows.len() as u64 {
        return false;
    }
    let reportable: BTreeSet<_> = rows
        .iter()
        .filter(|row| row.classification != RowClassification::ContextOnly)
        .map(|row| row.new_line)
        .collect();
    (start..=end).all(|line| reportable.contains(&line))
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::{
        input::ReviewMode,
        types::{RecordedInputSnapshot, SnapshotVersion},
    };

    #[test]
    fn repo_chunks_share_snapshot_and_group_file_counts() {
        let snapshot = Arc::new(RecordedInputSnapshot {
            version: SnapshotVersion,
            patch: b"fixture".to_vec(),
            entries: Vec::new(),
            digest: "fixture".into(),
        });
        let files = vec!["a.ts".to_owned(), "b.ts".to_owned()];
        let input = ReviewInput {
            repo: "owner/repo".into(),
            cwd: "/fixture".into(),
            mode: ReviewMode::Staged,
            pr: None,
            base_sha: "fixture".into(),
            head_sha: "fixture".into(),
            hunks: files
                .iter()
                .map(|file| DiffHunk {
                    file: file.clone(),
                    text: "@@ -0,0 +1 @@\n+example".into(),
                    new_start: 1,
                    new_lines: 1,
                    added_lines: vec![1],
                })
                .collect(),
            changed_files: files,
            author_instructions: None,
            source_snapshot: Some(Arc::clone(&snapshot)),
        };
        let chunks = chunk_review_input(
            &input,
            &RulesByFile::new(),
            ChunkLimits {
                max_files: 1,
                max_diff_lines: 50,
            },
            ChunkOptions::default(),
        );
        let [first, second] = chunks.as_slice() else {
            panic!("expected two chunks")
        };
        for chunk in &chunks {
            assert!(Arc::ptr_eq(
                chunk.input.source_snapshot.as_ref().unwrap(),
                &snapshot
            ));
        }
        let first = &first.chunk.wire.other_files;
        let second = &second.chunk.wire.other_files;
        assert!(Arc::ptr_eq(&first.all, &second.all));
        assert_eq!(
            serde_json::to_string(first).unwrap(),
            r#"[{"path":"b.ts","hunks":1}]"#
        );
        assert_eq!(
            serde_json::to_string(second).unwrap(),
            r#"[{"path":"a.ts","hunks":1}]"#
        );
    }
}
