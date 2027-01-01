//! Normalize provider measurements and aggregate only fully reported cost.

use revu_core::{
    cost::ReportedCostAccumulator,
    types::{UsageGapReason, UsageGaps},
};
use serde_json::Value;

use super::{
    contracts::{Billing, RunUsage},
    http::{TransportError, redact_credential},
    routing::Route,
};

#[derive(Clone, Debug)]
pub struct TurnAccounting {
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub(super) gap_reason: Option<UsageGapReason>,
    pub usage_details_complete: Option<bool>,
    pub cache_read_complete: Option<bool>,
    pub endpoint: String,
    pub billing: Billing,
    pub provider: Option<String>,
    pub cost_reported: Option<f64>,
}

impl TurnAccounting {
    pub fn new(route: &Route, usage: RunUsage, usage_complete: bool) -> Self {
        Self {
            usage,
            usage_complete,
            gap_reason: None,
            usage_details_complete: None,
            cache_read_complete: None,
            endpoint: route.alias().to_owned(),
            billing: route.billing(),
            provider: None,
            cost_reported: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct UsageAccumulator {
    native_partial_measured: bool,
    last_measured: RunUsage,
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub usage_gaps: Option<UsageGaps>,
    pub usage_details_complete: Option<bool>,
    pub cache_read_complete: Option<bool>,
    pub endpoint: Option<String>,
    pub billing: Option<Billing>,
    pub provider: Option<String>,
    pub first_step_usage: Option<RunUsage>,
    reported: ReportedCostAccumulator,
}

impl Default for UsageAccumulator {
    fn default() -> Self {
        Self {
            native_partial_measured: false,
            last_measured: RunUsage::default(),
            usage: RunUsage::default(),
            usage_complete: true,
            usage_gaps: None,
            usage_details_complete: None,
            cache_read_complete: None,
            endpoint: None,
            billing: None,
            provider: None,
            first_step_usage: None,
            reported: ReportedCostAccumulator::default(),
        }
    }
}

impl UsageAccumulator {
    pub fn add(&mut self, turn: &TurnAccounting) {
        if turn.usage_complete {
            self.last_measured = turn.usage.clone();
        }
        self.first_step_usage.get_or_insert_with(|| RunUsage {
            first_turn_cache_read: None,
            ..turn.usage.clone()
        });
        add_turn(&mut self.usage, &turn.usage);
        self.usage_complete &= turn.usage_complete;
        if let Some(complete) = turn.usage_details_complete {
            self.usage_details_complete =
                Some(self.usage_details_complete.unwrap_or(true) && complete);
        }
        if let Some(complete) = turn.cache_read_complete {
            self.cache_read_complete = Some(self.cache_read_complete.unwrap_or(true) && complete);
        }
        self.endpoint = Some(turn.endpoint.clone());
        self.billing = Some(turn.billing);
        if let Some(provider) = &turn.provider {
            self.provider = Some(provider.clone());
        }
        self.reported.add(turn.cost_reported);
    }

    /// Failed attempts contribute measured tokens, but never a completed turn
    /// (or the cache evidence of the first completed turn).
    pub fn add_partial_native(&mut self, usage: &RunUsage) {
        self.native_partial_measured = true;
        add_buckets(&mut self.usage, usage);
        self.mark_unmeasured();
    }

    pub fn native_partial_measured(&self) -> bool {
        self.native_partial_measured
    }

    pub fn mark_uncertain(&mut self, reason: UsageGapReason, body: &Value) {
        self.record_gap(reason, body);
        self.mark_unmeasured();
    }

    pub(super) fn record_gap(&mut self, reason: UsageGapReason, body: &Value) {
        let last = &self.last_measured;
        let input = (body.to_string().len() as u64)
            .div_ceil(3)
            .max(last.input + last.cache_read + last.cache_write);
        let output = 2048.max(2 * (last.output + last.reasoning));
        let output = output.min(body["max_tokens"].as_u64().unwrap_or(u64::MAX));
        let gaps = self.usage_gaps.get_or_insert_with(UsageGaps::default);
        *gaps.reasons.entry(reason).or_default() += 1;
        gaps.estimated_input_tokens = gaps.estimated_input_tokens.saturating_add(input);
        gaps.estimated_output_tokens = gaps.estimated_output_tokens.saturating_add(output);
    }

    // Native Codex preserves completeness accounting without API gap records.
    pub(super) fn mark_unmeasured(&mut self) {
        self.usage_complete = false;
        self.mark_cache_incomplete();
        self.reported.add(None);
    }

    pub fn mark_cache_incomplete(&mut self) {
        self.usage_details_complete = Some(false);
        self.cache_read_complete = Some(false);
    }

    pub fn cost_reported(&self) -> Option<f64> {
        self.reported
            .cost_reported()
            .filter(|value| value.is_finite())
    }
}

fn add_turn(total: &mut RunUsage, step: &RunUsage) {
    if total.turns == 0 {
        total.first_turn_cache_read = step.first_turn_cache_read;
    }
    add_buckets(total, step);
    total.turns = total.turns.saturating_add(1);
}

fn add_buckets(total: &mut RunUsage, step: &RunUsage) {
    total.input = total.input.saturating_add(step.input);
    total.cache_read = total.cache_read.saturating_add(step.cache_read);
    total.cache_write = total.cache_write.saturating_add(step.cache_write);
    total.output = total.output.saturating_add(step.output);
    total.reasoning = total.reasoning.saturating_add(step.reasoning);
}

const MALFORMED: TransportError = TransportError::Protocol("malformed chat completion response");

pub(super) fn openai(
    route: &Route,
    value: &Value,
    key: Option<&str>,
) -> Result<TurnAccounting, TransportError> {
    let u = &value["usage"];
    if value.get("usage").is_some_and(|usage| !usage.is_object()) {
        return Err(MALFORMED);
    }
    for detail in ["prompt_tokens_details", "completion_tokens_details"] {
        if u.get(detail).is_some_and(|detail| !detail.is_object()) {
            return Err(MALFORMED);
        }
    }
    let prompt = number(u, "prompt_tokens")?;
    let completion = number(u, "completion_tokens")?;
    let cache_hit = number(u, "prompt_cache_hit_tokens")?;
    let cache = number(&u["prompt_tokens_details"], "cached_tokens")?.or(cache_hit);
    let reasoning = number(&u["completion_tokens_details"], "reasoning_tokens")?;
    let raw = [prompt, completion, cache, reasoning];
    let counts = raw.map(count);
    let [prompt, completion, cache_count, reasoning_count] = counts;
    let valid_cache = cache_count.filter(|n| prompt.is_some_and(|total| *n <= total));
    let valid_reason = reasoning_count.filter(|n| completion.is_some_and(|total| *n <= total));
    let complete = prompt.is_some()
        && completion.is_some()
        && (cache.is_none() || valid_cache.is_some())
        && (reasoning.is_none() || valid_reason.is_some());
    let invalid = raw
        .into_iter()
        .zip(counts)
        .any(|(raw, n)| raw.is_some() && n.is_none())
        || (cache_count.is_some() && prompt.is_some() && valid_cache.is_none())
        || (reasoning_count.is_some() && completion.is_some() && valid_reason.is_none());
    let provider = match value.get("provider") {
        Some(provider) => Some(sanitize_provider(provider.as_str().ok_or(MALFORMED)?, key))
            .filter(|provider| !provider.is_empty()),
        None => None,
    };
    let legacy_cost = number(value, "cost")?;
    Ok(TurnAccounting {
        usage: RunUsage {
            input: prompt.unwrap_or_default() - valid_cache.unwrap_or_default(),
            cache_read: valid_cache.unwrap_or_default(),
            output: completion.unwrap_or_default() - valid_reason.unwrap_or_default(),
            reasoning: valid_reason.unwrap_or_default(),
            turns: 1,
            first_turn_cache_read: valid_cache,
            ..RunUsage::default()
        },
        usage_complete: complete,
        gap_reason: gap_reason(complete, invalid),
        usage_details_complete: Some(complete && valid_cache.is_some() && valid_reason.is_some()),
        cache_read_complete: Some(valid_cache.is_some()),
        endpoint: route.alias().to_owned(),
        billing: route.billing(),
        provider,
        cost_reported: number(value, "cost_reported")?.or(legacy_cost),
    })
}

pub(super) fn anthropic(route: &Route, value: &Value) -> TurnAccounting {
    let u = &value["usage"];
    let raw = [
        "input_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
        "output_tokens",
    ]
    .map(|key| u.get(key).filter(|v| !v.is_null()));
    let counts = raw.map(|v| count(v.and_then(Value::as_f64)));
    let [input, cache_read, cache_write, output] = counts;
    let complete = counts.iter().all(Option::is_some);
    TurnAccounting {
        usage: RunUsage {
            input: input.unwrap_or_default(),
            cache_read: cache_read.unwrap_or_default(),
            cache_write: cache_write.unwrap_or_default(),
            output: output.unwrap_or_default(),
            turns: 1,
            // Native first-step evidence uses the normalized cache counter.
            first_turn_cache_read: Some(cache_read.unwrap_or_default()),
            ..RunUsage::default()
        },
        usage_complete: complete,
        gap_reason: gap_reason(
            complete,
            raw.into_iter()
                .zip(counts)
                .any(|(v, n)| v.is_some() && n.is_none()),
        ),
        usage_details_complete: Some(cache_read.is_some() && cache_write.is_some()),
        cache_read_complete: Some(cache_read.is_some()),
        endpoint: route.alias().to_owned(),
        billing: route.billing(),
        provider: Some("anthropic".to_owned()),
        cost_reported: None,
    }
}

fn gap_reason(complete: bool, invalid: bool) -> Option<UsageGapReason> {
    (!complete).then_some(if invalid {
        UsageGapReason::InvalidUsage
    } else {
        UsageGapReason::MissingUsage
    })
}

fn number(value: &Value, key: &str) -> Result<Option<f64>, TransportError> {
    value
        .get(key)
        .map(|value| {
            value
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .ok_or(MALFORMED)
        })
        .transpose()
}

pub(super) fn count(value: Option<f64>) -> Option<u64> {
    value
        .filter(|n| (0.0..=9_007_199_254_740_991.0).contains(n) && n.fract() == 0.0)
        .map(|n| n as u64)
}

fn sanitize_provider(value: &str, key: Option<&str>) -> String {
    redact_credential(value, key)
        .encode_utf16()
        .take(64)
        .map(|unit| {
            if (0x20..=0x7e).contains(&unit) {
                unit as u8 as char
            } else {
                '?'
            }
        })
        .collect()
}
