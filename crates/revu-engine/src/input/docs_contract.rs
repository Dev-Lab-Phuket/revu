//! Match changed documentation claims to bounded supporting code windows.
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::LazyLock,
};

use regex::Regex;
use revu_core::{
    control::js_whitespace,
    input::{DiffHunk, ReviewInput},
};
use serde::{Serialize, ser::SerializeMap};

use super::{
    chunk::sha256,
    docs_contract_markdown::markdown_prose_lines,
    git::{Git, GitError, GitOptions, check_cancelled, is_git_object_id},
    selection::{FileClassification, classify_file},
};

pub const DOCS_CONTRACT_VERSION: &str = "docs-contract-v1";
pub const DOCS_CONTRACT_CHUNK_PREFIX: &str = "docs-contract-v1:";
const PROMPT: &str = include_str!("../../../../prompts/docs-contract.md");
const MAX_HEAD_BYTES: usize = 256 * 1024;
const ASSERTIONS: &str = "is are has have does do returns return accepts accept rejects reject supports support uses use keeps keep preserves preserve removes remove allows allow requires require stores store sends send reads read writes write validates validate prevents prevent includes include excludes exclude defaults default emits emit runs run matches match handles handle produces produce provides provide releases release never always only must cannot fails refuses skips retries exits prints ignores blocks limits caps caches";
const HEDGES: &str = "will would could should may might someday eventually future planned proposed intended aims hope hopefully perhaps possibly probably typically usually optionally";
const STOPWORDS: &str = "about above after again against also among before being below between both claim claims code contract documentation document documents during each either every example examples file files from further here into itself just more most much must neither only other ours over same section sections shall some source such than that their theirs them then there these they this those through under until very what when where which while with without your";

static EXCLUDED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u:\b(future|roadmap|todo|plans?|planning|proposals?|proposed|aspirations?|wishlist|backlog|changelog|history|historical|releases?|not yet|upcoming|goals?)\b)").unwrap()
});
static CLAIM_EXCLUDED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u:\b(future|roadmap|todo|planned|proposed|intended|aspirations?|wishlist|backlog|not yet|upcoming|goals?)\b)").unwrap()
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContractClaim {
    pub file: String,
    pub line: u64,
    pub text: String,
    pub identifiers: Vec<String>,
    pub prose: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EvidenceMatch {
    pub claim: usize,
    pub terms: Vec<String>,
    pub score: usize,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContractEvidence {
    pub file: String,
    pub new_start: u64,
    pub text: String,
    pub truncated: bool,
    pub matches: Vec<EvidenceMatch>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DocumentStructure {
    pub file: String,
    pub mode: &'static str,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Omissions(pub Vec<(&'static str, usize)>);
impl Omissions {
    fn add(&mut self, key: &'static str, count: usize) {
        if count == 0 {
            return;
        }
        if let Some((_, previous)) = self.0.iter_mut().find(|(name, _)| *name == key) {
            *previous += count;
        } else {
            self.0.push((key, count));
        }
    }
}
impl Serialize for Omissions {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (key, count) in &self.0 {
            map.serialize_entry(key, count)?;
        }
        map.end()
    }
}

#[derive(Debug, Serialize)]
pub struct DocsContract {
    pub version: &'static str,
    pub digest: String,
    pub claims: Vec<ContractClaim>,
    pub evidence: Vec<ContractEvidence>,
    pub structure: Vec<DocumentStructure>,
    pub omissions: Omissions,
    pub status: &'static str,
    pub stopwords: Vec<String>,
    pub hunks: Vec<DiffHunk>,
    pub block: String,
}

#[derive(Debug)]
pub struct HeadDocument {
    text: String,
    verified: bool,
}

/// Reads a selected immutable blob and separately verifies its object identity.
/// Missing/unreadable objects never trigger a checkout read.
pub fn read_head_document(
    git: &Git,
    cwd: &Path,
    oid: &str,
    options: GitOptions<'_>,
) -> Result<Option<HeadDocument>, GitError> {
    check_cancelled(options.cancelled)?;
    if !is_git_object_id(oid) {
        return Ok(None);
    }
    let bounded = GitOptions {
        stdin: None,
        stdout_limit: Some(MAX_HEAD_BYTES),
        ..options
    };
    let bytes = match git.bytes(cwd, &["cat-file", "blob", oid], bounded) {
        Ok(Some(bytes)) => bytes,
        Err(error) if error.is_cancelled() => return Err(error),
        _ => return Ok(None),
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(None);
    };
    if text.contains('\0') {
        return Ok(None);
    }
    let verification = git.text(
        cwd,
        &["hash-object", "-t", "blob", "--stdin"],
        GitOptions {
            stdin: Some(&bytes),
            stdout_limit: Some(128),
            ..options
        },
    );
    let verified = match verification {
        Ok(Some(actual)) => actual.trim_end() == oid,
        Err(error) if error.is_cancelled() => return Err(error),
        _ => false,
    };
    Ok(Some(HeadDocument {
        text: text.trim_start_matches('\u{feff}').to_owned(),
        verified,
    }))
}

#[derive(Clone, Copy)]
struct Row<'a> {
    line: u64,
    text: &'a str,
    added: bool,
}

fn rows(hunk: &DiffHunk) -> Vec<Row<'_>> {
    let mut line = hunk.new_start;
    hunk.text
        .split('\n')
        .skip(1)
        .filter_map(|row| {
            let row = row.strip_suffix('\r').unwrap_or(row);
            let added = row.starts_with('+');
            if !(added
                || row.starts_with(' ')
                || row.is_empty() && line < hunk.new_start.saturating_add(hunk.new_lines))
            {
                return None;
            }
            let entry = Row {
                line,
                text: row.get(1..).unwrap_or_default(),
                added,
            };
            line = line.saturating_add(1);
            Some(entry)
        })
        .collect()
}

fn stem(word: &str) -> &str {
    [
        "ingly", "edly", "ation", "ments", "ing", "ment", "ies", "ers", "ed", "es", "s",
    ]
    .into_iter()
    .find_map(|suffix| word.strip_suffix(suffix).filter(|base| base.len() >= 4))
    .unwrap_or(word)
}
fn words(text: &str, stops: &BTreeSet<String>) -> BTreeSet<String> {
    static CASE: LazyLock<Regex> = LazyLock::new(|| Regex::new("([a-z0-9])([A-Z])").unwrap());
    static ACRONYM: LazyLock<Regex> = LazyLock::new(|| Regex::new("([A-Z])([A-Z][a-z])").unwrap());
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new("[a-z]{4,}").unwrap());
    let text = ACRONYM
        .replace_all(&CASE.replace_all(text, "$1 $2"), "$1 $2")
        .to_lowercase();
    WORD.find_iter(&text)
        .map(|word| word.as_str())
        .filter(|word| !stops.contains(*word))
        .map(stem)
        .filter(|word| !stops.contains(*word))
        .map(str::to_owned)
        .collect()
}
fn identifiers(text: &str) -> BTreeSet<String> {
    static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new("`([^`\\n]+)`").unwrap());
    static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?-u:--[a-z][a-z0-9-]*|[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+|\b[a-z]+(?:[A-Z][A-Za-z0-9]*)+\b|\b[A-Za-z]+(?:[_-][A-Za-z0-9]+)+\b)").unwrap()
    });
    INLINE
        .captures_iter(text)
        .map(|m| m.get(1).unwrap().as_str())
        .chain(IDENTIFIER.find_iter(text).map(|m| m.as_str()))
        .filter(|term| (3..=80).contains(&term.encode_utf16().count()))
        .map(str::to_owned)
        .collect()
}

fn plain_claim(text: &str) -> Option<String> {
    static SKIP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:\|.*\||!?\[|<|https?://)").unwrap());
    static MARKERS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:>\s*|[-+*]\s+|[0-9]+[.)]\s+)+").unwrap());
    static CONTRACTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"can[’']t\b").unwrap());
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new("[a-z]+").unwrap());
    let text = text.trim_matches(js_whitespace);
    if SKIP.is_match(text) {
        return None;
    }
    let trimmed = MARKERS.replace(text, "");
    let text = strip_emphasis(&trimmed);
    let text = text.trim_matches(js_whitespace);
    let lowercase = text.to_lowercase();
    let tokens = CONTRACTION.replace_all(&lowercase, "cannot");
    let tokens: Vec<_> = TOKEN.find_iter(&tokens).map(|word| word.as_str()).collect();
    (text.encode_utf16().count() <= 400
        && tokens.len() >= 4
        && tokens
            .iter()
            .any(|token| ASSERTIONS.split(' ').any(|word| word == *token))
        && !tokens
            .iter()
            .any(|token| HEDGES.split(' ').any(|word| word == *token))
        && !CLAIM_EXCLUDED.is_match(text))
    .then(|| text.to_owned())
}

fn strip_emphasis(text: &str) -> String {
    let chars: Vec<_> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while let Some(&ch) = chars.get(i) {
        let previous = i.checked_sub(1).and_then(|index| chars.get(index)).copied();
        if matches!(ch, '*' | '_') {
            let width = if chars
                .get(i + 1)
                .is_some_and(|next| matches!(next, '*' | '_'))
            {
                2
            } else {
                1
            };
            let next = chars.get(i + width).copied();
            let open =
                previous.is_none_or(js_whitespace) && next.is_some_and(|next| !js_whitespace(next));
            let close = previous.is_some_and(|previous| !js_whitespace(previous))
                && next.is_none_or(|next| {
                    js_whitespace(next) || matches!(next, '.' | ',' | ';' | ':')
                });
            if open || close {
                i += width;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn prose_lines(rows: &[(u64, &str)], omissions: &mut Omissions) -> BTreeMap<u64, String> {
    let structural = markdown_prose_lines(rows, &EXCLUDED, |key, count| omissions.add(key, count));
    rows.iter()
        .filter_map(|&(line, text)| {
            structural
                .contains(&line)
                .then(|| plain_claim(text).map(|claim| (line, claim)))
                .flatten()
        })
        .collect()
}

fn basename(path: &str) -> &str {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default()
}

struct Claims {
    claims: Vec<ContractClaim>,
    structure: Vec<DocumentStructure>,
    stops: BTreeSet<String>,
}

fn collect_claims(
    input: &ReviewInput,
    class: &impl Fn(&str) -> FileClassification,
    read: &mut impl FnMut(&str) -> Result<Option<HeadDocument>, GitError>,
    omissions: &mut Omissions,
) -> Result<Claims, GitError> {
    let stops: BTreeSet<String> = [STOPWORDS, ASSERTIONS, HEDGES]
        .into_iter()
        .flat_map(str::split_whitespace)
        .map(str::to_owned)
        .chain(std::iter::once(basename(&input.repo).to_lowercase()))
        .collect();
    let files: BTreeSet<_> = input
        .hunks
        .iter()
        .filter(|h| {
            class(&h.file) == FileClassification::Docs
                && !EXCLUDED.is_match(&basename(&h.file).replace(['_', '.', '-'], " "))
        })
        .map(|h| &h.file)
        .collect();
    omissions.add("documents", files.len().saturating_sub(4));
    let (mut claims, mut structure) = (Vec::new(), Vec::new());
    let (mut added_count, mut term_count) = (0, 0);
    for file in files.into_iter().take(4) {
        let mut hunks: Vec<_> = input.hunks.iter().filter(|h| &h.file == file).collect();
        hunks.sort_by_key(|h| h.new_start);
        let mut bytes = 0;
        hunks.retain(|h| {
            let size = h.text.len();
            if size <= 32768 && bytes + size <= 128 * 1024 {
                bytes += size;
                true
            } else {
                omissions.add("documentation_hunks", 1);
                omissions.add("documentation_bytes", size);
                false
            }
        });
        let head = read(file)?;
        let lines: Vec<_> = head
            .as_ref()
            .map(|head| {
                head.text
                    .split('\n')
                    .map(|line| line.strip_suffix('\r').unwrap_or(line))
                    .collect()
            })
            .unwrap_or_default();
        let mut mismatched = BTreeSet::new();
        if head.is_some() {
            for row in hunks.iter().flat_map(|h| rows(h)) {
                if row
                    .line
                    .checked_sub(1)
                    .and_then(|line| lines.get(line as usize))
                    .copied()
                    != Some(row.text)
                {
                    mismatched.insert(row.line);
                    omissions.add("claim_head_mismatch", 1);
                }
            }
        }
        let verified = head.as_ref().is_some_and(|head| head.verified) && mismatched.is_empty();
        structure.push(DocumentStructure {
            file: file.clone(),
            mode: if verified { "head" } else { "hunk-local" },
        });
        let eligible = if verified {
            let positioned: Vec<_> = lines
                .iter()
                .enumerate()
                .map(|(i, text)| (i as u64 + 1, *text))
                .collect();
            prose_lines(&positioned, omissions)
        } else {
            omissions.add("structure_unverified", 1);
            let mut eligible = BTreeMap::new();
            for hunk in &hunks {
                if hunk.new_start != 1 || !mismatched.is_empty() {
                    omissions.add("uncertain_structure", 1);
                    continue;
                }
                let positioned: Vec<_> = rows(hunk)
                    .into_iter()
                    .map(|row| (row.line, row.text))
                    .collect();
                eligible.extend(prose_lines(&positioned, omissions));
            }
            eligible
        };
        let mut additions: Vec<_> = hunks
            .iter()
            .flat_map(|h| {
                rows(h)
                    .into_iter()
                    .filter(|row| row.added && h.added_lines.contains(&row.line))
                    .map(|row| row.line)
            })
            .collect();
        additions.sort_unstable();
        additions.dedup();
        for line in additions {
            added_count += 1;
            if added_count > 200 {
                omissions.add("added_lines", 1);
                continue;
            }
            let Some(text) = eligible.get(&line).filter(|_| !mismatched.contains(&line)) else {
                continue;
            };
            if claims.len() >= 32 {
                omissions.add("claims", 1);
                continue;
            }
            let ids = identifiers(text);
            let prose = words(text, &stops);
            let limit = 12.min(128 - term_count);
            let id_count = ids.len().min(limit);
            let prose_count = prose.len().min(limit - id_count);
            term_count += id_count + prose_count;
            omissions.add("terms", ids.len() + prose.len() - id_count - prose_count);
            claims.push(ContractClaim {
                file: file.clone(),
                line,
                text: text.clone(),
                identifiers: ids.into_iter().take(id_count).collect(),
                prose: prose.into_iter().take(prose_count).collect(),
            });
        }
    }
    Ok(Claims {
        claims,
        structure,
        stops,
    })
}

struct Window {
    hunk: DiffHunk,
    truncated: bool,
    origin: u64,
}

fn source_windows(hunk: &DiffHunk, omissions: &mut Omissions) -> Vec<Window> {
    if hunk.text.len() <= 4096 {
        return vec![Window {
            hunk: hunk.clone(),
            truncated: false,
            origin: hunk.new_start,
        }];
    }
    let header = |start, count| {
        format!(
            "@@ +{start},{count} @@ partial new-side source window; + added, space context; deletions omitted; not full file\n"
        )
    };
    let mut windows = Vec::new();
    let mut selected: Vec<Row<'_>> = Vec::new();
    let flush = |selected: &mut Vec<Row<'_>>, windows: &mut Vec<Window>| {
        let Some(first) = selected.first() else {
            return;
        };
        let mut text = header(first.line, selected.len());
        let mut added_lines = Vec::new();
        for (index, row) in selected.iter().enumerate() {
            if index > 0 {
                text.push('\n');
            }
            text.push(if row.added { '+' } else { ' ' });
            text.push_str(row.text);
            if row.added && hunk.added_lines.contains(&row.line) {
                added_lines.push(row.line);
            }
        }
        windows.push(Window {
            hunk: DiffHunk {
                file: hunk.file.clone(),
                text,
                new_start: first.line,
                new_lines: selected.len() as u64,
                added_lines,
            },
            truncated: true,
            origin: hunk.new_start,
        });
        selected.clear();
    };
    let mut bytes = 0;
    for row in rows(hunk) {
        let length = 1 + row.text.len();
        if header(
            selected.first().map_or(row.line, |row| row.line),
            selected.len() + 1,
        )
        .len()
            + bytes
            + usize::from(!selected.is_empty())
            + length
            > 4096
        {
            flush(&mut selected, &mut windows);
            bytes = 0;
        }
        if header(row.line, 1).len() + length > 4096 {
            omissions.add("source_oversized_line_bytes", row.text.len());
            continue;
        }
        bytes += length + usize::from(!selected.is_empty());
        selected.push(row);
    }
    flush(&mut selected, &mut windows);
    omissions.add("source_windows", windows.len());
    windows
}

struct Source {
    window: Window,
    ids: BTreeSet<String>,
    prose: BTreeSet<String>,
    declarations: BTreeSet<String>,
}
fn source_terms(window: Window, stops: &BTreeSet<String>) -> Source {
    static DECL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?-u:\b)(?:function|class|interface|type|enum|const|let|var|def|fn|func|struct|void|bool|int|string|Future)\s+([A-Za-z_$][A-Za-z0-9_$]*)|(?-u:\b)([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^;{}]*\)\s*(?:=>|\{|:)").unwrap()
    });
    static IDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?-u:--[a-z][a-z0-9-]*|[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+|[A-Za-z_$][\w$.-]*)",
        )
        .unwrap()
    });
    let h = &window.hunk;
    let added = rows(h)
        .iter()
        .filter(|row| row.added && h.added_lines.contains(&row.line))
        .map(|row| row.text)
        .collect::<Vec<_>>()
        .join("\n");
    let header = h.text.split('\n').next().unwrap_or_default();
    let context = if window.truncated {
        ""
    } else {
        header
            .strip_prefix("@@")
            .and_then(|header| header.split_once("@@"))
            .map_or(header, |(_, suffix)| suffix)
    };
    let names = DECL
        .captures_iter(&added)
        .map(|m| m.get(1).or_else(|| m.get(2)).unwrap().as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let ids = h
        .file
        .split_whitespace()
        .chain(IDS.find_iter(&added).map(|m| m.as_str()))
        .map(str::to_owned)
        .collect();
    Source {
        ids,
        prose: words(&format!("{added} {context}"), stops),
        declarations: words(&format!("{names} {context}"), stops),
        window,
    }
}

fn supporting_evidence(
    input: &ReviewInput,
    class: &impl Fn(&str) -> FileClassification,
    claims: &Claims,
    omissions: &mut Omissions,
) -> (Vec<ContractEvidence>, BTreeSet<String>) {
    let mut hunks: Vec<_> = input
        .hunks
        .iter()
        .filter(|h| class(&h.file) == FileClassification::Source)
        .collect();
    hunks.sort_by(|a, b| {
        a.file
            .cmp(&b.file)
            .then_with(|| a.new_start.cmp(&b.new_start))
    });
    omissions.add("source_scan_hunks", hunks.len().saturating_sub(256));
    let mut sources = Vec::new();
    let mut bytes = 0;
    for hunk in hunks.into_iter().take(256) {
        let size = hunk.text.len();
        if size > MAX_HEAD_BYTES - bytes {
            omissions.add("source_scan_bytes", size);
            continue;
        }
        bytes += size;
        sources.extend(
            source_windows(hunk, omissions)
                .into_iter()
                .map(|window| source_terms(window, &claims.stops)),
        );
    }
    let mut origins: BTreeMap<_, BTreeSet<_>> = BTreeMap::new();
    for source in &sources {
        origins
            .entry((&source.window.hunk.file, source.window.origin))
            .or_default()
            .extend(&source.prose);
    }
    let mut common = BTreeSet::new();
    if origins.len() >= 4 {
        let mut frequencies = BTreeMap::<_, usize>::new();
        let threshold = origins.len() / 2;
        for terms in origins.into_values() {
            for term in terms {
                *frequencies.entry(term).or_default() += 1;
            }
        }
        common.extend(
            frequencies
                .into_iter()
                .filter(|(_, count)| *count > threshold)
                .map(|(term, _)| term.clone()),
        );
    }
    let mut ranked = Vec::new();
    for source in sources {
        let mut matches = Vec::new();
        for (index, claim) in claims.claims.iter().enumerate() {
            let exact: Vec<_> = claim
                .identifiers
                .iter()
                .filter(|term| source.ids.contains(*term))
                .collect();
            let prose: Vec<_> = claim
                .prose
                .iter()
                .filter(|term| !common.contains(*term) && source.prose.contains(*term))
                .collect();
            let score = exact.len() * 3
                + prose
                    .iter()
                    .map(|term| {
                        if source.declarations.contains(*term) {
                            2
                        } else {
                            1
                        }
                    })
                    .sum::<usize>();
            if score >= 2 {
                matches.push(EvidenceMatch {
                    claim: index,
                    terms: exact
                        .into_iter()
                        .chain(prose)
                        .cloned()
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .collect(),
                    score,
                });
            }
        }
        if let Some(score) = matches.iter().map(|item| item.score).max() {
            ranked.push((score, source.window, matches));
        }
    }
    ranked.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.hunk.file.cmp(&b.1.hunk.file))
            .then_with(|| a.1.hunk.new_start.cmp(&b.1.hunk.new_start))
    });
    let mut evidence = Vec::new();
    let mut bytes = 0;
    for (
        _,
        Window {
            hunk, truncated, ..
        },
        matches,
    ) in ranked
    {
        let size = hunk.text.len();
        if evidence.len() >= 12 || size > 4096 || bytes + size > 16384 {
            omissions.add("evidence_hunks", 1);
            omissions.add("evidence_bytes", size);
            continue;
        }
        bytes += size;
        evidence.push(ContractEvidence {
            file: hunk.file,
            new_start: hunk.new_start,
            text: hunk.text,
            truncated,
            matches,
        });
    }
    (evidence, common)
}

pub fn select_docs_contract(
    input: &ReviewInput,
    classifications: &BTreeMap<String, FileClassification>,
    mut read: impl FnMut(&str) -> Result<Option<HeadDocument>, GitError>,
) -> Result<DocsContract, GitError> {
    let class = |file: &str| {
        classifications
            .get(file)
            .copied()
            .unwrap_or_else(|| classify_file(file))
    };
    let mut omissions = Omissions::default();
    let claims = collect_claims(input, &class, &mut read, &mut omissions)?;
    let (mut evidence, common) = supporting_evidence(input, &class, &claims, &mut omissions);
    let matched: BTreeSet<_> = evidence
        .iter()
        .flat_map(|item| item.matches.iter().map(|m| m.claim))
        .collect();
    omissions.add("unmatched_claims", claims.claims.len() - matched.len());
    let remap: BTreeMap<_, _> = matched.iter().copied().zip(0..).collect();
    let owned: Vec<_> = claims
        .claims
        .into_iter()
        .enumerate()
        .filter_map(|(i, claim)| matched.contains(&i).then_some(claim))
        .collect();
    for item in &mut evidence {
        for m in &mut item.matches {
            m.claim = remap[&m.claim];
        }
    }
    let owns = |file: &str, line| {
        owned
            .iter()
            .any(|claim| claim.file == file && claim.line == line)
    };
    let mut hunks: Vec<_> = input
        .hunks
        .iter()
        .filter_map(|hunk| {
            let added_lines: Vec<_> = hunk
                .added_lines
                .iter()
                .copied()
                .filter(|line| owns(&hunk.file, *line))
                .collect();
            (!added_lines.is_empty()).then(|| DiffHunk {
                added_lines,
                ..hunk.clone()
            })
        })
        .collect();
    hunks.sort_by(|a, b| {
        a.file
            .cmp(&b.file)
            .then_with(|| a.new_start.cmp(&b.new_start))
    });
    let structure = claims.structure;
    let stopwords: Vec<_> = claims.stops.into_iter().collect();
    let version = DOCS_CONTRACT_VERSION;
    let status = if omissions.0.is_empty() {
        "complete"
    } else {
        "incomplete"
    };
    let view = ContractView {
        claims: &owned,
        evidence: &evidence,
        structure: &structure,
        omissions: &omissions,
    };
    let digest_data = ContractDigest {
        version,
        option: true,
        prompt: PROMPT,
        view: &view,
        stopwords: &stopwords,
        hunks: &hunks,
        common: &common,
    };
    let digest = sha256(serde_json::to_vec(&("docs-contract-selection", digest_data)).unwrap());
    let rendered = serde_json::to_string_pretty(&RenderedContract {
        view: &view,
        status,
    })
    .unwrap();
    let fence = evidence_fence(&rendered);
    let coords = owned
        .iter()
        .map(|claim| {
            format!(
                "{}:{}",
                serde_json::to_string(&claim.file).unwrap(),
                claim.line
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    let block = format!(
        "{}\n\nOwned claim lines: {coords}\n\n{fence}json\n{rendered}\n{fence}",
        PROMPT.trim()
    );
    Ok(DocsContract {
        version,
        digest,
        claims: owned,
        evidence,
        structure,
        omissions,
        status,
        stopwords,
        hunks,
        block,
    })
}

#[derive(Serialize)]
struct ContractView<'a> {
    claims: &'a [ContractClaim],
    evidence: &'a [ContractEvidence],
    structure: &'a [DocumentStructure],
    omissions: &'a Omissions,
}
#[derive(Serialize)]
struct RenderedContract<'a> {
    #[serde(flatten)]
    view: &'a ContractView<'a>,
    status: &'static str,
}
#[derive(Serialize)]
struct ContractDigest<'a> {
    version: &'static str,
    option: bool,
    prompt: &'static str,
    #[serde(flatten)]
    view: &'a ContractView<'a>,
    stopwords: &'a [String],
    hunks: &'a [DiffHunk],
    common: &'a BTreeSet<String>,
}

pub(crate) fn evidence_fence(text: &str) -> String {
    let (mut longest, mut run) = (2, 0);
    for byte in text.bytes() {
        if byte == b'`' {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    "`".repeat(longest + 1)
}

pub fn docs_contract_owns(contract: &DocsContract, file: &str, start: u64, end: u64) -> bool {
    start > 0
        && start <= end
        && end - start < 32
        && (start..=end).all(|line| {
            contract
                .claims
                .iter()
                .any(|claim| claim.file == file && claim.line == line)
        })
}
