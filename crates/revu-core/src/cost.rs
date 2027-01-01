//! Measured usage, pricing, and route-aware accounting. No provider calls.
use crate::provenance::{
    is_safe_endpoint_alias, is_safe_non_negative_integer, safe_metadata_string, valid_usage_gaps,
};
use crate::runner::RunUsage;
use crate::types::{
    Billing, Effort, ModelStage, ModelStats, Reviewer, ReviewerInstanceStats, UsageGaps,
    optional_wire_number, wire_number,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ModelPrice {
    pub input: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_input: Option<f64>,
    pub output: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<f64>,
}
pub type Prices = BTreeMap<String, ModelPrice>;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct StageAttemptCost {
    pub usage: RunUsage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_gaps: Option<UsageGaps>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_detail_complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing: Option<Billing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_from: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_wire_number"
    )]
    pub cost_reported: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StageCostRecord {
    #[serde(flatten)]
    pub attempt: StageAttemptCost,
    pub stage: String,
    pub model: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CostTotal {
    #[serde(serialize_with = "wire_number")]
    pub cost_usd: f64,
    pub cost_complete: bool,
    /// Present only when every unmeasured gap in this total is priced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_estimated_usd: Option<f64>,
}
impl Default for CostTotal {
    fn default() -> Self {
        Self {
            cost_usd: 0.0,
            cost_complete: true,
            cost_estimated_usd: None,
        }
    }
}
impl CostTotal {
    fn add(&mut self, other: Self) {
        self.cost_estimated_usd = match (self.cost_complete, other.cost_complete) {
            (true, true) => None,
            (true, false) => other.cost_estimated_usd,
            (false, true) => self.cost_estimated_usd,
            (false, false) => self
                .cost_estimated_usd
                .zip(other.cost_estimated_usd)
                .map(|(a, b)| a + b)
                .filter(|amount| valid_amount(*amount)),
        };
        self.cost_usd += other.cost_usd;
        self.cost_complete &= other.cost_complete;
    }

    /// Guard-only amount and coverage; does not change measured accounting.
    pub fn for_limit(self) -> (f64, bool) {
        (
            self.cost_usd + self.cost_estimated_usd.unwrap_or_default(),
            self.cost_complete || self.cost_estimated_usd.is_some(),
        )
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CostComponents {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<CostTotal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription: Option<CostTotal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unknown: Option<CostTotal>,
}
impl CostComponents {
    pub fn cost_estimated_usd(&self) -> Option<f64> {
        let mut total = CostTotal::default();
        for part in [self.api, self.subscription, self.unknown]
            .into_iter()
            .flatten()
        {
            total.add(part);
        }
        total.cost_estimated_usd
    }

    fn entry(&mut self, billing: Option<Billing>) -> &mut Option<CostTotal> {
        match billing {
            Some(Billing::Api) => &mut self.api,
            Some(Billing::Subscription) => &mut self.subscription,
            None => &mut self.unknown,
        }
    }
    fn add(&mut self, incoming: &Self) {
        for (slot, value) in [
            (&mut self.api, incoming.api),
            (&mut self.subscription, incoming.subscription),
            (&mut self.unknown, incoming.unknown),
        ] {
            if let Some(value) = value {
                slot.get_or_insert_default().add(value);
            }
        }
    }
}

pub fn real_spend_cost(total: CostTotal, components: Option<&CostComponents>) -> CostTotal {
    let Some(parts) = components.filter(|parts| {
        parts.api.is_some() || parts.subscription.is_some() || parts.unknown.is_some()
    }) else {
        return total;
    };
    let mut metered = CostTotal::default();
    for part in [parts.api, parts.unknown].into_iter().flatten() {
        metered.add(part);
    }
    metered
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum CostValidationError {
    #[error("invalid cost components")]
    Components,
    #[error("invalid stage costs")]
    Stages,
}

pub fn validate_cost_components(value: Option<&Value>) -> Result<(), CostValidationError> {
    let valid = value.is_none_or(|value| {
        value.as_object().is_some_and(|parts| {
            parts.iter().all(|(billing, part)| {
                matches!(billing.as_str(), "api" | "subscription" | "unknown")
                    && part.as_object().is_some_and(|part| {
                        let estimate = part.get("cost_estimated_usd");
                        part.len() == 2 + usize::from(estimate.is_some())
                            && estimate.is_none_or(|v| {
                                part.get("cost_complete").and_then(Value::as_bool) == Some(false)
                                    && v.as_f64().is_some_and(valid_amount)
                            })
                            && part
                                .get("cost_usd")
                                .and_then(Value::as_f64)
                                .is_some_and(valid_amount)
                            && part.get("cost_complete").is_some_and(Value::is_boolean)
                    })
            })
        })
    });
    if valid {
        Ok(())
    } else {
        Err(CostValidationError::Components)
    }
}

pub fn validate_stage_costs(value: Option<&Value>) -> Result<(), CostValidationError> {
    let valid = value.is_none_or(|value| {
        value
            .as_array()
            .is_some_and(|items| items.len() <= 100_000 && items.iter().all(valid_stage_cost))
    });
    if valid {
        Ok(())
    } else {
        Err(CostValidationError::Stages)
    }
}

const USAGE_KEYS: [&str; 6] = [
    "input",
    "cache_read",
    "cache_write",
    "output",
    "reasoning",
    "turns",
];
fn valid_stage_cost(value: &Value) -> bool {
    let Some(item) = value.as_object() else {
        return false;
    };
    let optional = |key: &str, f: fn(&Value) -> bool| item.get(key).is_none_or(f);
    item.keys().all(|k| {
        matches!(
            k.as_str(),
            "stage"
                | "model"
                | "usage"
                | "usage_complete"
                | "usage_gaps"
                | "usage_detail_complete"
                | "billing"
                | "backend"
                | "provider"
                | "endpoint"
                | "fallback_from"
                | "cost_reported"
        )
    }) && item
        .get("stage")
        .and_then(Value::as_str)
        .is_some_and(|name| {
            (1..=256).contains(&name.len())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.:/-".contains(&b))
        })
        && item
            .get("model")
            .and_then(Value::as_str)
            .is_some_and(safe_metadata_string)
        && item
            .get("usage")
            .and_then(Value::as_object)
            .is_some_and(|usage| {
                USAGE_KEYS
                    .iter()
                    .all(|key| usage.get(*key).is_some_and(is_safe_non_negative_integer))
                    && usage.keys().all(|key| {
                        USAGE_KEYS.contains(&key.as_str()) || key == "first_turn_cache_read"
                    })
            })
        && optional("usage_complete", Value::is_boolean)
        && optional("usage_gaps", valid_usage_gaps)
        && optional("usage_detail_complete", Value::is_boolean)
        && optional("billing", |v| {
            matches!(v.as_str(), Some("api" | "subscription"))
        })
        && optional("endpoint", |v| {
            v.as_str().is_some_and(is_safe_endpoint_alias)
        })
        && optional("fallback_from", |v| {
            v.as_str().is_some_and(is_safe_endpoint_alias)
        })
        && optional("backend", |v| v.as_str().is_some_and(safe_metadata_string))
        && optional("provider", |v| v.as_str().is_some_and(safe_metadata_string))
        && optional("cost_reported", |v| v.as_f64().is_some_and(valid_amount))
}

fn valid_amount(value: f64) -> bool {
    value.is_finite() && value >= 0.0
}
const MAX_SAFE: u64 = 9_007_199_254_740_991;

fn usage_values(usage: &RunUsage) -> [u64; 6] {
    [
        usage.input,
        usage.cache_read,
        usage.cache_write,
        usage.output,
        usage.reasoning,
        usage.turns,
    ]
}
fn normalize_usage(values: [Option<u64>; 6]) -> (RunUsage, bool) {
    let complete = values.iter().all(Option::is_some);
    let [input, cache_read, cache_write, output, reasoning, turns] =
        values.map(Option::unwrap_or_default);
    (
        RunUsage {
            input,
            cache_read,
            cache_write,
            output,
            reasoning,
            turns,
            first_turn_cache_read: None,
        },
        complete,
    )
}
fn pricing_usage(usage: Option<&RunUsage>) -> (RunUsage, bool) {
    normalize_usage(usage.map_or([None; 6], |usage| {
        usage_values(usage).map(|n| (n <= MAX_SAFE).then_some(n))
    }))
}

/// Route fields are from the actual run, not the model's planned route.
pub fn stage_attempt_cost(mut partial: StageAttemptCost, failed: bool) -> StageAttemptCost {
    let (usage, measured) = pricing_usage(Some(&partial.usage));
    partial.usage = usage;
    partial.usage_complete = Some(!failed && measured && partial.usage_complete != Some(false));
    // Normalized counters cannot certify coverage for invalid measured usage.
    if !measured {
        partial.usage_gaps = None;
    }
    partial
}

/// Use at runner boundaries that carry missing or malformed individual usage counters.
pub fn stage_attempt_cost_from_wire(
    usage: Option<&Value>,
    mut partial: StageAttemptCost,
    failed: bool,
) -> StageAttemptCost {
    let (usage, measured) = normalize_usage(USAGE_KEYS.map(|key| {
        let value = usage?.get(key)?;
        is_safe_non_negative_integer(value).then(|| value.as_f64().unwrap() as u64)
    }));
    partial.usage = usage;
    partial.usage_complete = Some(!failed && measured && partial.usage_complete != Some(false));
    if !measured {
        partial.usage_gaps = None;
    }
    partial
}

/// Capture by dispatch slot, not completion order. The owning runner passes through its original
/// success or error and records only per-attempt accounting/route fields here.
#[derive(Debug, Default)]
pub struct StageCostCapture {
    attempts: Vec<Option<StageAttemptCost>>,
}
#[must_use]
pub struct AttemptSlot(usize);
impl StageCostCapture {
    pub fn dispatch(&mut self) -> AttemptSlot {
        let slot = self.attempts.len();
        self.attempts.push(None);
        AttemptSlot(slot)
    }
    pub fn record(&mut self, slot: AttemptSlot, partial: Option<StageAttemptCost>, failed: bool) {
        self.attempts[slot.0] = Some(match partial {
            Some(partial) => stage_attempt_cost(partial, failed),
            None => stage_attempt_cost_from_wire(None, StageAttemptCost::default(), failed),
        });
    }
    /// Unresolved dispatches conservatively contribute an incomplete attempt.
    pub fn finish(self) -> Vec<StageAttemptCost> {
        self.attempts
            .into_iter()
            .map(|attempt| {
                attempt.unwrap_or_else(|| {
                    stage_attempt_cost_from_wire(None, StageAttemptCost::default(), true)
                })
            })
            .collect()
    }
}

#[derive(Clone, Debug, Default)]
pub struct ReportedCostAccumulator {
    total: Option<f64>,
    incomplete: bool,
}
impl ReportedCostAccumulator {
    pub fn add(&mut self, reported: Option<f64>) {
        match reported.filter(|value| valid_amount(*value)) {
            Some(value) => self.total = Some(self.total.unwrap_or_default() + value),
            None => self.incomplete = true,
        }
    }
    pub fn cost_reported(&self) -> Option<f64> {
        if self.incomplete { None } else { self.total }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PriceSource {
    ProviderReported,
    Local,
    Unpriced,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CalculatedCost {
    pub cost_usd: f64,
    pub priced: bool,
}

pub fn calculate_cost(model: Option<&str>, usage: &RunUsage, prices: &Prices) -> CalculatedCost {
    let Some(price) = model
        .filter(|model| !model.is_empty())
        .and_then(|model| prices.get(model))
    else {
        return CalculatedCost {
            cost_usd: 0.0,
            priced: false,
        };
    };
    CalculatedCost {
        cost_usd: (usage.input as f64 * price.input
            + usage.cache_read as f64 * price.cached_input.unwrap_or(price.input * 0.1)
            + usage.cache_write as f64 * price.cache_write.unwrap_or(price.input)
            + (usage.output as f64 + usage.reasoning as f64) * price.output)
            / 1_000_000.0,
        priced: true,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct AttemptAccounting<'a> {
    pub usage: Option<&'a RunUsage>,
    pub usage_complete: Option<bool>,
    pub usage_gaps: Option<&'a UsageGaps>,
    pub billing: Option<Billing>,
    pub cost_reported: Option<f64>,
}
impl AttemptAccounting<'_> {
    pub fn price(self, model: &str, prices: &Prices) -> (CostTotal, PriceSource) {
        let (usage, measured) = pricing_usage(self.usage);
        let reported = self.cost_reported.filter(|v| {
            self.billing != Some(Billing::Subscription)
                && self.usage_complete != Some(false)
                && valid_amount(*v)
        });
        let (cost_usd, source) = match reported {
            Some(value) => (value, PriceSource::ProviderReported),
            None => {
                let cost = calculate_cost(Some(model), &usage, prices);
                (
                    cost.cost_usd,
                    if cost.priced {
                        PriceSource::Local
                    } else {
                        PriceSource::Unpriced
                    },
                )
            }
        };
        let cost_estimated_usd = self
            .usage_gaps
            .filter(|_| {
                self.usage_complete == Some(false)
                    && (measured || self.usage.is_none())
                    && source == PriceSource::Local
            })
            .map(|gaps| {
                calculate_cost(
                    Some(model),
                    &RunUsage {
                        input: gaps.estimated_input_tokens,
                        output: gaps.estimated_output_tokens,
                        ..Default::default()
                    },
                    prices,
                )
                .cost_usd
            })
            .filter(|amount| valid_amount(*amount));
        (
            CostTotal {
                cost_usd,
                cost_estimated_usd,
                cost_complete: measured
                    && self.usage_complete != Some(false)
                    && source != PriceSource::Unpriced,
            },
            source,
        )
    }
}
impl<'a> From<&'a StageAttemptCost> for AttemptAccounting<'a> {
    fn from(a: &'a StageAttemptCost) -> Self {
        Self {
            usage: Some(&a.usage),
            usage_complete: a.usage_complete,
            usage_gaps: a.usage_gaps.as_ref(),
            billing: a.billing,
            cost_reported: a.cost_reported,
        }
    }
}

#[derive(Debug, Default)]
struct ItemCost {
    total: CostTotal,
    parts: CostComponents,
    unpriced: bool,
}
fn item_cost<'a>(
    model: &str,
    prices: &Prices,
    attempt: AttemptAccounting<'a>,
    attempts: impl Iterator<Item = AttemptAccounting<'a>>,
) -> ItemCost {
    let mut summed = ItemCost::default();
    let mut attempts = attempts.peekable();
    let fallback = attempts.peek().is_none().then_some(attempt);
    for item in attempts.chain(fallback) {
        let (total, source) = item.price(model, prices);
        summed.total.add(total);
        summed
            .parts
            .entry(item.billing)
            .get_or_insert_default()
            .add(total);
        summed.unpriced |= source == PriceSource::Unpriced;
    }
    if attempt.usage_complete == Some(false) {
        summed.total.cost_complete = false;
        for part in [
            &mut summed.parts.api,
            &mut summed.parts.subscription,
            &mut summed.parts.unknown,
        ]
        .into_iter()
        .flatten()
        {
            if part.cost_complete && summed.total.cost_estimated_usd.is_some() {
                part.cost_estimated_usd = Some(0.0);
            }
            part.cost_complete = false;
        }
    }
    summed
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AccountingTotals {
    pub cost_components: Option<CostComponents>,
    pub usage_detail_complete: Option<bool>,
    pub cache_detail_complete: Option<bool>,
    pub measured_cache_input: Option<u64>,
    pub measured_cache_read: Option<u64>,
    pub tokens_input: u64,
    pub tokens_cache_read: u64,
    pub tokens_cache_write: u64,
    pub tokens_output: u64,
    pub tokens_reasoning: u64,
    pub cost: CostTotal,
    pub unpriced_models: Vec<String>,
}
impl AccountingTotals {
    fn add(&mut self, usage: &RunUsage, cost: &ItemCost, model: &str) {
        self.tokens_input += usage.input;
        self.tokens_cache_read += usage.cache_read;
        self.tokens_cache_write += usage.cache_write;
        self.tokens_output += usage.output;
        self.tokens_reasoning += usage.reasoning;
        self.cost.add(cost.total);
        self.cost_components
            .get_or_insert_default()
            .add(&cost.parts);
        if cost.unpriced && !self.unpriced_models.iter().any(|id| id == model) {
            self.unpriced_models.push(model.into());
        }
    }
    fn cache(&mut self, cache_known: bool, details_known: bool, measured: Option<(u64, u64)>) {
        if !cache_known {
            self.cache_detail_complete = Some(false);
        }
        if !details_known {
            self.usage_detail_complete = Some(false);
        }
        if let Some((input, read)) = measured {
            *self.measured_cache_input.get_or_insert_default() += input;
            *self.measured_cache_read.get_or_insert_default() += read;
        }
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct ReviewerUsageCostTotals {
    pub totals: AccountingTotals,
    pub model: String,
    pub variant: Option<Effort>,
    pub runs: usize,
}
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UsageCostTotals {
    pub totals: AccountingTotals,
    pub stage_attempts: Option<Vec<StageCostRecord>>,
    /// Insertion order, like the reference Map; repeated stage keys replace their previous row.
    pub reviewers: Vec<(String, ReviewerUsageCostTotals)>,
}
impl UsageCostTotals {
    pub fn reviewer(&self, key: &str) -> Option<&ReviewerUsageCostTotals> {
        self.reviewers
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, row)| row)
    }
}

pub fn aggregate_instance_costs(
    instances: &[ReviewerInstanceStats],
    models: &ModelStats,
    prices: &Prices,
) -> UsageCostTotals {
    let mut total = UsageCostTotals::default();
    let mut row_indexes = BTreeMap::new();
    for instance in instances {
        let (stage, name) = match instance.reviewer {
            Reviewer::Correctness => (ModelStage::Correctness, "correctness"),
            Reviewer::Guidelines => (ModelStage::Guidelines, "guidelines"),
            Reviewer::Security => (ModelStage::Security, "security"),
            Reviewer::Maintainability => (ModelStage::Maintainability, "maintainability"),
        };
        let model = instance
            .model
            .as_deref()
            .or_else(|| models.get(&stage).map(String::as_str))
            .unwrap_or(name);
        let key = if instance.model.is_none() && instance.classification.is_none() {
            name.into()
        } else {
            let effort = match instance.variant {
                Some(Effort::Low) => "low",
                Some(Effort::Medium) => "medium",
                Some(Effort::High) => "high",
                None => "historical",
            };
            format!(
                "{name}/{model}/{effort}/{}",
                instance.classification.as_deref().unwrap_or("historical")
            )
        };
        let base = AttemptAccounting {
            usage: instance.usage.as_ref(),
            usage_complete: instance.usage_complete,
            usage_gaps: None,
            billing: instance.billing,
            cost_reported: instance.cost_reported,
        };
        let attempts = instance
            .provenance
            .as_ref()
            .and_then(|p| p.attempts.as_deref())
            .filter(|attempts| attempts.iter().any(|a| a.billing.is_some()));
        let cost = item_cost(
            model,
            prices,
            base,
            attempts.into_iter().flatten().map(|a| AttemptAccounting {
                usage: a.usage.as_ref(),
                usage_complete: a.usage_complete,
                usage_gaps: a.usage_gaps.as_ref(),
                billing: a.billing,
                cost_reported: a.cost_reported,
            }),
        );
        let (usage, _) = pricing_usage(base.usage);
        let index = *row_indexes.entry(key.clone()).or_insert_with(|| {
            total.reviewers.push((
                key,
                ReviewerUsageCostTotals {
                    totals: AccountingTotals::default(),
                    model: model.into(),
                    variant: instance.variant,
                    runs: 0,
                },
            ));
            total.reviewers.len() - 1
        });
        let row = &mut total.reviewers[index].1;
        let details = instance.usage_detail_complete != Some(false);
        let cache = instance
            .cache_read_complete
            .unwrap_or(details || instance.cached_input_tokens.is_some());
        let measured = (cache && instance.usage_complete != Some(false))
            .then_some((usage.input, usage.cache_read));
        for totals in [&mut total.totals, &mut row.totals] {
            totals.cache(cache, details, measured);
            totals.add(&usage, &cost, model);
        }
        row.runs += 1;
    }
    sort_unpriced(&mut total);
    total
}

#[derive(Clone, Copy)]
pub struct StageCostInput<'a> {
    pub name: &'a str,
    pub model: &'a str,
    pub usage: &'a RunUsage,
    pub attempts: usize,
    pub usage_complete: Option<bool>,
    pub cost_reported: Option<f64>,
    pub attempt_costs: Option<&'a [StageAttemptCost]>,
}

pub fn aggregate_run_costs(
    instances: &[ReviewerInstanceStats],
    models: &ModelStats,
    prices: &Prices,
    stages: &[StageCostInput<'_>],
) -> UsageCostTotals {
    let mut total = aggregate_instance_costs(instances, models, prices);
    let mut rows: BTreeMap<String, usize> = total
        .reviewers
        .iter()
        .enumerate()
        .map(|(i, (key, _))| (key.clone(), i))
        .collect();
    for stage in stages.iter().filter(|stage| stage.attempts > 0) {
        let cost = item_cost(
            stage.model,
            prices,
            AttemptAccounting {
                usage: Some(stage.usage),
                usage_complete: stage.usage_complete,
                usage_gaps: None,
                billing: None,
                cost_reported: stage.cost_reported,
            },
            stage
                .attempt_costs
                .into_iter()
                .flatten()
                .map(AttemptAccounting::from),
        );
        if let Some(attempts) = stage.attempt_costs.filter(|items| !items.is_empty()) {
            total
                .stage_attempts
                .get_or_insert_default()
                .extend(attempts.iter().cloned().map(|attempt| StageCostRecord {
                    attempt,
                    stage: stage.name.into(),
                    model: stage.model.into(),
                }));
        }
        let mut row = ReviewerUsageCostTotals {
            totals: AccountingTotals::default(),
            model: stage.model.into(),
            variant: None,
            runs: stage.attempts,
        };
        let details = stage
            .attempt_costs
            .is_none_or(|items| items.iter().all(|a| a.usage_detail_complete != Some(false)));
        let measured =
            stage
                .attempt_costs
                .map_or((stage.usage.input, stage.usage.cache_read), |items| {
                    items
                        .iter()
                        .filter(|a| {
                            a.usage_detail_complete != Some(false)
                                && a.usage_complete != Some(false)
                        })
                        .fold((0, 0), |(input, read), a| {
                            (input + a.usage.input, read + a.usage.cache_read)
                        })
                });
        for totals in [&mut total.totals, &mut row.totals] {
            totals.cache(details, details, Some(measured));
            totals.add(stage.usage, &cost, stage.model);
        }
        if let Some(&index) = rows.get(stage.name) {
            total.reviewers[index].1 = row;
        } else {
            rows.insert(stage.name.into(), total.reviewers.len());
            total.reviewers.push((stage.name.into(), row));
        }
    }
    sort_unpriced(&mut total);
    total
}
fn sort_unpriced(total: &mut UsageCostTotals) {
    total
        .totals
        .unpriced_models
        .sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}
