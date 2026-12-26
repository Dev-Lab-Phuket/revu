//! Classify historical findings against pinned revisions before applying effects.

mod effects;
#[cfg(test)]
mod retention_tests;
pub use effects::apply_effects;
pub(crate) use effects::apply_guarded_effects;

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::LazyLock,
    time::Duration,
};

use revu_core::types::{Finding, Severity, Verdict as FindingVerdict};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    diff::map::{
        LineMapResult, LineMapStatus, MapStatus, MappedLine, map_blob_to_blob, map_old_to_new,
    },
    feedback::finding::{FeedbackState, finding_from_thread},
    input::{
        git::{Git, GitOptions, is_git_object_id},
        pack::fill_input_pack_template,
        reviewed_source::list_git_tree_blobs,
    },
    memory::retention::OutcomeText,
    output::{
        documentation::DocumentationInventoryResult,
        github::{ACK_MARKER, strip_agent_prompt},
    },
    runner::contracts::{RunError, RunMeta, RunOptions, Runner},
    state::db::{fixcheck::PendingEffect, transactions::FindingRecord},
    vcs::{ExcerptStatus, Gh, OriginalRef, PrRef, ReviewThread, ThreadComment},
};

use super::{
    documentation::{InventoryContributor, apply_verifier_documentation, qualify_documentation},
    verify::{self, VerifyDisposition, VerifyKind, VerifySource, VerifyStageResult, VerifyVerdict},
};

const BATCH_SIZE: usize = 5;
const PROMPT: &str = include_str!("../../../../prompts/verify-fix.md");

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Moved,
    Unchanged,
    Fixed,
    StillPresent,
    Unsure,
    Skipped,
}

#[derive(Serialize)]
pub struct Decision {
    pub fingerprint: String,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip)]
    snapshot: FindingRecord,
    #[serde(skip)]
    blob: Option<String>,
    #[serde(skip)]
    thread_id: Option<String>,
    #[serde(skip)]
    verified_fixed: Option<OutcomeText>,
    #[serde(skip)]
    retention: Option<FixedReceipt>,
}

impl Decision {
    fn for_finding(snapshot: FindingRecord) -> Self {
        Self {
            fingerprint: snapshot.fingerprint.clone(),
            file: Some(
                snapshot
                    .current_path
                    .as_deref()
                    .unwrap_or(&snapshot.file)
                    .into(),
            ),
            line: u64::try_from(snapshot.current_line.unwrap_or(snapshot.line))
                .ok()
                .filter(|&n| n > 0),
            snapshot,
            status: Status::Unsure,
            reason: None,
            blob: None,
            thread_id: None,
            verified_fixed: None,
            retention: None,
        }
    }

    fn set(&mut self, status: Status, reason: impl Into<String>) {
        self.status = status;
        self.reason = Some(reason.into());
    }
}

/// A verifier-backed fixed decision with a committed guarded effect. Mapping
/// deletion and replay of legacy pending effects cannot mint this receipt.
pub(crate) struct FixedReceipt {
    pub head: String,
    pub run_id: String,
    pub repo: String,
    pub pr: i64,
    pub fingerprint: String,
    pub revision: i64,
    pub file: String,
    pub line: u64,
    pub rule_id: Option<String>,
    pub text: OutcomeText,
    pub thread_id: String,
    /// The thread's comments when the fix was acknowledged.
    pub seen: Vec<ThreadComment>,
    pub expected_bot: Option<String>,
    pub acknowledgement: String,
}

impl FixedReceipt {
    /// The thread is still resolved, Revu's acknowledgement is present,
    /// and every other comment is unchanged.
    pub(crate) fn undisputed(&self, threads: &[ReviewThread]) -> bool {
        // Listings report each thread ID once.
        let Some(thread) = threads.iter().find(|thread| thread.id == self.thread_id) else {
            return false;
        };
        let is_acknowledgement = |comment: &ThreadComment| {
            !comment.may_be_clipped()
                && trusted(comment, self.expected_bot.as_deref())
                && comment.body.trim() == self.acknowledgement.trim()
        };
        thread.fingerprint.as_deref() == Some(&self.fingerprint)
            && thread.resolved
            && thread.comments.iter().any(is_acknowledgement)
            && thread.comments.iter().all(|comment| {
                // An edit past the cut would not show in a clipped body.
                is_acknowledgement(comment)
                    || (!comment.may_be_clipped() && self.seen.contains(comment))
            })
    }
}

pub struct FixCheckInput<'a> {
    pub provider: &'a Gh,
    pub reference: &'a PrRef,
    pub git: &'a Git,
    pub checkout: &'a Path,
    pub old: &'a str,
    pub head: &'a str,
    pub head_blobs: Option<&'a BTreeMap<String, String>>,
    pub fresh: bool,
    pub expected_bot: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}

#[derive(Default)]
pub struct PreparedFixCheck {
    decisions: Vec<Decision>,
    candidates: Vec<Candidate>,
    pub diagnostics: Vec<String>,
    pub incomplete_threads: bool,
}

impl PreparedFixCheck {
    pub fn planned(&self) -> usize {
        self.candidates.len().div_ceil(BATCH_SIZE)
    }

    pub(crate) fn contributors(&self) -> Vec<InventoryContributor> {
        self.candidates
            .iter()
            .map(|candidate| {
                let finding = &candidate.finding;
                InventoryContributor {
                    task_id: format!("fix:{}", finding.id),
                    raw_id: Some(finding.id.clone()),
                    canonical_finding_id: Some(finding.id.clone()),
                    finding: finding.clone(),
                    canonical_finding: Some(finding.clone()),
                    ineligible: false,
                }
            })
            .collect()
    }

    pub(crate) fn locations(&self) -> Vec<super::delta::FixLocation<'_>> {
        self.candidates
            .iter()
            .filter_map(|candidate| {
                Some(super::delta::FixLocation {
                    new_path: candidate.decision.file.as_deref()?,
                    next_start: candidate.start,
                    next_end: candidate.end,
                })
            })
            .collect()
    }
}

struct Candidate {
    decision: Decision,
    finding: Finding,
    prompt: Value,
    start: u64,
    end: u64,
}

#[derive(Default)]
pub struct FixCheckResult {
    pub decisions: Vec<Decision>,
    pub diagnostics: Vec<String>,
    pub attempts: Vec<RunMeta>,
    pub planned: usize,
    pub completed: usize,
    pub successful: usize,
    pub incomplete_threads: bool,
    pub stopped: Option<RunError>,
    pub documentation: Option<DocumentationInventoryResult>,
}

impl FixCheckResult {
    pub(crate) fn fixed_retention_receipts(&self) -> impl Iterator<Item = &FixedReceipt> {
        self.decisions
            .iter()
            .filter(|decision| decision.status == Status::Fixed)
            .filter_map(|decision| decision.retention.as_ref())
    }
}

pub async fn prepare(
    input: &FixCheckInput<'_>,
    open: Vec<FindingRecord>,
) -> Result<PreparedFixCheck, RunError> {
    check_cancel(input)?;
    let mut prepared = PreparedFixCheck::default();
    if open.is_empty() {
        return Ok(prepared);
    }
    let listing = tokio::select! {
        _ = input.cancel.cancelled() => return Err(RunError::Aborted),
        listing = input.provider.list_threads(input.reference) => listing,
    };
    let (threads, incomplete) = match listing {
        Ok(listing) => (listing.threads, listing.status != "ok"),
        Err(_) => {
            prepared
                .diagnostics
                .push("fix-check preparation failed: thread listing unavailable".into());
            (Vec::new(), true)
        }
    };
    prepared.incomplete_threads = incomplete;
    let mut mappings = Mappings::default();
    for finding in open {
        check_cancel(input)?;
        let mut decision = Decision::for_finding(finding);
        let mut matches = threads
            .iter()
            .filter(|thread| correlated(thread, &decision.snapshot, input.expected_bot));
        let thread = matches.next().filter(|_| matches.next().is_none());
        if let Some(candidate) =
            classify(input, &mut mappings, &mut decision, thread, incomplete).await?
        {
            prepared.candidates.push(Candidate {
                decision,
                prompt: candidate.0,
                start: candidate.1,
                end: candidate.2,
                finding: candidate.3,
            });
        } else {
            prepared.decisions.push(decision);
        }
    }
    Ok(prepared)
}

#[derive(Default)]
struct Mappings {
    head_blobs: BTreeMap<String, Option<String>>,
    blobs: BTreeMap<(String, String), LineMapResult>,
    commits: BTreeMap<(String, String), LineMapResult>,
}

async fn classify(
    input: &FixCheckInput<'_>,
    mappings: &mut Mappings,
    decision: &mut Decision,
    thread: Option<&ReviewThread>,
    incomplete: bool,
) -> Result<Option<(Value, u64, u64, Finding)>, RunError> {
    let Some(thread) = thread else {
        decision.set(
            Status::Skipped,
            if incomplete {
                "thread status unavailable"
            } else {
                "no correlated thread found by fingerprint"
            },
        );
        return Ok(None);
    };
    decision.thread_id = Some(thread.id.clone());
    if human_newer(thread, input.head, input.expected_bot) {
        decision.set(Status::Skipped, "human reply pending feedback sync");
        return Ok(None);
    }
    let pending = decision
        .snapshot
        .fix_pending_effect
        .as_deref()
        .and_then(PendingEffect::parse);
    let current = pending.filter(|effect| effect_head(*effect) == input.head);
    if thread.resolved
        && !(matches!(current, Some(PendingEffect::FixedResolve(_)))
            || matches!(current, Some(PendingEffect::FixedReply(_)))
                && trusted_ack(thread, input.head, input.expected_bot))
    {
        decision.set(Status::Skipped, "thread already resolved");
        return Ok(None);
    }
    if pending.is_some() && current.is_none() {
        decision.set(
            Status::Skipped,
            "stale pending effect; verification deferred",
        );
        return Ok(None);
    }
    match current {
        Some(PendingEffect::FixedReply(_) | PendingEffect::FixedResolve(_)) => {
            decision.set(Status::Fixed, "resuming pending fixed effect");
            return Ok(None);
        }
        Some(PendingEffect::StillPresentReply(_)) => {
            decision.set(Status::StillPresent, "resuming pending still-present reply");
            return Ok(None);
        }
        _ => {}
    }
    let path = decision.file.clone().unwrap_or_default();
    let Some(line) = decision.line else {
        decision.set(Status::Unsure, "diff mapping unavailable");
        return Ok(None);
    };
    let old_sha = decision
        .snapshot
        .current_sha
        .as_deref()
        .unwrap_or(input.old);
    let old_blob = decision
        .snapshot
        .current_blob
        .as_deref()
        .filter(|sha| is_git_object_id(sha));
    let head_blob = input
        .head_blobs
        .and_then(|blobs| blobs.get(&path).cloned())
        .or_else(|| {
            old_blob?;
            mappings
                .head_blobs
                .entry(path.clone())
                .or_insert_with(|| {
                    let mut blobs = list_git_tree_blobs(
                        input.git,
                        input.checkout,
                        input.head,
                        &BTreeSet::from([path.clone()]),
                        GitOptions {
                            timeout: Some(Duration::from_secs(10)),
                            ..Default::default()
                        },
                    )
                    .ok()??;
                    blobs.remove(&path)
                })
                .clone()
        });
    let mapping = match old_blob.zip(head_blob.as_deref()) {
        Some((old, head)) if old == head => None,
        Some((old, head)) => Some(
            &*mappings
                .blobs
                .entry((old.into(), head.into()))
                .or_insert_with(|| map_blob_to_blob(input.git, input.checkout, old, head)),
        ),
        None => Some(
            &*mappings
                .commits
                .entry((old_sha.into(), path.clone()))
                .or_insert_with(|| {
                    map_old_to_new(input.git, input.checkout, old_sha, input.head, &path)
                }),
        ),
    };
    let new_path = mapping
        .and_then(|mapping| mapping.new_path.as_deref())
        .unwrap_or(&path);
    let map_status = mapping.map_or(LineMapStatus::Unchanged, |mapping| mapping.status);
    decision.blob = input
        .head_blobs
        .and_then(|blobs| blobs.get(new_path).cloned())
        .or_else(|| (new_path == path).then_some(head_blob).flatten());
    match map_status {
        LineMapStatus::Unknown => {
            decision.set(Status::Unsure, "diff mapping unavailable");
            return Ok(None);
        }
        LineMapStatus::Deleted => {
            decision.set(Status::Fixed, "flagged code removed");
            decision.line = None;
            return Ok(None);
        }
        _ => {}
    }
    let mapped = mapping.map_or(
        MappedLine {
            line,
            status: MapStatus::Unchanged,
        },
        |mapping| mapping.map_line(line),
    );
    decision.file = Some(new_path.into());
    decision.line = Some(mapped.line);
    if !input.fresh
        && map_status == LineMapStatus::Unchanged
        && matches!(mapped.status, MapStatus::Unchanged | MapStatus::Moved)
    {
        decision.status = if mapped.status == MapStatus::Moved {
            Status::Moved
        } else {
            Status::Unchanged
        };
        return Ok(None);
    }
    let Some(description) = original_description(thread) else {
        decision.set(Status::Unsure, "original finding text unavailable");
        return Ok(None);
    };
    let local = Some((input.git, input.checkout));
    let excerpts = async {
        tokio::join!(
            input.provider.original_ref_excerpt(
                input.reference,
                OriginalRef {
                    sha: old_sha,
                    path: &path,
                    line: line as usize,
                    checkout: local,
                    radius: Some(15)
                }
            ),
            input.provider.original_ref_excerpt(
                input.reference,
                OriginalRef {
                    sha: input.head,
                    path: new_path,
                    line: mapped.line as usize,
                    checkout: local,
                    radius: Some(15)
                }
            ),
        )
    };
    let (old, new) = tokio::select! { _ = input.cancel.cancelled() => return Err(RunError::Aborted), pair = excerpts => pair };
    let Some((old, new)) = old.ok().zip(new.ok()).filter(|(old, new)| {
        matches!(old.status, ExcerptStatus::Ok | ExcerptStatus::Truncated)
            && matches!(new.status, ExcerptStatus::Ok | ExcerptStatus::Truncated)
    }) else {
        decision.set(Status::Unsure, "source excerpt unavailable");
        return Ok(None);
    };
    let title = description
        .lines()
        .next()
        .filter(|line| !line.is_empty())
        .unwrap_or("Previously posted finding");
    let mut prompt = json!({"id":decision.fingerprint,"title":revu_core::control::utf16_prefix(title, 80),"body":description,
        "old_excerpt":old.text,"new_excerpt":new.text,"region_diff":format!("--- old\n+++ new\n-{}\n+{}",old.text,new.text)});
    if let Some(rule) = &decision.snapshot.rule_id {
        prompt["rule_id"] = json!(rule);
    }
    let snapshot = &decision.snapshot;
    let mut finding = finding_from_thread(
        thread,
        &FeedbackState {
            fingerprint: snapshot.fingerprint.clone(),
            comment_id: snapshot.comment_id.clone(),
            severity: match snapshot.severity.as_str() {
                "critical" => Severity::Critical,
                "high" => Severity::High,
                "low" => Severity::Low,
                _ => Severity::Medium,
            },
            file: snapshot.file.clone(),
            line: u64::try_from(snapshot.line).unwrap_or_default(),
            rule_id: snapshot.rule_id.clone(),
        },
    );
    finding.id.clone_from(&snapshot.fingerprint);
    finding.fingerprint = Some(snapshot.fingerprint.clone());
    Ok(Some((
        prompt,
        new.start_line as u64,
        new.end_line as u64,
        finding,
    )))
}

pub async fn execute(
    input: &FixCheckInput<'_>,
    prepared: PreparedFixCheck,
    runner: &mut dyn Runner,
    model: &str,
    mut documentation: Option<DocumentationInventoryResult>,
) -> FixCheckResult {
    let mut result = FixCheckResult {
        planned: prepared.planned(),
        diagnostics: prepared.diagnostics,
        incomplete_threads: prepared.incomplete_threads,
        decisions: prepared.decisions,
        ..Default::default()
    };
    let mut verified = VerifyStageResult::default();
    let mut candidates = prepared.candidates.into_iter();
    loop {
        let batch: Vec<_> = candidates.by_ref().take(BATCH_SIZE).collect();
        if batch.is_empty() {
            break;
        }
        if let Err(error) = check_cancel(input) {
            result.stopped = Some(error);
            break;
        }
        let evidence = serde_json::to_string_pretty(
            &batch.iter().map(|item| &item.prompt).collect::<Vec<_>>(),
        )
        .expect("JSON values serialize");
        let docs = verify::documentation_prompt(documentation.as_ref(), |id| {
            batch.iter().any(|candidate| candidate.finding.id == id)
        });
        let prompt = fill_input_pack_template(
            PROMPT,
            &[
                ("repo", &input.reference.repo),
                ("old_sha", input.old),
                ("new_sha", input.head),
                ("candidates_json", &evidence),
                ("documentation_json", &docs),
            ],
        )
        .expect("bundled fix-verifier prompt placeholders");
        let verdicts = match verify_batch(
            input,
            runner,
            model,
            prompt,
            &batch,
            documentation.as_ref(),
            &mut result.attempts,
        )
        .await
        {
            Ok(verdicts) => verdicts,
            Err(error) => {
                result.completed += 1;
                result.stopped = Some(error);
                break;
            }
        };
        result.completed += 1;
        result.successful += usize::from(verdicts.is_some());
        let mut verdicts = verdicts.unwrap_or_default();
        for Candidate {
            mut decision,
            mut finding,
            start,
            end,
            ..
        } in batch
        {
            if let Some(verdict) = verdicts.remove(&decision.fingerprint) {
                if let Some(line) = verdict.line.filter(|line| (start..=end).contains(line)) {
                    decision.line = Some(line);
                }
                if let Some(inventory) = &documentation {
                    decision.verified_fixed = (verdict.status == Status::Fixed)
                        .then(|| OutcomeText::new(&finding.title, &finding.body, finding.kind));
                    finding.file = decision.file.clone().unwrap_or(finding.file);
                    finding.line = decision.line.unwrap_or(finding.line);
                    record_conclusion(&mut verified, inventory, finding, &verdict);
                    decision.set(verdict.status, verdict.reason);
                } else if verdict.reason_source != "repository"
                    || !verdict.evidence_claims.is_empty()
                    || verdict.has_documentation()
                {
                    decision.set(Status::Unsure, "documentation qualification unavailable");
                } else {
                    decision.verified_fixed = (verdict.status == Status::Fixed)
                        .then(|| OutcomeText::new(&finding.title, &finding.body, finding.kind));
                    decision.set(verdict.status, verdict.reason);
                }
            } else {
                decision.set(Status::Skipped, "fix verification failed");
            }
            result.decisions.push(decision);
        }
    }
    if let Some(inventory) = documentation.as_mut() {
        apply_verifier_documentation(inventory, &verified);
        let qualification = qualify_documentation(inventory);
        let qualified: BTreeMap<_, _> = qualification.findings.iter().map(|f| (&f.id, f)).collect();
        for decision in &mut result.decisions {
            // Qualification returns the finding already bound to its candidate and receipt.
            if let Some(conclusion) = verified
                .findings
                .iter()
                .find(|f| f.id == decision.fingerprint)
            {
                if qualified.get(&decision.fingerprint).copied() != Some(conclusion) {
                    decision.verified_fixed = None;
                    decision.set(Status::Unsure, "documentation qualification unavailable");
                }
            } else {
                decision.verified_fixed = None;
            }
        }
    }
    result.documentation = documentation;
    result
}

// The reference repairs an invalid verdict once, retaining the original inventory roster.
async fn verify_batch(
    input: &FixCheckInput<'_>,
    runner: &mut dyn Runner,
    model: &str,
    mut prompt: String,
    batch: &[Candidate],
    documentation: Option<&DocumentationInventoryResult>,
    attempts: &mut Vec<RunMeta>,
) -> Result<Option<BTreeMap<String, Verdict>>, RunError> {
    let mut retry = documentation.is_some();
    loop {
        check_cancel(input)?;
        match runner
            .run(RunOptions {
                model,
                agent: "fix-verifier",
                prompt: &prompt,
                max_turns: None,
                tool_budget: None,
                timeout: Duration::from_secs(300),
                finalize_on_limit: true,
                transport_retries: false,
                telemetry: None,
                write_scope: None,
                cache_key: None,
                variant: None,
                cancel: input.cancel,
            })
            .await
        {
            Ok(run) => {
                attempts.push(run.meta);
                let verdicts = parse_verdicts(&run.text, batch, documentation);
                if verdicts.is_some() || !retry {
                    return Ok(verdicts);
                }
                retry = false;
                use std::fmt::Write as _;
                write!(
                    prompt,
                    "\nPrevious invalid output: {}\nReturn only one JSON array.",
                    run.text
                )
                .expect("format into string");
            }
            Err(error) => {
                attempts.push(*error.meta);
                return if error.kind.is_terminal() {
                    Err(error.kind)
                } else {
                    Ok(None)
                };
            }
        }
    }
}

fn record_conclusion(
    verified: &mut VerifyStageResult,
    inventory: &DocumentationInventoryResult,
    mut conclusion: Finding,
    verdict: &Verdict,
) {
    let adapted = verdict.adapt(conclusion.line);
    conclusion.verdict = adapted.verdict;
    conclusion.verifier_reason = Some(adapted.reason.clone());
    let mut assessed = conclusion;
    let kind = if adapted.verdict == FindingVerdict::Unsure {
        if assessed.severity == Severity::Medium {
            assessed.severity = Severity::Low;
        }
        VerifyKind::Unsure
    } else {
        VerifyKind::Real
    };
    let records = verify::docs_records(Some(inventory), &assessed.id);
    verify::update_docs(&mut verified.documentation, &records, &assessed, &adapted);
    verified.dispositions.insert(
        assessed.id.clone(),
        VerifyDisposition {
            source: VerifySource::Runner,
            kind,
            verdict: Some(adapted.verdict),
            reason: assessed.verifier_reason.clone(),
            line: Some(assessed.line),
            successful: true,
            cache_eligible: false,
        },
    );
    verified.findings.push(assessed);
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Verdict {
    id: String,
    status: Status,
    line: Option<u64>,
    reason: String,
    reason_source: String,
    evidence_claims: Vec<String>,
    #[serde(default)]
    documentation: Option<Value>,
}

impl Verdict {
    fn adapt(&self, line: u64) -> VerifyVerdict {
        VerifyVerdict {
            id: self.id.clone(),
            verdict: if self.status == Status::Unsure {
                FindingVerdict::Unsure
            } else {
                FindingVerdict::Real
            },
            line,
            reason: format!(
                "{}: {}",
                match self.status {
                    Status::Fixed => "fixed",
                    Status::StillPresent => "still_present",
                    Status::Moved => "moved",
                    Status::Unsure => "unsure",
                    Status::Unchanged | Status::Skipped => unreachable!("not a model verdict"),
                },
                self.reason
            ),
            reason_source: Some(self.reason_source.clone()),
            evidence_claims: Some(self.evidence_claims.clone()),
            documentation: self.documentation.clone(),
        }
    }

    fn has_documentation(&self) -> bool {
        self.documentation
            .as_ref()
            .is_some_and(|value| value.as_array().is_none_or(|entries| !entries.is_empty()))
    }
}

fn parse_verdicts(
    text: &str,
    batch: &[Candidate],
    documentation: Option<&DocumentationInventoryResult>,
) -> Option<BTreeMap<String, Verdict>> {
    let body = crate::runner::json_fence::extract_json(text).ok()?;
    let parsed: Vec<Verdict> = serde_json::from_str(body).ok()?;
    if parsed.len() != batch.len() {
        return None;
    }
    let mut verdicts = BTreeMap::new();
    for verdict in parsed {
        if !matches!(
            verdict.status,
            Status::Fixed | Status::Moved | Status::StillPresent | Status::Unsure
        ) || !batch
            .iter()
            .any(|candidate| candidate.decision.fingerprint == verdict.id)
            || !matches!(
                verdict.reason_source.as_str(),
                "repository" | "documentation"
            )
            || verdict.reason.trim().is_empty()
            || verdicts.insert(verdict.id.clone(), verdict).is_some()
        {
            return None;
        }
    }
    if let Some(inventory) = documentation {
        let mut covered = Vec::new();
        for verdict in verdicts.values() {
            if inventory
                .candidates
                .iter()
                .any(|record| record.canonical_finding_id == verdict.id)
            {
                covered.push(verdict.adapt(verdict.line.unwrap_or(1)));
            } else if verdict.has_documentation() {
                return None;
            }
        }
        verify::validate_docs(&covered, inventory).ok()?;
    }
    Some(verdicts)
}

fn original_description(thread: &ReviewThread) -> Option<String> {
    static MARKER: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i)<!--\s*revu:[0-9a-f]{40}\s*-->").unwrap());
    let comment = thread
        .comments
        .iter()
        .find(|comment| MARKER.is_match(&comment.body))?;
    let body = strip_agent_prompt(&comment.body);
    let description = MARKER.replace(&body, "");
    let description = description.trim();
    (!description.is_empty()).then(|| description.into())
}

fn correlated(thread: &ReviewThread, finding: &FindingRecord, expected: Option<&str>) -> bool {
    let Some(root) = thread.comments.first() else {
        return false;
    };
    thread.fingerprint.as_deref() == Some(&finding.fingerprint)
        && trusted(root, expected)
        && match &finding.thread_id {
            Some(id) => thread.id == *id,
            None => root.has_id(&finding.comment_id),
        }
        && root
            .body
            .contains(&format!("<!-- revu:{} -->", finding.fingerprint))
}

fn trusted(comment: &ThreadComment, expected: Option<&str>) -> bool {
    comment.written_by(expected.unwrap_or("revu[bot]"))
}

fn is_fix_ack(comment: &ThreadComment, head: &str, expected: Option<&str>) -> bool {
    trusted(comment, expected)
        && comment
            .body
            .starts_with(&format!("{ACK_MARKER}\nFixed in {head}:"))
}

fn trusted_ack(thread: &ReviewThread, head: &str, expected: Option<&str>) -> bool {
    thread
        .comments
        .iter()
        .any(|comment| is_fix_ack(comment, head, expected))
}

fn trusted_marker(thread: &ReviewThread, marker: &str, expected: Option<&str>) -> bool {
    thread
        .comments
        .iter()
        .any(|comment| trusted(comment, expected) && comment.body.contains(marker))
}

/// Whether a human replied after Revu last spoke. The acknowledgement for `head`
/// does not count: it may follow a reply that the fix decision never saw.
fn human_newer(thread: &ReviewThread, head: &str, expected: Option<&str>) -> bool {
    let order = |a: &ThreadComment, b: &ThreadComment| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    };
    let own = |comment: &ThreadComment| trusted(comment, expected);
    let last = thread
        .comments
        .iter()
        .filter(|comment| own(comment) && !is_fix_ack(comment, head, expected))
        .max_by(|a, b| order(a, b));
    thread
        .comments
        .iter()
        .any(|comment| !own(comment) && last.is_none_or(|last| order(last, comment).is_lt()))
}

fn effect_head<'a>(effect: PendingEffect<'a>) -> &'a str {
    match effect {
        PendingEffect::FixedReply(head)
        | PendingEffect::FixedResolve(head)
        | PendingEffect::StillPresentReply(head) => head,
    }
}
fn still_marker(fingerprint: &str) -> String {
    format!("<!-- revu:still-present:{fingerprint} -->")
}
fn check_cancel(input: &FixCheckInput<'_>) -> Result<(), RunError> {
    if input.cancel.is_cancelled() {
        Err(RunError::Aborted)
    } else {
        Ok(())
    }
}
