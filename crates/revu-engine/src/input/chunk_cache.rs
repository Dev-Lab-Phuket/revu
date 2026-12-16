//! TypeScript v2 cache identities, wire groups, and hunk relocation.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use revu_core::types::{DiffHunk, Finding, SeenIn, Severity, Verdict};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::chunk::{ReviewChunk, js_cmp};
use super::docs_drift::DocumentationProjection;
use crate::output::documentation::{
    documentation_candidate_digest, documentation_receipt_digest, inventory_group_id,
};
use crate::runner::registry::framed_digest;

pub const VERSION: u32 = 2;
const MAX_COORDINATE: u64 = (1 << 53) - 1;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationClaimBinding {
    pub task_id: String,
    pub claim_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationCacheBinding {
    pub selector_version: String,
    pub base_sha: String,
    pub digest: String,
    pub claims: Vec<DocumentationClaimBinding>,
}

impl DocumentationCacheBinding {
    fn normalize(&mut self, task_ids: &[String]) -> bool {
        self.claims.sort_by(|a, b| a.task_id.cmp(&b.task_id));
        let mut task_ids = task_ids.to_vec();
        task_ids.sort();
        valid_string(&self.selector_version)
            && valid_string(&self.base_sha)
            && valid_digest(&self.digest)
            && distinct_strings(&task_ids)
            && self.claims.len() == task_ids.len()
            && self.claims.iter().zip(task_ids).all(|(claim, id)| {
                claim.task_id == id
                    && !claim.claim_ids.is_empty()
                    && distinct_strings(&claim.claim_ids)
                    && claim
                        .claim_ids
                        .iter()
                        .all(|id| id.strip_prefix("docs:").is_some_and(valid_digest))
            })
    }
}

pub fn documentation_cache_binding(
    documentation: Option<&DocumentationProjection>,
    task_ids: &[String],
    reviewer: &str,
) -> Option<DocumentationCacheBinding> {
    let projection =
        documentation.filter(|docs| reviewer == "guidelines" && !docs.claims.is_empty())?;
    Some(DocumentationCacheBinding {
        selector_version: projection.selector_version.into(),
        base_sha: projection.base_sha.clone(),
        digest: projection.digest.clone(),
        claims: task_ids
            .iter()
            .map(|id| DocumentationClaimBinding {
                task_id: id.clone(),
                claim_ids: projection
                    .claims
                    .iter()
                    .map(|claim| claim.id.clone())
                    .collect(),
            })
            .collect(),
    })
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChunkCacheKeyInput<'a> {
    pub repo: &'a str,
    pub profile: &'a str,
    pub reviewer: &'a str,
    pub model: &'a str,
    pub variant: Option<&'a str>,
    pub rules_hash: &'a str,
    pub learnings_hash: &'a str,
    pub agents_hash: &'a str,
    pub policy_hash: &'a str,
    pub custom_agent_identity: Option<&'a str>,
    pub custom_agents_hash: Option<&'a str>,
    pub task_kind: Option<&'a str>,
    pub chunk_semantic_id: Option<&'a str>,
    pub representation_policy: Option<&'a str>,
    pub sample_count: usize,
    pub task_ids: Option<Vec<String>>,
    pub hunks: Vec<DiffHunk>,
    pub files: Option<Vec<String>>,
    pub documentation_binding: Option<DocumentationCacheBinding>,
    #[serde(default)]
    pub policy_extras: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChunkCacheKeyComponents {
    pub repo: String,
    pub profile: String,
    pub reviewer: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    pub rules_hash: String,
    pub learnings_hash: String,
    pub agents_hash: String,
    pub task_kind: String,
    pub chunk_semantic_id: String,
    pub representation_policy: String,
    pub sample_count: usize,
    pub task_ids: Vec<String>,
    pub hunk_hashes: Vec<String>,
    pub chunk_files: Vec<String>,
    pub policy_parts: BTreeMap<String, String>,
    #[serde(default)]
    pub policy_extras: BTreeMap<String, String>,
}

impl ChunkCacheKeyComponents {
    pub fn bucket(&self) -> String {
        serde_json::to_string(&(
            &self.profile,
            &self.reviewer,
            &self.model,
            self.variant.as_deref().unwrap_or_default(),
            &self.chunk_files,
        ))
        .expect("string tuple")
    }
}

impl ChunkCacheKeyInput<'_> {
    pub fn key(&self) -> Option<String> {
        let mut strings = vec![
            self.repo,
            self.profile,
            self.reviewer,
            self.model,
            self.variant.unwrap_or("legacy"),
            self.rules_hash,
            self.learnings_hash,
            self.agents_hash,
            self.policy_hash,
            self.task_kind.unwrap_or("legacy"),
            self.chunk_semantic_id.unwrap_or("legacy"),
            self.representation_policy.unwrap_or("legacy"),
        ];
        strings.extend(self.custom_agent_identity);
        strings.extend(self.custom_agents_hash);
        if !strings.iter().all(|s| valid_string(s))
            || !valid_sample_count(self.sample_count)
            || self.hunks.is_empty()
        {
            return None;
        }
        let mut ids = self.task_ids.clone().unwrap_or_else(|| {
            (0..self.sample_count)
                .map(|i| framed_digest("legacy-cache-task", [i.to_string().as_bytes()]))
                .collect()
        });
        ids.sort();
        if !ids.iter().all(|id| valid_digest(id)) || ids.windows(2).any(|w| w[0] == w[1]) {
            return None;
        }
        let hashes = self.hunk_hashes()?;
        let sample_count = self.sample_count.to_string();
        let mut fields = vec!["2"];
        fields.extend(strings);
        fields.push(&sample_count);
        fields.extend(ids.iter().map(String::as_str));
        fields.extend(hashes.iter().map(String::as_str));
        let mut binding = self.documentation_binding.clone();
        if let Some(binding) = &mut binding {
            if self.reviewer != "guidelines" || !binding.normalize(&ids) {
                return None;
            }
            fields.extend([
                &*binding.selector_version,
                &*binding.base_sha,
                &*binding.digest,
            ]);
            for claim in &binding.claims {
                fields.push(&claim.task_id);
                fields.extend(claim.claim_ids.iter().map(String::as_str));
            }
        }
        Some(framed_digest(
            "chunk-cache-key",
            fields.into_iter().map(str::as_bytes),
        ))
    }

    fn hunk_hashes(&self) -> Option<Vec<String>> {
        let mut hashes = self
            .hunks
            .iter()
            .map(hunk_content_hash)
            .collect::<Option<Vec<_>>>()?;
        hashes.sort();
        Some(hashes)
    }

    pub fn components(
        &self,
        policy_parts: BTreeMap<String, String>,
    ) -> Option<ChunkCacheKeyComponents> {
        let mut task_ids = self.task_ids.clone().unwrap_or_default();
        task_ids.sort();
        let mut chunk_files = self
            .files
            .clone()
            .unwrap_or_else(|| self.hunks.iter().map(|h| h.file.clone()).collect());
        chunk_files.sort_by(|a, b| js_cmp(a, b));
        chunk_files.dedup();
        Some(ChunkCacheKeyComponents {
            repo: self.repo.into(),
            profile: self.profile.into(),
            reviewer: self.reviewer.into(),
            model: self.model.into(),
            variant: self.variant.filter(|v| !v.is_empty()).map(str::to_owned),
            rules_hash: self.rules_hash.into(),
            learnings_hash: self.learnings_hash.into(),
            agents_hash: self.agents_hash.into(),
            task_kind: self.task_kind.unwrap_or("ordinary").into(),
            chunk_semantic_id: self.chunk_semantic_id.unwrap_or("legacy").into(),
            representation_policy: self.representation_policy.unwrap_or("legacy").into(),
            sample_count: self.sample_count,
            task_ids,
            hunk_hashes: self.hunk_hashes()?,
            chunk_files,
            policy_parts,
            policy_extras: self.policy_extras.clone(),
        })
    }
}

pub fn hunk_content_hash(hunk: &DiffHunk) -> Option<String> {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^@@ -[0-9]+(?:,[0-9]+)? \+[0-9]+(?:,[0-9]+)? @@").unwrap()
    });
    let file = repo_path(&hunk.file)?;
    if hunk.text.is_empty() {
        return None;
    }
    let text = hunk.text.replace("\r\n", "\n");
    let text = HEADER.replace(&text, "@@ - + @@");
    Some(framed_digest(
        "chunk-hunk",
        [file.as_bytes(), text.as_bytes()],
    ))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CachedAnchor {
    pub file: String,
    pub hunk_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hunk_start: Option<u64>,
    pub line_offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line_offset: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DispositionSource {
    Memo,
    Runner,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CachedDisposition {
    pub source: DispositionSource,
    pub verdict: Verdict,
    pub reason: String,
}

/// The wire finding omits the run-local ID, location and sample counters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CachedFinding(Value);

impl CachedFinding {
    pub fn from_finding(finding: &Finding) -> Option<Self> {
        let mut value = serde_json::to_value(finding).ok()?;
        let fields = value.as_object_mut()?;
        for field in ["id", "line", "end_line", "seen_in"] {
            fields.remove(field);
        }
        fields.insert("file".into(), repo_path(&finding.file)?.into());
        let cached = Self(value);
        cached.finding()?;
        Some(cached)
    }

    pub fn finding(&self) -> Option<Finding> {
        let mut fields = self.0.as_object()?.clone();
        if !fields.iter().all(|(key, value)| {
            !value.is_null()
                && matches!(
                    key.as_str(),
                    "source"
                        | "kind"
                        | "severity"
                        | "file"
                        | "rule_id"
                        | "title"
                        | "body"
                        | "suggestion"
                        | "suggestion_base"
                        | "confidence"
                        | "fingerprint"
                        | "verdict"
                        | "verifier_reason"
                        | "custom_agent_name"
                )
        }) {
            return None;
        }
        fields.insert(
            "file".into(),
            repo_path(fields.get("file")?.as_str()?)?.into(),
        );
        fields.insert("id".into(), "cached".into());
        fields.insert("line".into(), 1.into());
        let finding = serde_json::from_value(Value::Object(fields)).ok()?;
        valid_finding(&finding).then_some(finding)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CachedCandidate {
    pub canonical_finding_id: String,
    pub finding: CachedFinding,
    pub anchor: CachedAnchor,
    pub samples: Vec<usize>,
    pub disposition: CachedDisposition,
    pub retained: bool,
    pub contributors: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CachedDocumentationCandidate {
    pub candidate_id: String,
    pub group_id: String,
    pub digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt_digest: Option<String>,
    pub canonical_finding_id: String,
    pub occurrences: Vec<CachedOccurrence>,
    pub kind: String,
    pub complete: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CachedOccurrence {
    pub task_id: String,
    pub raw_id: String,
    pub finding: Finding,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_finding_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_finding: Option<Finding>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CachedDocumentation {
    pub policy_digest: String,
    pub inventory_prompt_digest: String,
    pub task_ids: Vec<String>,
    pub candidates: Vec<CachedDocumentationCandidate>,
    pub zero_candidates: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CachedGroup {
    pub version: u32,
    pub sample_count: usize,
    pub candidates: Vec<CachedCandidate>,
    pub documentation: CachedDocumentation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documentation_binding: Option<DocumentationCacheBinding>,
}

impl CachedGroup {
    pub fn parse(json: &str) -> Option<Self> {
        let mut group: Self = serde_json::from_str(json).ok()?;
        if let Some(binding) = &mut group.documentation_binding
            && !binding.normalize(&group.documentation.task_ids)
        {
            return None;
        }
        group
            .corresponds(&group.documentation.task_ids)
            .then_some(group)
    }

    pub fn corresponds(&self, task_ids: &[String]) -> bool {
        let docs = &self.documentation;
        if self.version != VERSION
            || !valid_sample_count(self.sample_count)
            || self.sample_count != task_ids.len()
            || docs.task_ids != task_ids
            || !distinct_strings(task_ids)
            || !valid_digest(&docs.policy_digest)
            || !valid_digest(&docs.inventory_prompt_digest)
            || docs.zero_candidates != docs.candidates.is_empty()
            || docs.candidates.len() != self.candidates.len()
            || self
                .documentation_binding
                .as_ref()
                .is_some_and(|binding| !binding.clone().normalize(task_ids))
        {
            return false;
        }
        let candidates: HashMap<_, _> = self
            .candidates
            .iter()
            .map(|c| (c.canonical_finding_id.as_str(), c))
            .collect();
        let mut matched = HashSet::new();
        let mut groups = HashSet::new();
        let mut contributors = HashSet::new();
        candidates.len() == self.candidates.len()
            && docs.candidates.iter().all(|record| {
                let Some(candidate) = candidates.get(record.canonical_finding_id.as_str()) else {
                    return false;
                };
                let Some(finding) = candidate.finding.finding() else {
                    return false;
                };
                if !matched.insert(&record.canonical_finding_id)
                    || !groups.insert(&record.group_id)
                    || !valid_string(&record.candidate_id)
                    || !valid_string(&record.group_id)
                    || record.kind != "repository_only"
                    || !record.complete
                    || record.digest != documentation_candidate_digest(&finding)
                    || record.receipt_digest != documentation_receipt_digest(&finding)
                    || !valid_candidate(candidate, &finding, self.sample_count)
                    || record.occurrences.len() != candidate.contributors.len()
                {
                    return false;
                }
                let mut expected = HashSet::new();
                for (&sample, id) in candidate.samples.iter().zip(&candidate.contributors) {
                    let pair = (task_ids[sample].as_str(), id.as_str());
                    if !contributors.insert(pair) || !expected.insert(pair) {
                        return false;
                    }
                }
                record.occurrences.iter().all(|item| {
                    let rule = item
                        .finding
                        .rule_id
                        .as_deref()
                        .filter(|id| id.starts_with("docs:"));
                    item.raw_id == item.finding.id
                        && valid_string(&item.finding.id)
                        && valid_finding(&item.finding)
                        && positive(item.finding.line)
                        && inventory_group_id(&item.finding) == record.group_id
                        && expected.remove(&(item.task_id.as_str(), item.finding.id.as_str()))
                        && rule.is_none_or(|id| {
                            finding.rule_id.as_deref() == Some(id)
                                && self.documentation_binding.as_ref().is_some_and(|binding| {
                                    binding.claims.iter().any(|claim| {
                                        claim.task_id == item.task_id
                                            && claim.claim_ids.iter().any(|claim_id| claim_id == id)
                                    })
                                })
                        })
                }) && expected.is_empty()
            })
    }
}

fn valid_candidate(candidate: &CachedCandidate, finding: &Finding, count: usize) -> bool {
    let anchor = &candidate.anchor;
    valid_string(&candidate.canonical_finding_id)
        && distinct_strings(&candidate.contributors)
        && !candidate.samples.is_empty()
        && candidate.samples.len() == candidate.contributors.len()
        && candidate.samples.iter().all(|i| *i < count)
        && candidate.samples.windows(2).all(|w| w[0] < w[1])
        && repo_path(&anchor.file).as_ref() == Some(&finding.file)
        && valid_digest(&anchor.hunk_hash)
        && anchor.line_offset <= MAX_COORDINATE
        && anchor.hunk_start.is_none_or(positive)
        && anchor
            .end_line_offset
            .is_none_or(|end| (anchor.line_offset..=MAX_COORDINATE).contains(&end))
        && valid_string(&candidate.disposition.reason)
        && candidate.disposition.verdict == finding.verdict
        && finding.verifier_reason.as_deref() == Some(&candidate.disposition.reason)
        && match finding.verdict {
            Verdict::Real => candidate.retained,
            Verdict::False => !candidate.retained,
            Verdict::Unsure => candidate.retained && finding.severity != Severity::Medium,
            _ => false,
        }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum AnchorError {
    #[error("anchor:outside-hunks")]
    OutsideHunks,
    #[error("anchor:ambiguous-hunk")]
    AmbiguousHunk,
}

pub fn anchor_finding(finding: &Finding, chunk: &ReviewChunk) -> Result<CachedAnchor, AnchorError> {
    use AnchorError::{AmbiguousHunk, OutsideHunks};
    let hunks = &chunk.input.hunks;
    let end = finding.end_line.unwrap_or(finding.line);
    let file = repo_path(&finding.file).ok_or(OutsideHunks)?;
    if !valid_finding(finding)
        || !positive(finding.line)
        || end < finding.line
        || !valid_hunks(hunks)
    {
        return Err(OutsideHunks);
    }
    let mut matches = hunks.iter().filter(|h| {
        repo_path(&h.file).as_ref() == Some(&file)
            && finding.line >= h.new_start
            && hunk_end(h).is_some_and(|last| end <= last)
    });
    let hunk = matches.next().ok_or(OutsideHunks)?;
    if matches.next().is_some() {
        return Err(AmbiguousHunk);
    }
    let hash = hunk_content_hash(hunk).ok_or(OutsideHunks)?;
    if matching_hunks(hunks, &file, &hash).take(2).count() != 1 {
        return Err(AmbiguousHunk);
    }
    Ok(CachedAnchor {
        file,
        hunk_hash: hash,
        hunk_start: Some(hunk.new_start),
        line_offset: finding.line - hunk.new_start,
        end_line_offset: finding.end_line.map(|end| end - hunk.new_start),
    })
}

#[derive(Clone, Debug)]
pub struct RebasedCandidate {
    pub finding: Finding,
    pub stored: CachedCandidate,
}

#[derive(Clone, Debug)]
pub struct RebasedGroup {
    pub candidates: Vec<RebasedCandidate>,
    pub documentation: CachedDocumentation,
    pub sample_count: usize,
    pub documentation_binding: Option<DocumentationCacheBinding>,
}

pub fn rebase_cached_group(group: &CachedGroup, chunk: &ReviewChunk) -> Option<RebasedGroup> {
    let hunks = &chunk.input.hunks;
    if !group.corresponds(&group.documentation.task_ids) || !valid_hunks(hunks) {
        return None;
    }
    let mut candidates = Vec::with_capacity(group.candidates.len());
    let mut ids = HashMap::new();
    for candidate in &group.candidates {
        let anchor = &candidate.anchor;
        let file = repo_path(&anchor.file)?;
        if hunks
            .iter()
            .any(|h| h.new_lines == 0 && repo_path(&h.file).as_ref() == Some(&file))
        {
            return None;
        }
        let mut matches = matching_hunks(hunks, &file, &anchor.hunk_hash);
        let hunk = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        let line = hunk.new_start.checked_add(anchor.line_offset)?;
        let end = hunk
            .new_start
            .checked_add(anchor.end_line_offset.unwrap_or(anchor.line_offset))?;
        if end > hunk_end(hunk)? {
            return None;
        }
        let mut finding = candidate.finding.finding()?;
        finding.id = uuid::Uuid::new_v4().to_string();
        finding.file.clone_from(&hunk.file);
        finding.line = line;
        finding.end_line = anchor.end_line_offset.map(|_| end);
        finding.seen_in = Some(SeenIn {
            count: candidate.samples.len() as u64,
            total: group.sample_count as u64,
        });
        ids.insert(&candidate.canonical_finding_id, finding.id.clone());
        let mut stored = candidate.clone();
        stored.canonical_finding_id.clone_from(&finding.id);
        candidates.push(RebasedCandidate { finding, stored });
    }
    let mut documentation = group.documentation.clone();
    for record in &mut documentation.candidates {
        record.canonical_finding_id = ids.get(&record.canonical_finding_id)?.clone();
        record.candidate_id = uuid::Uuid::new_v4().to_string();
    }
    Some(RebasedGroup {
        candidates,
        documentation,
        sample_count: group.sample_count,
        documentation_binding: group.documentation_binding.clone(),
    })
}

fn matching_hunks<'a>(
    hunks: &'a [DiffHunk],
    file: &'a str,
    hash: &'a str,
) -> impl Iterator<Item = &'a DiffHunk> {
    hunks.iter().filter(move |h| {
        hunk_end(h).is_some()
            && repo_path(&h.file).as_deref() == Some(file)
            && hunk_content_hash(h).as_deref() == Some(hash)
    })
}

fn valid_hunks(hunks: &[DiffHunk]) -> bool {
    hunks.iter().all(|h| {
        repo_path(&h.file).is_some()
            && if h.new_lines == 0 {
                h.new_start <= MAX_COORDINATE
            } else {
                hunk_end(h).is_some()
            }
    })
}

fn hunk_end(hunk: &DiffHunk) -> Option<u64> {
    let end = hunk.new_start.checked_add(hunk.new_lines.checked_sub(1)?)?;
    (hunk.new_start > 0 && end <= MAX_COORDINATE).then_some(end)
}

fn valid_finding(f: &Finding) -> bool {
    repo_path(&f.file).is_some()
        && valid_string(&f.title)
        && valid_string(&f.body)
        && (0.0..=1.0).contains(&f.confidence)
        && [
            f.rule_id.as_deref(),
            f.fingerprint.as_deref(),
            f.verifier_reason.as_deref(),
            f.custom_agent_name.as_deref(),
        ]
        .into_iter()
        .flatten()
        .all(valid_string)
        && [f.suggestion.as_deref(), f.suggestion_base.as_deref()]
            .into_iter()
            .flatten()
            .all(|s| s.encode_utf16().count() <= 100_000)
}

fn repo_path(path: &str) -> Option<String> {
    if !valid_string(path)
        || path.starts_with(['/', '\\'])
        || (path.as_bytes().first()?.is_ascii_alphabetic() && path.as_bytes().get(1) == Some(&b':'))
    {
        return None;
    }
    let parts: Vec<_> = path
        .split(['/', '\\'])
        .filter(|part| *part != ".")
        .collect();
    (!parts.is_empty() && parts.iter().all(|part| !part.is_empty() && *part != ".."))
        .then(|| parts.join("/"))
}

fn distinct_strings(values: &[String]) -> bool {
    let mut seen = HashSet::new();
    values
        .iter()
        .all(|value| valid_string(value) && seen.insert(value))
}

fn valid_sample_count(count: usize) -> bool {
    (1..=10_000).contains(&count)
}
fn positive(value: u64) -> bool {
    (1..=MAX_COORDINATE).contains(&value)
}
fn valid_string(value: &str) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= 100_000
}
pub(crate) fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
