//! Verification prefilter with a fail-open path to the ordinary verifier.

use super::{accounting::add_usage, filter::kind_name, prompts};
use crate::{
    diff::parse::safe_source_path,
    input::{
        chunk::{js_cmp, sha256},
        pack,
        reviewed_source::{CheckoutSource, REVIEWED_SOURCE_BYTES, read_checkout_source},
    },
    output::documentation::{
        DocumentationAssessment, DocumentationCandidateKind, DocumentationCandidateRecord,
        DocumentationDisposition, DocumentationInventoryResult, documentation_candidate_digest,
        documentation_receipt_digest,
    },
    runner::{
        contracts::{RunError, RunMeta, RunOptions, RunUsage, Runner},
        json_fence::{extract_fenced_json, extract_json},
    },
    state::db::{
        StateDb,
        stages::{StageStateError, VerdictMemoEntry, VerdictMemoKey},
    },
};
use revu_core::{
    control::{js_whitespace, utf16_prefix},
    state::{FingerprintInput, finding_fingerprint},
    types::{Learning, ReviewInput, TaskCounts},
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    future::{Future, poll_fn},
    path::Path,
    task::Poll,
    time::Duration,
};
use tokio_util::sync::CancellationToken;

use revu_core::types::{DiffHunk, Finding, Severity, Verdict};
use serde_json::json;

use super::decision_coordinator::DecisionCoordinator;
use crate::runner::{
    decision::DecisionCancellation,
    decision_types::{DecisionAnswer, DecisionQuestionId},
};

pub struct VerifyCandidate<'a> {
    pub finding: &'a Finding,
    pub hunks: &'a [DiffHunk],
    pub already_posted: bool,
    pub source_available: bool,
    pub documentation_candidate: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum VerifyRoute<T> {
    InvalidPath,
    AlreadyPosted,
    DecisionDrop,
    Verified(T),
}

/// The verifier's optional teacher verdict must come from a successful runner result.
pub async fn verify_finding<T>(
    candidate: VerifyCandidate<'_>,
    decision: Option<&DecisionCoordinator<'_>>,
    cancellation: &DecisionCancellation,
    verify: impl Future<Output = (T, Option<Verdict>)>,
) -> VerifyRoute<T> {
    if !crate::diff::parse::safe_source_path(&candidate.finding.file) {
        return VerifyRoute::InvalidPath;
    }
    if candidate.already_posted {
        return VerifyRoute::AlreadyPosted;
    }
    let finding = candidate.finding;
    let mut row = None;
    if let Some(decision) = decision
        && candidate.source_available
        && !candidate.documentation_candidate
        && !finding
            .rule_id
            .as_deref()
            .is_some_and(|id| id.starts_with("docs:"))
        && let Some(lines) = prefilter_hunk_lines(candidate.hunks, finding)
    {
        let subject = finding
            .fingerprint
            .clone()
            .unwrap_or_else(|| format!("{}:{}:{}", finding.file, finding.line, finding.id));
        let state = json!({
            "path": finding.file, "title": finding.title, "severity": finding.severity,
            "rule_id": finding.rule_id, "fingerprint": finding.fingerprint,
            "body": utf16_prefix(&finding.body, 400), "hunk_lines": lines,
        });
        let id = DecisionQuestionId::VerifyPrefilter;
        let observation = decision
            .ask(id, &subject, state.as_object().unwrap(), cancellation)
            .await;
        row = observation.row_id;
        if matches!(finding.severity, Severity::Medium | Severity::Low)
            && matches!(observation.answer, Some(DecisionAnswer::Noul { p_true }) if p_true <= decision.threshold(id))
        {
            decision.mark_used(row.as_deref());
            return VerifyRoute::DecisionDrop;
        }
    }
    let (result, label) = verify.await;
    if let Some(decision) = decision {
        match label {
            Some(Verdict::Real) => decision.label(row.as_deref(), "real", "verifier"),
            Some(Verdict::False) => decision.label(row.as_deref(), "false", "verifier"),
            _ => {}
        }
    }
    VerifyRoute::Verified(result)
}

fn prefilter_hunk_lines<'a>(hunks: &'a [DiffHunk], finding: &Finding) -> Option<Vec<&'a str>> {
    let hunk = hunks.iter().find(|hunk| {
        hunk.file == finding.file
            && finding
                .line
                .checked_sub(hunk.new_start)
                .is_some_and(|offset| offset < hunk.new_lines)
    })?;
    let mut line = hunk.new_start;
    let lines: Vec<_> = hunk
        .text
        .split(['\r', '\n'])
        .filter_map(|text| {
            let content = text.strip_prefix(['+', ' '])?;
            let within = line.abs_diff(finding.line) <= 6;
            line = line.saturating_add(1);
            within.then_some(content)
        })
        .collect();
    (!lines.is_empty()).then_some(lines)
}

pub use revu_core::plan_guard::VERIFY_BATCH_SIZE;
pub const VERIFY_PARALLELISM: usize = 4;

pub fn verify_task_id(model: &str, ids: &[&str]) -> String {
    let mut ids = ids.to_vec();
    ids.sort_by(|a, b| js_cmp(a, b));
    sha256(json!(["verify-task-v1", model, ids]).to_string())
}

pub fn verifier_prompt_digest() -> String {
    pack::prompt_digest([
        "verify-batch",
        prompts::VERIFY_BATCH,
        prompts::VERIFY_RETRY,
        "renderer-v2-documentation",
    ])
}

pub trait VerifyMemo {
    fn lookup(&self, key: &VerdictMemoKey) -> Result<Option<VerdictMemoEntry>, StageStateError>;
    fn store(&self, entry: &VerdictMemoEntry) -> Result<(), StageStateError>;
}

impl VerifyMemo for StateDb {
    fn lookup(&self, key: &VerdictMemoKey) -> Result<Option<VerdictMemoEntry>, StageStateError> {
        self.lookup_verdict(key)
    }
    fn store(&self, entry: &VerdictMemoEntry) -> Result<(), StageStateError> {
        self.upsert_verdict(entry)
    }
}

pub struct VerifyMemoContext<'a> {
    pub store: &'a dyn VerifyMemo,
    pub repo: &'a str,
    /// Frozen verifier model signature, not just its model alias.
    pub model: &'a str,
}

pub struct VerifyOptions<'a> {
    pub model: &'a str,
    pub enabled: bool,
    pub timeout: Duration,
    pub max_parallel: Option<usize>,
    pub cancel: &'a CancellationToken,
    pub learnings: &'a [Learning],
    pub tool_hints: Option<&'a str>,
    pub documentation: Option<&'a DocumentationInventoryResult>,
    pub memo: Option<VerifyMemoContext<'a>>,
    pub decision: Option<&'a DecisionCoordinator<'a>>,
    pub open_posted_fingerprints: Option<&'a BTreeSet<String>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerifySource {
    Memo,
    Runner,
    FailOpen,
    Decision,
    Disabled,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerifyKind {
    Real,
    False,
    Unsure,
    Missing,
    Invalid,
    Failure,
    NotApplicable,
}

#[derive(Debug, PartialEq, Eq)]
pub struct VerifyDisposition {
    pub source: VerifySource,
    pub kind: VerifyKind,
    pub verdict: Option<Verdict>,
    pub reason: Option<String>,
    pub line: Option<u64>,
    pub successful: bool,
    pub cache_eligible: bool,
}

#[derive(Debug)]
pub struct VerifyFailure {
    pub ids: Vec<String>,
    pub message: String,
}

#[derive(Debug)]
pub struct VerifyAttempt {
    pub task_id: String,
    pub ordinal: usize,
    pub meta: RunMeta,
    pub accepted: bool,
    pub interrupted: bool,
}

#[derive(Debug, Default)]
pub struct VerificationDocumentation {
    pub candidates: Vec<DocumentationCandidateRecord>,
    pub assessments: Vec<DocumentationAssessment>,
}

#[doc(hidden)]
#[derive(Debug)]
pub struct VerifyBatchProgress {
    pub(crate) attempts: std::ops::Range<usize>,
    pub(crate) findings: usize,
    pub(crate) failed: bool,
}

#[derive(Debug)]
pub struct VerifyStageResult {
    pub findings: Vec<Finding>,
    pub dispositions: BTreeMap<String, VerifyDisposition>,
    pub attempts: Vec<VerifyAttempt>,
    #[doc(hidden)]
    pub batches: Vec<VerifyBatchProgress>,
    pub failures: Vec<VerifyFailure>,
    pub warnings: Vec<String>,
    pub reused: usize,
    pub task_counts: TaskCounts,
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub cost_reported: Option<f64>,
    pub known_cost: Option<f64>,
    pub steps: usize,
    pub complete: bool,
    pub documentation: VerificationDocumentation,
}

impl Default for VerifyStageResult {
    fn default() -> Self {
        Self {
            findings: Vec::new(),
            dispositions: BTreeMap::new(),
            attempts: Vec::new(),
            batches: Vec::new(),
            failures: Vec::new(),
            warnings: Vec::new(),
            reused: 0,
            task_counts: TaskCounts {
                planned: 0,
                completed: 0,
                successful: 0,
                failed: 0,
            },
            usage: RunUsage::default(),
            usage_complete: true,
            cost_reported: None,
            known_cost: None,
            steps: 0,
            complete: true,
            documentation: VerificationDocumentation::default(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("verification stopped: {error}")]
pub struct VerifyStopped {
    pub error: RunError,
    pub partial: Box<VerifyStageResult>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerifyVerdict {
    pub id: String,
    pub verdict: Verdict,
    pub line: u64,
    pub reason: String,
    pub reason_source: Option<String>,
    pub evidence_claims: Option<Vec<String>>,
    pub documentation: Option<Value>,
}

pub fn skip_verify_stage(findings: &[Finding]) -> VerifyStageResult {
    let mut result = VerifyStageResult::default();
    for finding in findings {
        result.findings.push(Finding {
            verdict: Verdict::NA,
            verifier_reason: None,
            ..finding.clone()
        });
        result.dispositions.insert(
            finding.id.clone(),
            no_verdict(
                VerifySource::Disabled,
                VerifyKind::NotApplicable,
                None,
                true,
            ),
        );
    }
    result
}

pub fn assess_verdict(finding: &Finding, verdict: &VerifyVerdict) -> Option<Finding> {
    let end = finding.end_line.map(|old| {
        old.checked_sub(finding.line)
            .and_then(|offset| verdict.line.checked_add(offset))
    });
    let end_line = match end {
        Some(Some(line)) => Some(line),
        Some(None) => return None,
        None => None,
    };
    Some(Finding {
        line: verdict.line,
        end_line,
        verdict: verdict.verdict,
        verifier_reason: Some(verdict.reason.clone()),
        severity: if verdict.verdict == Verdict::Unsure && finding.severity >= Severity::Medium {
            Severity::Low
        } else {
            finding.severity
        },
        ..finding.clone()
    })
}

#[derive(Clone, Copy)]
enum VerifyFile {
    Text { line_count: u64 },
    Missing,
    Unavailable,
}

fn no_verdict(
    source: VerifySource,
    kind: VerifyKind,
    reason: Option<&str>,
    successful: bool,
) -> VerifyDisposition {
    VerifyDisposition {
        source,
        kind,
        reason: reason.map(str::to_owned),
        verdict: None,
        line: None,
        successful,
        cache_eligible: false,
    }
}

fn invalid_location(
    assessed: Option<&Finding>,
    verdict: &VerifyVerdict,
    file: VerifyFile,
) -> Option<&'static str> {
    match file {
        VerifyFile::Missing => Some("invalid verifier location: missing file"),
        VerifyFile::Text { line_count } if verdict.line > line_count => {
            Some("invalid verifier location: line beyond EOF")
        }
        VerifyFile::Text { line_count }
            if assessed.is_none_or(|f| f.end_line.is_some_and(|end| end > line_count)) =>
        {
            Some("invalid verifier location: end_line beyond EOF")
        }
        _ => None,
    }
}

fn apply_location(
    result: &mut VerifyStageResult,
    finding: &Finding,
    verdict: &VerifyVerdict,
    file: VerifyFile,
    source: VerifySource,
) -> Option<Finding> {
    let assessed = assess_verdict(finding, verdict);
    if matches!(file, VerifyFile::Unavailable) {
        let reason = "verifier source read failed: source unavailable";
        result.findings.push(finding.clone());
        result.dispositions.insert(
            finding.id.clone(),
            no_verdict(source, VerifyKind::Failure, Some(reason), false),
        );
        result.failures.push(VerifyFailure {
            ids: vec![finding.id.clone()],
            message: reason.into(),
        });
        return None;
    }
    if let Some(reason) = invalid_location(assessed.as_ref(), verdict, file) {
        result.dispositions.insert(
            finding.id.clone(),
            no_verdict(source, VerifyKind::Invalid, Some(reason), true),
        );
        return None;
    }
    let assessed = assessed?;
    let kind = match verdict.verdict {
        Verdict::Real => VerifyKind::Real,
        Verdict::False => VerifyKind::False,
        Verdict::Unsure => VerifyKind::Unsure,
        Verdict::NA => return None,
    };
    if verdict.verdict != Verdict::False {
        result.findings.push(assessed.clone());
    }
    result.dispositions.insert(
        finding.id.clone(),
        VerifyDisposition {
            source,
            kind,
            verdict: Some(verdict.verdict),
            reason: Some(verdict.reason.clone()),
            line: Some(verdict.line),
            successful: true,
            cache_eligible: true,
        },
    );
    Some(assessed)
}

struct PendingFinding {
    finding: Finding,
    location: VerifyFile,
    memo: Option<VerdictMemoEntry>,
    decision_row: Option<String>,
}

pub fn line_text_hash(line: &str) -> String {
    let mut normalized = String::new();
    let mut previous_space = false;
    for ch in line.replace("\r\n", "\n").chars() {
        let space = matches!(ch, ' ' | '\t');
        if !space || !previous_space {
            normalized.push(if space { ' ' } else { ch });
        }
        previous_space = space;
    }
    sha256(normalized.trim_matches(js_whitespace))
}

fn fingerprint(repo: &str, finding: &Finding, line: &str) -> Option<String> {
    finding_fingerprint(FingerprintInput {
        repo,
        file: &finding.file,
        rule_id: finding.rule_id.as_deref(),
        kind: kind_name(finding),
        line_text: line,
    })
    .ok()
}

use super::documentation::documentation_policy_digest;

pub(crate) fn docs_records<'a>(
    documentation: Option<&'a DocumentationInventoryResult>,
    id: &str,
) -> Vec<&'a DocumentationCandidateRecord> {
    documentation
        .into_iter()
        .flat_map(|inv| &inv.candidates)
        .filter(|row| row.canonical_finding_id == id)
        .collect()
}

fn memo_entry(
    finding: &Finding,
    line: &str,
    context: &VerifyMemoContext<'_>,
    records: &[&DocumentationCandidateRecord],
) -> Option<VerdictMemoEntry> {
    if finding
        .rule_id
        .as_deref()
        .is_some_and(|rule| rule.starts_with("docs:"))
        || records
            .iter()
            .any(|row| row.kind != DocumentationCandidateKind::RepositoryOnly)
    {
        return None;
    }
    let mut groups = records
        .iter()
        .map(|row| {
            format!(
                "{}\0{}\0{}",
                row.candidate_id,
                row.group_id,
                documentation_candidate_digest(&row.finding)
            )
        })
        .collect::<Vec<_>>();
    groups.sort_by(|a, b| js_cmp(a, b));
    let group_id = (!groups.is_empty()).then(|| groups.join("\u{1}"));
    let policy = group_id.as_ref().map(|_| documentation_policy_digest());
    Some(VerdictMemoEntry {
        key: VerdictMemoKey {
            repo: revu_core::state::normalize_repo(context.repo).ok()?,
            fingerprint: fingerprint(context.repo, finding, line)?,
            head_line_text_hash: line_text_hash(line),
            model: context.model.into(),
        },
        verdict: Verdict::NA,
        reason: String::new(),
        verified_at: String::new(),
        candidate_digest: group_id.as_ref().map(sha256),
        documentation_policy_digest: policy.clone(),
        inventory_prompt_digest: policy,
        verifier_prompt_digest: group_id.as_ref().map(|_| verifier_prompt_digest()),
        group_id,
        final_receipt_digest: None,
    })
}

fn memo_compatible(
    hit: &VerdictMemoEntry,
    entry: &VerdictMemoEntry,
    assessed: Option<&Finding>,
) -> bool {
    if hit.verdict == Verdict::NA || hit.key != entry.key {
        return false;
    }
    hit.candidate_digest == entry.candidate_digest
        && hit.group_id == entry.group_id
        && hit.documentation_policy_digest == entry.documentation_policy_digest
        && hit.inventory_prompt_digest == entry.inventory_prompt_digest
        && hit.verifier_prompt_digest == entry.verifier_prompt_digest
        && if entry.candidate_digest.is_none() {
            hit.final_receipt_digest.is_none()
        } else {
            hit.final_receipt_digest.is_some()
                && hit.final_receipt_digest == assessed.and_then(documentation_receipt_digest)
        }
}

fn memo_warn(result: &mut VerifyStageResult, message: &str) {
    if result.warnings.is_empty() {
        result.warnings.push(message.to_owned());
    }
}

/// Prose around a single fence is ignored; its rows are still fully validated.
fn verifier_rows(text: &str) -> Result<Vec<Value>, &'static str> {
    let payloads = [
        extract_json(text).ok(),
        extract_fenced_json(text, false, false),
    ];
    if payloads.iter().all(Option::is_none) {
        return Err("expected raw JSON array or exactly one json fence");
    }
    payloads
        .into_iter()
        .flatten()
        .find_map(|payload| serde_json::from_str(payload).ok())
        .ok_or("invalid verifier response schema")
}

/// Judge each finding a rejected response mentions on its own. `None` means the
/// rows for it are invalid, contradictory or point outside the reviewed file.
fn salvage_verdicts(
    text: &str,
    batch: &[PendingFinding],
    documentation: Option<&DocumentationInventoryResult>,
) -> Vec<(String, Option<VerifyVerdict>)> {
    let rows = verifier_rows(text).unwrap_or_default();
    batch
        .iter()
        .filter_map(
            |PendingFinding {
                 finding, location, ..
             }| {
                let own: Vec<_> = rows
                    .iter()
                    .filter(|row| row["id"].as_str() == Some(&finding.id))
                    .collect();
                if own.is_empty() {
                    return None;
                }
                let verdict = (own.len() == 1)
                    .then(|| {
                        parse_verifier(&json!(own).to_string(), &[finding], documentation).ok()
                    })
                    .flatten()
                    .and_then(|mut verdicts| verdicts.pop())
                    .filter(|verdict| {
                        let assessed = assess_verdict(finding, verdict);
                        invalid_location(assessed.as_ref(), verdict, *location).is_none()
                    });
                Some((finding.id.clone(), verdict))
            },
        )
        .collect()
}

pub fn parse_verifier(
    text: &str,
    batch: &[&Finding],
    documentation: Option<&DocumentationInventoryResult>,
) -> Result<Vec<VerifyVerdict>, &'static str> {
    let verdicts: Vec<VerifyVerdict> = verifier_rows(text)?
        .into_iter()
        .map(|row| {
            if ["reason_source", "evidence_claims"]
                .iter()
                .any(|key| row.get(*key).is_some_and(Value::is_null))
                || (documentation.is_some() && row.get("documentation").is_some_and(Value::is_null))
            {
                return Err("invalid verifier response schema");
            }
            serde_json::from_value(row).map_err(|_| "invalid verifier response schema")
        })
        .collect::<Result<_, _>>()?;
    let wanted: BTreeSet<_> = batch.iter().map(|f| f.id.as_str()).collect();
    let mut seen = BTreeSet::new();
    for verdict in &verdicts {
        if verdict.verdict == Verdict::NA
            || verdict.line == 0
            || verdict.reason.is_empty()
            || verdict.reason.encode_utf16().count() > 800
            || verdict
                .reason_source
                .as_deref()
                .is_some_and(|s| !matches!(s, "repository" | "documentation"))
            || verdict
                .evidence_claims
                .as_ref()
                .is_some_and(|ids| ids.len() > 3)
        {
            return Err("invalid verifier response schema");
        }
        if !wanted.contains(verdict.id.as_str()) {
            return Err("unknown verifier id");
        }
        if !seen.insert(verdict.id.as_str()) {
            return Err("duplicate verifier id");
        }
    }
    if seen != wanted {
        return Err("missing verifier id");
    }
    if let Some(documentation) = documentation {
        validate_docs(&verdicts, documentation)?;
    }
    Ok(verdicts)
}

fn doc_entries(verdict: &VerifyVerdict) -> Result<&[Value], &'static str> {
    match &verdict.documentation {
        None => Ok(&[]),
        Some(Value::Array(rows)) if rows.iter().all(Value::is_object) => Ok(rows),
        Some(row @ Value::Object(_)) => Ok(std::slice::from_ref(row)),
        _ => Err("invalid documentation assessment"),
    }
}

pub(crate) fn validate_docs(
    verdicts: &[VerifyVerdict],
    inv: &DocumentationInventoryResult,
) -> Result<(), &'static str> {
    for verdict in verdicts {
        let records = docs_records(Some(inv), &verdict.id);
        if records.is_empty() && verdict.documentation.is_some() {
            return Err("unexpected documentation assessment");
        }
        let mut seen = BTreeSet::new();
        for row in doc_entries(verdict)? {
            let Some(record) = records.iter().find(|record| {
                row["candidate_id"].as_str() == Some(&record.candidate_id)
                    && row["group_id"].as_str() == Some(&record.group_id)
            }) else {
                return Err("unlisted documentation candidate");
            };
            if !seen.insert((&record.candidate_id, &record.group_id)) {
                return Err("duplicate documentation candidate");
            }
            if record.kind == DocumentationCandidateKind::Unknown {
                continue;
            }
            if row.get("receipt_digest").is_some() {
                return Err("invalid documentation assessment fields");
            }
            let claims = row["claims"]
                .as_array()
                .ok_or("invalid documentation assessment fields")?;
            let source = row["reason_source"]
                .as_str()
                .or(verdict.reason_source.as_deref());
            let refs: Vec<&str> = if let Some(value) = row.get("evidence_claims") {
                value
                    .as_array()
                    .ok_or("documentation provenance mismatch")?
                    .iter()
                    .map(|v| v.as_str().ok_or("documentation provenance mismatch"))
                    .collect::<Result<_, _>>()?
            } else {
                verdict
                    .evidence_claims
                    .as_ref()
                    .ok_or("documentation provenance mismatch")?
                    .iter()
                    .map(String::as_str)
                    .collect()
            };
            let distinct: BTreeSet<_> = refs.iter().copied().collect();
            let expected: BTreeSet<_> = record
                .claims
                .iter()
                .map(|claim| claim.claim_id.as_str())
                .collect();
            if distinct.len() != refs.len()
                || match record.kind {
                    DocumentationCandidateKind::RepositoryOnly => {
                        source != Some("repository") || !distinct.is_empty()
                    }
                    _ => source != Some("documentation") || distinct != expected,
                }
            {
                return Err("documentation provenance mismatch");
            }
            if claims.len() != expected.len() {
                return Err("missing documentation claim");
            }
            let mut seen_claims = BTreeSet::new();
            for claim in claims {
                let id = claim["claim_id"]
                    .as_str()
                    .ok_or("foreign documentation claim")?;
                if !seen_claims.insert(id) || !expected.contains(id) {
                    return Err("foreign documentation claim");
                }
                match claim["disposition"].as_str() {
                    Some("affirmative") => {
                        let evidence = inv
                            .evidence
                            .iter()
                            .find(|e| Some(e.evidence_id.as_str()) == claim["evidence_id"].as_str())
                            .ok_or("forged documentation evidence")?;
                        let version = record
                            .claims
                            .iter()
                            .find(|claim| claim.claim_id == id)
                            .and_then(|claim| claim.resolved_version.as_deref());
                        if version != Some(&evidence.version)
                            || claim["excerpt"].as_str() != Some(&evidence.excerpt)
                            || !inv.links.iter().any(|link| {
                                link.claim_id == id && link.evidence_id == evidence.evidence_id
                            })
                        {
                            return Err("forged documentation evidence");
                        }
                    }
                    Some("negative" | "unknown")
                        if claim.get("excerpt").is_none() && claim.get("evidence_id").is_none() => {
                    }
                    _ => return Err("invalid documentation claim"),
                }
            }
        }
        if records.iter().any(|r| {
            r.kind != DocumentationCandidateKind::Unknown
                && !seen.contains(&(&r.candidate_id, &r.group_id))
        }) {
            return Err("missing documentation candidate");
        }
    }
    Ok(())
}

pub(crate) fn update_docs(
    output: &mut VerificationDocumentation,
    records: &[&DocumentationCandidateRecord],
    finding: &Finding,
    verdict: &VerifyVerdict,
) {
    let receipt = documentation_receipt_digest(finding);
    for record in records {
        let entry = doc_entries(verdict).unwrap_or_default().iter().find(|row| {
            row["candidate_id"].as_str() == Some(&record.candidate_id)
                && row["group_id"].as_str() == Some(&record.group_id)
        });
        for claim in &record.claims {
            let raw = entry
                .and_then(|e| e["claims"].as_array())
                .and_then(|claims| {
                    claims
                        .iter()
                        .find(|c| c["claim_id"].as_str() == Some(&claim.claim_id))
                });
            let result = if record.kind == DocumentationCandidateKind::Unknown {
                DocumentationDisposition::Unknown
            } else {
                match raw.and_then(|row| row["disposition"].as_str()) {
                    Some("affirmative") => {
                        let raw = raw.unwrap();
                        DocumentationDisposition::Affirmative {
                            evidence_id: raw["evidence_id"].as_str().unwrap_or_default().into(),
                            excerpt: raw["excerpt"].as_str().unwrap_or_default().into(),
                        }
                    }
                    Some("negative") => DocumentationDisposition::Negative,
                    _ => DocumentationDisposition::Unknown,
                }
            };
            output.assessments.push(DocumentationAssessment {
                claim_id: claim.claim_id.clone(),
                candidate_id: record.candidate_id.clone(),
                digest: receipt.clone().unwrap_or_default(),
                result,
            });
        }
        output.candidates.push(DocumentationCandidateRecord {
            digest: documentation_candidate_digest(finding),
            receipt_digest: receipt.clone(),
            finding: finding.clone(),
            ..(*record).clone()
        });
    }
}

fn documentation_retry_diagnostic(
    error: &str,
    batch: &[&Finding],
    inv: Option<&DocumentationInventoryResult>,
) -> String {
    let Some(inv) = inv else {
        return pack::bounded(error, 800);
    };
    let roster = inv
        .candidates
        .iter()
        .filter(|row| batch.iter().any(|f| f.id == row.canonical_finding_id))
        .take(5)
        .map(|row| {
            let base = format!(
                "{}: {}/{}",
                row.canonical_finding_id, row.candidate_id, row.group_id
            );
            if row.kind == DocumentationCandidateKind::Unknown {
                return format!("{base} host-owned");
            }
            let ids = row
                .claims
                .iter()
                .take(3)
                .map(|claim| claim.claim_id.as_str())
                .collect::<Vec<_>>()
                .join(",");
            if ids.is_empty() {
                base
            } else {
                format!("{base} claims={ids}")
            }
        })
        .collect::<Vec<_>>()
        .join("; ");
    let diagnostic = format!("{error}; required host-owned roster: {roster}");
    let suffix = "… truncated; reference original roster";
    if diagnostic.encode_utf16().count() <= 800 {
        diagnostic
    } else {
        format!(
            "{}{suffix}",
            utf16_prefix(&diagnostic, 800 - suffix.encode_utf16().count())
        )
    }
}

fn render_verify_prompt(
    input: &ReviewInput,
    batch: &[&Finding],
    options: &VerifyOptions<'_>,
) -> String {
    let findings = batch.iter().map(|f| {
        let mut row = json!({"id":f.id,"source":f.source,"severity":f.severity,"file":f.file,"line":f.line});
        if let Some(end) = f.end_line { row["end_line"] = json!(end); }
        if let Some(rule) = &f.rule_id { row["rule_id"] = json!(rule); }
        row["title"] = json!(f.title); row["body"] = json!(pack::bounded(&f.body,800));
        if let Some(suggestion) = f.suggestion.as_deref().filter(|s|!s.is_empty()) { row["suggestion"] = json!(pack::bounded(suggestion,800)); }
        if let Some(seen) = &f.seen_in { row["seen_in"] = json!(seen); }
        row
    }).collect::<Vec<_>>();
    let documentation =
        documentation_prompt(options.documentation, |id| batch.iter().any(|f| f.id == id));
    pack::fill_input_pack_template(
        prompts::VERIFY_BATCH,
        &[
            ("repo", &input.repo),
            ("head_sha", &input.head_sha),
            ("learnings", &pack::render_learnings(options.learnings)),
            (
                "tool_hints",
                &pack::bounded(
                    options
                        .tool_hints
                        .unwrap_or("Use only read-only tools listed by the active provider."),
                    800,
                ),
            ),
            (
                "static_findings",
                "Static/risk findings are verified outside this stage.",
            ),
            (
                "findings_json",
                &serde_json::to_string_pretty(&findings).unwrap(),
            ),
            ("documentation_json", &documentation),
        ],
    )
    .expect("embedded verifier template")
}

pub(crate) fn documentation_prompt(
    inventory: Option<&DocumentationInventoryResult>,
    includes: impl Fn(&str) -> bool,
) -> String {
    let mut documentation = Vec::new();
    if let Some(inv) = inventory {
        for record in &inv.candidates {
            if !includes(&record.canonical_finding_id) {
                continue;
            }
            let links: Vec<_> = inv
                .links
                .iter()
                .filter(|l| record.claims.iter().any(|c| c.claim_id == l.claim_id))
                .collect();
            let mut row = json!({"id":record.canonical_finding_id,"canonical_finding_id":record.canonical_finding_id,"candidate_id":record.candidate_id,"group_id":record.group_id,"classification":record.kind});
            if record.kind == DocumentationCandidateKind::Unknown {
                row["assessment"] = json!("host-owned");
            }
            row["complete"] = json!(record.complete);
            row["suppression_reason"] = json!(record.suppression_reason);
            row["claims"]=json!(record.claims.iter().map(|c|json!({"claim_id":c.claim_id,"assertion":c.assertion,"resolved_version":c.resolved_version,"retrieval":c.retrieval})).collect::<Vec<_>>());
            row["evidence"]=json!(inv.evidence.iter().filter(|e|links.iter().any(|l|l.evidence_id==e.evidence_id)).map(|e|json!({"evidence_id":e.evidence_id,"excerpt":e.excerpt,"version":e.version})).collect::<Vec<_>>());
            row["links"] = json!(links);
            documentation.push(row);
        }
    }
    serde_json::to_string_pretty(&documentation).expect("JSON documentation projection")
}

struct BatchResult {
    attempts: Vec<VerifyAttempt>,
    verdicts: Result<Vec<VerifyVerdict>, (VerifyKind, String)>,
    /// Rows from rejected responses, newest first. Used only on failure.
    salvaged: Vec<(String, Option<VerifyVerdict>)>,
    terminal: Option<RunError>,
    interrupted: bool,
}

async fn verify_batch(
    input: &ReviewInput,
    batch: &[PendingFinding],
    runner: &mut dyn Runner,
    options: &VerifyOptions<'_>,
    cancel: &CancellationToken,
) -> BatchResult {
    let findings = batch.iter().map(|row| &row.finding).collect::<Vec<_>>();
    let ids = findings.iter().map(|f| f.id.as_str()).collect::<Vec<_>>();
    let task_id = verify_task_id(options.model, &ids);
    let mut result = BatchResult {
        attempts: Vec::new(),
        verdicts: Err((VerifyKind::Failure, "aborted".into())),
        salvaged: Vec::new(),
        terminal: None,
        interrupted: false,
    };
    let mut prompt = render_verify_prompt(input, &findings, options);
    for ordinal in 1..=2 {
        if cancel.is_cancelled() {
            result.interrupted = true;
            break;
        }
        let call = runner
            .run(RunOptions {
                model: options.model,
                agent: "verifier",
                prompt: &prompt,
                max_turns: None,
                tool_budget: None,
                timeout: options.timeout,
                finalize_on_limit: true,
                transport_retries: true,
                telemetry: None,
                write_scope: None,
                cache_key: None,
                variant: None,
                cancel,
            })
            .await;
        match call {
            Ok(run) if cancel.is_cancelled() => {
                result.attempts.push(VerifyAttempt {
                    task_id: task_id.clone(),
                    ordinal,
                    meta: run.meta,
                    accepted: false,
                    interrupted: true,
                });
                result.interrupted = true;
                break;
            }
            Ok(run) => {
                let parsed = parse_verifier(&run.text, &findings, options.documentation);
                result.attempts.push(VerifyAttempt {
                    task_id: task_id.clone(),
                    ordinal,
                    meta: run.meta,
                    accepted: parsed.is_ok(),
                    interrupted: false,
                });
                match parsed {
                    Ok(rows) => {
                        result.verdicts = Ok(rows);
                        break;
                    }
                    Err(error) => {
                        let rows = salvage_verdicts(&run.text, batch, options.documentation);
                        result.salvaged.splice(0..0, rows);
                        result.verdicts = Err((
                            if error == "missing verifier id" {
                                VerifyKind::Missing
                            } else {
                                VerifyKind::Invalid
                            },
                            error.to_owned(),
                        ));
                        if ordinal == 1 {
                            let diagnostic = documentation_retry_diagnostic(
                                error,
                                &findings,
                                options.documentation,
                            );
                            prompt.push_str("\n\n");
                            prompt.push_str(&pack::fill_repair_template(
                                prompts::VERIFY_RETRY,
                                &diagnostic,
                                &pack::bounded(&run.text, 800),
                            ));
                        }
                    }
                }
            }
            Err(error) => {
                let terminal = error.kind.is_terminal();
                let mut meta = *error.meta;
                meta.usage_complete = false;
                result.interrupted = cancel.is_cancelled() || terminal;
                result.attempts.push(VerifyAttempt {
                    task_id: task_id.clone(),
                    ordinal,
                    meta,
                    accepted: false,
                    interrupted: result.interrupted,
                });
                result.verdicts = Err((
                    VerifyKind::Failure,
                    pack::bounded(&error.kind.to_string(), 800),
                ));
                if terminal {
                    result.terminal = Some(error.kind);
                    cancel.cancel();
                }
                break;
            }
        }
    }
    result
}

/// The runner's exclusive borrow is per session. Hosts can pass four frozen
/// runner sessions for reference parallelism; passing one runs sequentially.
pub async fn run_verify_stage(
    input: &ReviewInput,
    findings: &[Finding],
    runners: &mut [&mut dyn Runner],
    options: &VerifyOptions<'_>,
) -> Result<VerifyStageResult, VerifyStopped> {
    if !options.enabled {
        return Ok(skip_verify_stage(findings));
    }
    let mut result = VerifyStageResult::default();
    if findings.is_empty() {
        return Ok(result);
    }
    if options.cancel.is_cancelled() {
        result.complete = false;
        return Err(VerifyStopped {
            error: RunError::Aborted,
            partial: Box::new(result),
        });
    }
    let mut by_path = BTreeMap::<&str, Vec<usize>>::new();
    for (index, finding) in findings.iter().enumerate() {
        if finding.line > 0 && safe_source_path(&finding.file) {
            by_path.entry(&finding.file).or_default().push(index);
        }
    }
    let mut prepared: Vec<_> = (0..findings.len()).map(|_| None).collect();
    for (path, indices) in by_path {
        if options.cancel.is_cancelled() {
            break;
        }
        // Consume only this file's text. Pending candidates retain the EOF
        // bound captured here, so relocated verdicts need no later reread.
        let source = read_checkout_source(Path::new(&input.cwd), path, REVIEWED_SOURCE_BYTES);
        let (location, text) = match source {
            CheckoutSource::Text(text) => {
                let text = text.replace("\r\n", "\n").replace('\r', "\n");
                let line_count = text.split_terminator('\n').count() as u64;
                (VerifyFile::Text { line_count }, text)
            }
            CheckoutSource::Missing => (VerifyFile::Missing, String::new()),
            CheckoutSource::Unavailable => (VerifyFile::Unavailable, String::new()),
        };
        let mut indices = indices;
        indices.sort_unstable_by_key(|&index| findings[index].line);
        let mut lines = text.split_terminator('\n');
        let mut previous = 0;
        let mut line = None;
        for index in indices {
            if options.cancel.is_cancelled() {
                break;
            }
            let original = &findings[index];
            if original.line != previous {
                line = usize::try_from(original.line - previous - 1)
                    .ok()
                    .and_then(|skip| lines.nth(skip));
                previous = original.line;
            }
            let generated = if original.fingerprint.is_none() {
                line.and_then(|text| {
                    fingerprint(
                        options
                            .memo
                            .as_ref()
                            .map_or(input.repo.as_str(), |memo| memo.repo),
                        original,
                        text,
                    )
                })
            } else {
                None
            };
            let memo = options.memo.as_ref().and_then(|context| {
                memo_entry(
                    original,
                    line?,
                    context,
                    &docs_records(options.documentation, &original.id),
                )
            });
            prepared[index] = Some((location, line.is_some(), generated, memo));
        }
    }
    let mut pending = Vec::new();
    let decision_cancel = DecisionCancellation::default();
    for (original, source) in findings.iter().zip(prepared) {
        if options.cancel.is_cancelled() {
            result.complete = false;
            return Err(VerifyStopped {
                error: RunError::Aborted,
                partial: Box::new(result),
            });
        }
        let Some((location, has_line, generated, memo)) = source else {
            result.dispositions.insert(
                original.id.clone(),
                no_verdict(
                    VerifySource::FailOpen,
                    VerifyKind::Invalid,
                    Some("invalid verifier location: unsafe candidate path or line"),
                    true,
                ),
            );
            continue;
        };
        let mut finding = original.clone();
        if finding.fingerprint.is_none() {
            finding.fingerprint = generated;
        }
        let records = docs_records(options.documentation, &finding.id);
        if let (Some(entry), Some(context)) = (&memo, &options.memo) {
            match context.store.lookup(&entry.key) {
                Ok(Some(hit)) => {
                    let verdict = VerifyVerdict {
                        id: finding.id.clone(),
                        verdict: hit.verdict,
                        line: finding.line,
                        reason: hit.reason.clone(),
                        reason_source: None,
                        evidence_claims: None,
                        documentation: None,
                    };
                    let assessed = assess_verdict(&finding, &verdict);
                    if memo_compatible(&hit, entry, assessed.as_ref()) {
                        if let Some(accepted) = apply_location(
                            &mut result,
                            &finding,
                            &verdict,
                            location,
                            VerifySource::Memo,
                        ) {
                            result.reused += 1;
                            update_docs(&mut result.documentation, &records, &accepted, &verdict);
                        }
                        continue;
                    }
                }
                Ok(None) => (),
                Err(_) => memo_warn(&mut result, "verifier memo lookup failed open"),
            }
        }
        let mut decision_row = None;
        if let Some(coordinator) = options.decision
            && has_line
            && records.is_empty()
            && !finding
                .rule_id
                .as_deref()
                .is_some_and(|r| r.starts_with("docs:"))
            && !finding.fingerprint.as_ref().is_some_and(|fp| {
                options
                    .open_posted_fingerprints
                    .is_some_and(|set| set.contains(fp))
            })
            && let Some(lines) = prefilter_hunk_lines(&input.hunks, &finding)
        {
            let subject = finding
                .fingerprint
                .clone()
                .unwrap_or_else(|| format!("{}:{}:{}", finding.file, finding.line, finding.id));
            let state = json!({"path":finding.file,"title":finding.title,"severity":finding.severity,"rule_id":finding.rule_id,"fingerprint":finding.fingerprint,"body":utf16_prefix(&finding.body,400),"hunk_lines":lines});
            let id = DecisionQuestionId::VerifyPrefilter;
            let observation = tokio::select! { biased; _=options.cancel.cancelled()=>{decision_cancel.cancel(); result.complete=false; return Err(VerifyStopped {error:RunError::Aborted,partial:Box::new(result)});}, value=coordinator.ask(id,&subject,state.as_object().unwrap(),&decision_cancel)=>value };
            decision_row = observation.row_id;
            if matches!(finding.severity, Severity::Medium | Severity::Low)
                && matches!(observation.answer,Some(DecisionAnswer::Noul{p_true}) if p_true<=coordinator.threshold(id))
            {
                coordinator.mark_used(decision_row.as_deref());
                result.dispositions.insert(
                    finding.id.clone(),
                    VerifyDisposition {
                        verdict: Some(Verdict::False),
                        ..no_verdict(
                            VerifySource::Decision,
                            VerifyKind::False,
                            Some("decision model"),
                            true,
                        )
                    },
                );
                continue;
            }
        }
        pending.push(PendingFinding {
            finding,
            location,
            memo,
            decision_row,
        });
    }
    let batches: Vec<_> = pending.chunks(VERIFY_BATCH_SIZE).collect();
    result.task_counts.planned = batches.len() as u64;
    let parallel = options
        .max_parallel
        .unwrap_or(VERIFY_PARALLELISM)
        .max(1)
        .min(runners.len());
    if parallel == 0 && !batches.is_empty() {
        result.complete = false;
        return Err(VerifyStopped {
            error: RunError::Authority,
            partial: Box::new(result),
        });
    }
    let cancel = options.cancel.child_token();
    for group in batches.chunks(parallel.max(1)) {
        if cancel.is_cancelled() {
            result.complete = false;
            return Err(VerifyStopped {
                error: RunError::Aborted,
                partial: Box::new(result),
            });
        }
        let mut jobs = group
            .iter()
            .zip(runners.iter_mut())
            .map(|(batch, runner)| {
                Some(Box::pin(verify_batch(
                    input, batch, *runner, options, &cancel,
                )))
            })
            .collect::<Vec<_>>();
        let mut rows: Vec<Option<BatchResult>> = (0..jobs.len()).map(|_| None).collect();
        poll_fn(|cx| {
            for (job, row) in jobs.iter_mut().zip(&mut rows) {
                if let Some(future) = job
                    && let Poll::Ready(value) = future.as_mut().poll(cx)
                {
                    *row = Some(value);
                    *job = None;
                }
            }
            if jobs.iter().all(Option::is_none) {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await;
        drop(jobs);
        let mut terminal = None;
        for (batch, row) in group.iter().zip(rows.into_iter().flatten()) {
            let first_attempt = result.attempts.len();
            let first_finding = result.findings.len();
            let own_terminal = row
                .terminal
                .as_ref()
                .is_some_and(|error| !error.is_aborted());
            if let Some(error) = row.terminal
                && terminal.as_ref().is_none_or(RunError::is_aborted)
            {
                terminal = Some(error);
            }
            let started = !row.attempts.is_empty();
            for attempt in row.attempts {
                account_attempt(&mut result, attempt);
            }
            if row.interrupted {
                result.complete = false;
                if !started {
                    continue;
                }
                result.usage_complete = false;
                if own_terminal {
                    result.task_counts.completed += 1;
                    result.task_counts.failed += 1;
                }
                let message = if own_terminal {
                    "verifier terminal failure"
                } else {
                    "verifier interrupted"
                };
                result.failures.push(VerifyFailure {
                    ids: batch.iter().map(|entry| entry.finding.id.clone()).collect(),
                    message: message.into(),
                });
                for entry in *batch {
                    result.dispositions.insert(
                        entry.finding.id.clone(),
                        no_verdict(
                            VerifySource::FailOpen,
                            VerifyKind::Failure,
                            Some(message),
                            false,
                        ),
                    );
                }
                continue;
            }
            result.task_counts.completed += 1;
            let before = result.failures.len();
            let (verdicts, failure) = match row.verdicts {
                Ok(verdicts) => {
                    let rows = verdicts.into_iter().map(|v| (v.id.clone(), Some(v)));
                    (rows.collect(), None)
                }
                Err(failure) => (row.salvaged, Some(failure)),
            };
            // The newest answer that mentions a finding decides it, so a repair
            // that contradicts itself never revives the verdict it replaced.
            let mut by_id = BTreeMap::new();
            for (id, verdict) in verdicts {
                by_id.entry(id).or_insert(verdict);
            }
            let mut unresolved = Vec::new();
            for entry in *batch {
                let finding = &entry.finding;
                let Some(Some(verdict)) = by_id.get(&finding.id) else {
                    let (kind, message) = failure
                        .as_ref()
                        .expect("an accepted response covers every finding");
                    result.findings.push(finding.clone());
                    result.dispositions.insert(
                        finding.id.clone(),
                        no_verdict(VerifySource::FailOpen, *kind, Some(message), false),
                    );
                    unresolved.push(finding.id.clone());
                    continue;
                };
                if let Some(accepted) = apply_location(
                    &mut result,
                    finding,
                    verdict,
                    entry.location,
                    VerifySource::Runner,
                ) {
                    update_docs(
                        &mut result.documentation,
                        &docs_records(options.documentation, &finding.id),
                        &accepted,
                        verdict,
                    );
                    if let Some(coordinator) = options.decision {
                        match verdict.verdict {
                            Verdict::Real => {
                                coordinator.label(entry.decision_row.as_deref(), "real", "verifier")
                            }
                            Verdict::False => coordinator.label(
                                entry.decision_row.as_deref(),
                                "false",
                                "verifier",
                            ),
                            _ => (),
                        }
                    }
                    if verdict.line == finding.line
                        && let (Some(mut memo), Some(context)) = (entry.memo.clone(), &options.memo)
                    {
                        memo.verdict = verdict.verdict;
                        memo.reason = verdict.reason.clone();
                        memo.verified_at =
                            chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
                                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                        if memo.candidate_digest.is_some() {
                            memo.final_receipt_digest = documentation_receipt_digest(&accepted);
                        }
                        if context.store.store(&memo).is_err() {
                            memo_warn(&mut result, "verifier memo store failed open");
                        }
                    }
                }
            }
            // Two rejected responses can still resolve every finding between them.
            if let Some((_, message)) = failure.filter(|_| !unresolved.is_empty()) {
                result.failures.push(VerifyFailure {
                    ids: unresolved,
                    message,
                });
            }
            let failed = result.failures.len() != before;
            result.batches.push(VerifyBatchProgress {
                attempts: first_attempt..result.attempts.len(),
                findings: result.findings.len() - first_finding,
                failed,
            });
            if !failed {
                result.task_counts.successful += 1;
            } else {
                result.task_counts.failed += 1;
                result.complete = false;
            }
        }
        if let Some(error) =
            terminal.or_else(|| options.cancel.is_cancelled().then_some(RunError::Aborted))
        {
            result.complete = false;
            return Err(VerifyStopped {
                error,
                partial: Box::new(result),
            });
        }
    }
    result.complete &= result.failures.is_empty();
    Ok(result)
}

pub(crate) fn task_events<'a>(
    result: &'a VerifyStageResult,
    model: &'a str,
    prices: &'a revu_core::cost::Prices,
) -> impl Iterator<Item = Value> + 'a {
    result.batches.iter().enumerate().map(move |(index, batch)| {
        let attempts = &result.attempts[batch.attempts.clone()];
        let mut accounting = super::accounting::StageAccounting::default();
        for attempt in attempts { accounting.record(&attempt.meta, attempt.interrupted); }
        accounting.usage.first_turn_cache_read = attempts.first().and_then(|attempt| attempt.meta.usage.first_turn_cache_read);
        let mut event = json!({"type":"task.completed","reviewer":"verifier","chunk":index+1,"sample":1,
            "duration_ms":0,"findings_n":batch.findings,"completed":index+1,"total":result.task_counts.planned,
            "usage":accounting.usage,"tokens_est":accounting.tokens_est,"remaining_est_ms":0});
        if attempts.iter().all(|attempt| attempt.meta.cache_read_complete != Some(false)) {
            event["cached_input_tokens"] = json!(accounting.usage.cache_read);
        }
        if batch.failed && let Some(attempt) = attempts.last() {
            event["task_id"] = json!(attempt.task_id);
            event["model"] = json!(model);
            event["failed"] = json!(true);
            event["failure"] = json!({"stage":"verify","task_id":attempt.task_id,"model":model,
                "reason_code":if attempt.interrupted { "runner_error" } else { "invalid_assessment" }});
        }
        crate::pipeline::observed_cost::stage_cost(event.as_object_mut().unwrap(), accounting.cost_input("verifier", model), prices);
        event
    })
}

fn account_attempt(result: &mut VerifyStageResult, attempt: VerifyAttempt) {
    let meta = &attempt.meta;
    if result.attempts.is_empty() {
        result.usage.first_turn_cache_read = meta.usage.first_turn_cache_read;
    }
    add_usage(&mut result.usage, &meta.usage);
    result.steps += meta.steps;
    result.usage_complete &= meta.usage_complete && !attempt.interrupted;
    result.known_cost = match (result.known_cost, meta.cost_reported) {
        (Some(a), Some(b)) => Some(a + b),
        (a, b) => a.or(b),
    };
    let all_reported = result.attempts.is_empty() || result.cost_reported.is_some();
    result.cost_reported = if all_reported && meta.cost_reported.is_some() {
        result.known_cost
    } else {
        None
    };
    result.attempts.push(attempt);
}
