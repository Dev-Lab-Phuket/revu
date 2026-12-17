//! Classify historical findings against pinned revisions before applying effects.

mod effects;
pub use effects::apply_effects;

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::LazyLock,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    diff::map::{
        LineMapResult, LineMapStatus, MapStatus, MappedLine, map_blob_to_blob, map_old_to_new,
    },
    input::{
        git::{Git, GitOptions, is_git_object_id},
        reviewed_source::list_git_tree_blobs,
    },
    output::github::{ACK_MARKER, strip_agent_prompt},
    runner::contracts::{RunError, RunMeta, RunOptions, Runner},
    state::db::{fixcheck::PendingEffect, transactions::FindingRecord},
    vcs::{ExcerptStatus, Gh, OriginalRef, PrRef, ReviewThread, ThreadComment},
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
        }
    }

    fn set(&mut self, status: Status, reason: impl Into<String>) {
        self.status = status;
        self.reason = Some(reason.into());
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
) -> Result<Option<(Value, u64, u64)>, RunError> {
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
    if human_newer(thread, input.expected_bot) {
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
    Ok(Some((prompt, new.start_line as u64, new.end_line as u64)))
}

pub async fn execute(
    input: &FixCheckInput<'_>,
    prepared: PreparedFixCheck,
    runner: &mut dyn Runner,
    model: &str,
) -> FixCheckResult {
    let mut result = FixCheckResult {
        planned: prepared.planned(),
        diagnostics: prepared.diagnostics,
        incomplete_threads: prepared.incomplete_threads,
        decisions: prepared.decisions,
        ..Default::default()
    };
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
        let prompt = fill_prompt(input, &evidence);
        let run = runner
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
            .await;
        let verdicts = match run {
            Ok(run) => {
                result.attempts.push(run.meta);
                parse_verdicts(&run.text, &batch)
            }
            Err(error) => {
                result.attempts.push(*error.meta);
                if error.kind.is_terminal() {
                    result.stopped = Some(error.kind);
                    break;
                }
                None
            }
        };
        result.completed += 1;
        result.successful += usize::from(verdicts.is_some());
        let mut verdicts = verdicts.unwrap_or_default();
        for Candidate {
            mut decision,
            start,
            end,
            ..
        } in batch
        {
            if let Some(verdict) = verdicts.remove(&decision.fingerprint) {
                if let Some(line) = verdict.line.filter(|line| (start..=end).contains(line)) {
                    decision.line = Some(line);
                }
                if verdict.reason_source != "repository"
                    || !verdict.evidence_claims.is_empty()
                    || verdict.documentation.as_ref().is_some_and(|value| {
                        value.as_array().is_none_or(|entries| !entries.is_empty())
                    })
                {
                    decision.set(Status::Unsure, "documentation qualification unavailable");
                } else {
                    decision.set(verdict.status, verdict.reason);
                }
            } else {
                decision.set(Status::Skipped, "fix verification failed");
            }
            result.decisions.push(decision);
        }
    }
    result
}

fn fill_prompt(input: &FixCheckInput<'_>, candidates: &str) -> String {
    static PLACEHOLDER: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"\{\{([a-z_]+)\}\}").unwrap());
    PLACEHOLDER
        .replace_all(PROMPT, |m: &regex::Captures<'_>| match &m[1] {
            "repo" => input.reference.repo.as_str(),
            "old_sha" => input.old,
            "new_sha" => input.head,
            "candidates_json" => candidates,
            "documentation_json" => "[]",
            _ => "",
        })
        .into_owned()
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

fn parse_verdicts(text: &str, batch: &[Candidate]) -> Option<BTreeMap<String, Verdict>> {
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
            || verdict.reason.trim().is_empty()
            || verdicts.insert(verdict.id.clone(), verdict).is_some()
        {
            return None;
        }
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
    // Older REST receipts use a numeric ID, while the thread API returns node IDs.
    let legacy_node = finding.comment_id.parse::<u64>().ok().map(|id| {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        STANDARD.encode(format!("024:PullRequestReviewComment{id}"))
    });
    let root_matches = root.id == finding.comment_id || legacy_node.as_ref() == Some(&root.id);
    thread.fingerprint.as_deref() == Some(&finding.fingerprint)
        && trusted(root, expected)
        && match &finding.thread_id {
            Some(id) => thread.id == *id,
            None => root_matches,
        }
        && root
            .body
            .contains(&format!("<!-- revu:{} -->", finding.fingerprint))
}

fn trusted(comment: &ThreadComment, expected: Option<&str>) -> bool {
    match expected {
        Some(login) => !login.is_empty() && comment.author.eq_ignore_ascii_case(login),
        None => comment.author_type == "Bot" && comment.author.eq_ignore_ascii_case("revu[bot]"),
    }
}

fn trusted_ack(thread: &ReviewThread, head: &str, expected: Option<&str>) -> bool {
    let header = format!("{ACK_MARKER}\nFixed in {head}:");
    thread
        .comments
        .iter()
        .any(|comment| trusted(comment, expected) && comment.body.starts_with(&header))
}

fn trusted_marker(thread: &ReviewThread, marker: &str, expected: Option<&str>) -> bool {
    thread
        .comments
        .iter()
        .any(|comment| trusted(comment, expected) && comment.body.contains(marker))
}

fn human_newer(thread: &ReviewThread, expected: Option<&str>) -> bool {
    let order = |a: &ThreadComment, b: &ThreadComment| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    };
    let own = |comment: &ThreadComment| trusted(comment, expected);
    let last = thread
        .comments
        .iter()
        .filter(|comment| own(comment))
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
