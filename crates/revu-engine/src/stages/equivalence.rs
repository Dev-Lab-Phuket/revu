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
    prompts::VERIFY_EQUIVALENCE,
};
use crate::{
    input::chunk::sha256,
    runner::{
        contracts::{RunError, RunFailure, RunOptions, Runner},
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
    let mut ids = HashSet::new();
    let values = pairs
        .iter()
        .map(|pair| {
            (pair.payload.len() <= LIMITS.pair_bytes && ids.insert(&pair.id) && pair.valid())
                .then(|| serde_json::from_str::<Value>(&pair.payload).ok())
                .flatten()
        })
        .collect::<Option<Vec<_>>>()?;
    let prompt = VERIFY_EQUIVALENCE.replacen("{{pairs}}", &json_stringify(&values), 1);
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
        let mut request = EquivalenceRequest {
            payload_digest: sha256(&prompt),
            policy_digest: equivalence_policy_digest(),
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
            Err(error) => {
                output.accounting.record(&error.meta, true);
                if options.cancel.is_cancelled() || error.kind.is_terminal() {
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
    }
    if options.cancel.is_cancelled() {
        return Err(stopped(output, aborted()));
    }
    Ok(output)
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
