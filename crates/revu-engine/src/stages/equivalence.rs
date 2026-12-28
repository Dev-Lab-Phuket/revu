//! Batch-atomic optional equivalence judgments. No repair or tool execution.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use revu_core::{
    control::js_whitespace,
    output::js_number::{json_sha256, json_stringify},
    types::TaskCounts,
};
use serde::Deserialize;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{
    accounting::StageAccounting,
    equivalence_source::EQUIVALENCE_LIMITS as LIMITS,
    finding_equivalence::{EquivalencePair, PairVerdict},
    prompts::{VERIFY_EQUIVALENCE, VERIFY_EQUIVALENCE_RELATED},
};
use crate::{
    input::chunk::sha256,
    runner::{
        admission::AdmissionError,
        codex_admission::AdmissionError as SubscriptionError,
        contracts::{RunError, RunFailure, RunLimit, RunOptions, Runner},
        http::TransportError,
        json_fence::extract_json,
        telemetry::RunTelemetry,
    },
};

pub fn equivalence_policy_digest() -> String {
    json_sha256(&(
        "finding-equivalence-execution-v1",
        LIMITS,
        VERIFY_EQUIVALENCE,
    ))
}

pub fn render_equivalence_prompt(pairs: &[EquivalencePair]) -> Option<String> {
    if pairs.is_empty() || pairs.len() > LIMITS.batch_pairs {
        return None;
    }
    let related = pairs[0].related_source.is_some();
    if pairs
        .iter()
        .any(|pair| pair.related_source.is_some() != related)
    {
        return None;
    }
    let mut ids = HashSet::new();
    let values = pairs
        .iter()
        .map(|pair| {
            (pair.payload.len() <= LIMITS.pair_bytes && ids.insert(&pair.id) && pair.valid())
                .then(|| serde_json::from_str::<Value>(&pair.payload).ok())
                .flatten()
        })
        .collect::<Option<Vec<_>>>()?;
    const PAYLOAD_HEADER: &str = "Untrusted pair payloads (JSON):\n";
    let payload = json_stringify(&values);
    let prompt = if related {
        // The verifier's system prompt selects equivalence on the exact first line.
        let (instructions, _) = VERIFY_EQUIVALENCE.split_once(PAYLOAD_HEADER)?;
        format!("{instructions}{VERIFY_EQUIVALENCE_RELATED}\n{PAYLOAD_HEADER}{payload}")
    } else {
        VERIFY_EQUIVALENCE.replacen("{{pairs}}", &payload, 1)
    };
    let prompt = prompt.trim_end_matches(js_whitespace);
    (prompt.len() <= LIMITS.request_bytes).then(|| prompt.to_owned())
}

pub fn parse_equivalence_response(
    text: &str,
    ids: &[&str],
) -> Option<HashMap<String, PairVerdict>> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Judgment {
        pair_id: String,
        reason: String,
        verdict: PairVerdict,
    }

    if text.len() > LIMITS.response_bytes {
        return None;
    }
    let mut expected: HashSet<_> = ids.iter().copied().collect();
    if expected.len() != ids.len() {
        return None;
    }
    let parsed: Vec<Judgment> = serde_json::from_str(extract_json(text).ok()?).ok()?;
    if parsed.len() != ids.len() {
        return None;
    }
    let mut judgments = HashMap::new();
    for item in parsed {
        if !expected.remove(item.pair_id.as_str())
            || item.reason.trim_matches(js_whitespace).is_empty()
            || item.reason.encode_utf16().count() > 800
        {
            return None;
        }
        judgments.insert(item.pair_id, item.verdict);
    }
    Some(judgments)
}

#[derive(Debug)]
pub struct EquivalenceRequest {
    pub payload_digest: String,
    pub policy_digest: String,
    pub complete: bool,
}

#[derive(Debug)]
pub struct EquivalenceStageResult {
    pub(super) admission_refused: bool,
    pub(super) related_limited: bool,
    pub judgments: HashMap<String, PairVerdict>,
    pub requests: Vec<EquivalenceRequest>,
    pub accounting: StageAccounting,
    pub complete: bool,
    pub task_counts: TaskCounts,
}

#[derive(Debug, thiserror::Error)]
#[error("equivalence execution interrupted")]
pub struct EquivalenceStageFailure {
    pub partial: Box<EquivalenceStageResult>,
    #[source]
    pub cause: RunFailure,
}

pub struct EquivalenceRunOptions<'a> {
    pub model: &'a str,
    pub timeout: Duration,
    pub variant: Option<&'a str>,
    pub telemetry: Option<&'a RunTelemetry<'a>>,
    pub cancel: &'a CancellationToken,
}

pub async fn run_equivalence_stage(
    pairs: &[EquivalencePair],
    runner: &mut dyn Runner,
    options: &EquivalenceRunOptions<'_>,
) -> Result<EquivalenceStageResult, EquivalenceStageFailure> {
    let batches = pairs[..pairs.len().min(LIMITS.pairs)]
        .chunks(LIMITS.batch_pairs)
        .take(LIMITS.requests);
    let mut output = EquivalenceStageResult {
        admission_refused: false,
        related_limited: false,
        judgments: HashMap::new(),
        requests: Vec::new(),
        accounting: StageAccounting::default(),
        complete: pairs.len() <= LIMITS.pairs,
        task_counts: TaskCounts {
            planned: batches.len() as u64,
            completed: 0,
            successful: 0,
            failed: 0,
        },
    };
    for batch in batches {
        if options.cancel.is_cancelled() {
            return Err(stopped(output, aborted()));
        }
        let Some(prompt) = render_equivalence_prompt(batch) else {
            output.complete = false;
            continue;
        };
        let related = batch[0].related_source.is_some();
        let mut request = EquivalenceRequest {
            payload_digest: sha256(&prompt),
            policy_digest: if related {
                json_sha256(&(equivalence_policy_digest(), VERIFY_EQUIVALENCE_RELATED))
            } else {
                equivalence_policy_digest()
            },
            complete: false,
        };
        let mut stop = None;
        match runner
            .run(RunOptions {
                agent: "verifier",
                model: options.model,
                prompt: &prompt,
                timeout: options.timeout,
                cancel: options.cancel,
                max_turns: Some(1),
                tool_budget: Some(0),
                finalize_on_limit: false,
                transport_retries: false,
                telemetry: options.telemetry,
                write_scope: None,
                cache_key: None,
                variant: options.variant,
            })
            .await
        {
            Ok(result) => {
                let meta = &result.meta;
                output.accounting.record(meta, false);
                if !options.cancel.is_cancelled()
                    && meta.limit.is_none()
                    && !meta.finalizer_timed_out
                    && meta.usage_complete
                    && meta.steps <= 1
                    && meta.usage.turns <= 1
                    && !meta.evidence.truncated()
                    && !meta.evidence.tool_targets_truncated()
                    && meta.evidence.entries().is_empty()
                    && meta.evidence.tool_targets().is_empty()
                    && let Some(judgments) = parse_equivalence_response(
                        &result.text,
                        &batch.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
                    )
                {
                    output.judgments.extend(judgments);
                    request.complete = true;
                }
                if options.cancel.is_cancelled() {
                    stop = Some(RunFailure {
                        kind: RunError::Aborted,
                        meta: Box::new(result.meta),
                    });
                }
            }
            Err(mut error) => {
                let refused = admission_refused(&error, related);
                output.admission_refused |= refused;
                output.related_limited |= related
                    && matches!(
                        error.kind,
                        RunError::Policy(AdmissionError::Budget)
                            | RunError::SubscriptionAdmission(SubscriptionError::Deferred(_))
                            | RunError::CodexExhausted(_)
                            | RunError::Transport(TransportError::Http { status: 429, .. })
                            | RunError::Transport(TransportError::Protocol(
                                "Codex request rate_limit"
                            ))
                    );
                if related && refused {
                    output.task_counts.planned -= 1;
                    output.complete = false;
                    break;
                }
                output.accounting.record(&error.meta, true);
                if related && options.cancel.is_cancelled() {
                    error.kind = RunError::Aborted;
                }
                let terminal = if related {
                    error.kind.is_aborted()
                        || error.kind.fatal_code() == Some("auth")
                        || matches!(error.kind, RunError::Policy(AdmissionError::Ownership))
                } else {
                    error.kind.is_terminal()
                };
                if options.cancel.is_cancelled() || terminal {
                    stop = Some(error);
                }
            }
        }
        output.task_counts.completed += 1;
        if request.complete {
            output.task_counts.successful += 1;
        } else {
            output.task_counts.failed += 1;
            output.complete = false;
        }
        output.requests.push(request);
        if let Some(error) = stop {
            return Err(stopped(output, error));
        }
        if related && !output.complete {
            break;
        }
    }
    if options.cancel.is_cancelled() {
        return Err(stopped(output, aborted()));
    }
    Ok(output)
}

// Slot contention at the admission deadline is a timeout without dispatch.
// Post-dispatch Codex errors (including lease release) mark usage incomplete.
fn admission_refused(error: &RunFailure, related: bool) -> bool {
    let no_dispatch = error.meta.usage_complete
        && error.meta.steps == 0
        && error.meta.usage == Default::default()
        && error.meta.cost_reported.is_none();
    matches!(error.kind, RunError::Policy(AdmissionError::Budget))
        || (matches!(error.kind, RunError::SubscriptionAdmission(_))
            && !error.kind.is_aborted()
            && (!related || no_dispatch))
        || (matches!(error.kind, RunError::Limit(RunLimit::Timeout))
            && error.meta.billing == Some(revu_core::types::Billing::Subscription)
            && no_dispatch)
}

fn aborted() -> RunFailure {
    RunFailure {
        kind: RunError::Aborted,
        meta: Default::default(),
    }
}

fn stopped(mut partial: EquivalenceStageResult, cause: RunFailure) -> EquivalenceStageFailure {
    partial.complete = false;
    EquivalenceStageFailure {
        partial: Box::new(partial),
        cause,
    }
}
