//! Admission using incurred usage, including failed and partial attempts.

use revu_core::{
    cost::{
        AccountingTotals, Prices, StageAttemptCost, StageCostInput, aggregate_run_costs,
        real_spend_cost,
    },
    cost_guard::{CostGuardDecision, CostGuardInput, select_cost_guard},
};

use serde_json::{Map, Value, json};

use crate::stages::gate::GateResult;

pub(crate) fn stage_cost(
    event: &mut Map<String, Value>,
    stage: StageCostInput<'_>,
    prices: &Prices,
) {
    let costs = aggregate_run_costs(&[], &Default::default(), prices, &[stage]);
    let totals = costs.totals;
    event.insert(
        "cost_usd".into(),
        json!(
            totals
                .unpriced_models
                .is_empty()
                .then_some(totals.cost.cost_usd)
        ),
    );
    event.insert("cost_complete".into(), json!(totals.cost.cost_complete));
    if let Some(components) = totals.cost_components {
        event.insert("cost_components".into(), json!(components));
    }
    if let Some(attempts) = costs.stage_attempts {
        event.insert("stage_attempts".into(), json!(attempts));
    }
}

pub(crate) fn add_counts(
    target: &mut revu_core::types::TaskCounts,
    source: &revu_core::types::TaskCounts,
) {
    target.planned += source.planned;
    target.completed += source.completed;
    target.successful += source.successful;
    target.failed += source.failed;
}

pub(crate) struct GateCost<'a> {
    gate: &'a GateResult,
    attempt_costs: Vec<StageAttemptCost>,
}

impl<'a> GateCost<'a> {
    pub(crate) fn new(gate: &'a GateResult) -> Self {
        Self {
            gate,
            attempt_costs: gate
                .attempts
                .iter()
                .map(|attempt| attempt.attempt_cost.clone())
                .collect(),
        }
    }

    pub(crate) fn input<'b>(&'b self, model: &'b str) -> StageCostInput<'b> {
        StageCostInput {
            name: "gate",
            model,
            usage: &self.gate.usage,
            attempts: self.attempt_costs.len(),
            usage_complete: Some(self.gate.usage_complete),
            cost_reported: self.gate.cost_reported,
            attempt_costs: Some(&self.attempt_costs),
        }
    }
}

/// Evaluate only incurred real spend. Planned and estimated work belong to the next
/// admission checkpoint; already-incurred costs and earlier side effects remain recorded.
pub(crate) fn guard(
    totals: &AccountingTotals,
    force: bool,
    cap: Option<f64>,
    post_review: bool,
) -> Option<CostGuardDecision> {
    select_cost_guard(usage_limits(
        totals,
        CostGuardInput {
            force,
            max_cost: cap,
            ..Default::default()
        },
        post_review,
        None,
    ))
}

pub(crate) const RELATED_LIMIT_WARNING: &str =
    "Walkthrough skipped: related duplicate checking reached a budget or quota limit.";

/// Related attempts count for display and admission, but not review refusal.
pub(crate) fn after_equivalence(
    full: &AccountingTotals,
    required: Option<&AccountingTotals>,
    force: bool,
    cap: Option<f64>,
    related_limited: bool,
) -> (Option<CostGuardDecision>, bool) {
    let refusal = guard(required.unwrap_or(full), force, cap, true);
    let omit_walkthrough = refusal.is_none()
        && (related_limited || required.is_some() && guard(full, force, cap, false).is_some());
    (refusal, omit_walkthrough)
}

/// Both totals include walkthrough accounting; only `full` includes related attempts.
pub(crate) fn after_walkthrough(
    full: &AccountingTotals,
    required: Option<&AccountingTotals>,
    force: bool,
    cap: Option<f64>,
) -> Option<CostGuardDecision> {
    guard(required.unwrap_or(full), force, cap, true)
}

pub(crate) fn usage_limits(
    totals: &AccountingTotals,
    limits: CostGuardInput,
    post_review: bool,
    additional: Option<f64>,
) -> CostGuardInput {
    let skip_unpriced = post_review
        && !totals.unpriced_models.is_empty()
        && totals
            .cost_components
            .as_ref()
            .is_none_or(|cost| cost.subscription.is_none());
    let (spend, covered) =
        real_spend_cost(totals.cost, totals.cost_components.as_ref()).for_limit();
    CostGuardInput {
        measured_cost: Some(if skip_unpriced { 0.0 } else { spend }),
        measured_cost_complete: (!skip_unpriced).then_some(covered),
        estimated_cost: additional
            .filter(|_| !skip_unpriced)
            .map(|cost| spend + cost),
        ..limits
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::cost::{CostComponents, CostTotal};

    #[test]
    fn related_accounting_only_guards_walkthrough() {
        let totals = |cost_usd, cost_complete| AccountingTotals {
            cost: CostTotal {
                cost_usd,
                cost_complete,
                cost_estimated_usd: None,
            },
            ..Default::default()
        };
        let required = totals(0.6, true);
        let over = totals(1.2, true);
        let unknown = totals(0.9, false);
        let unpriced = AccountingTotals {
            unpriced_models: ["related-model".to_owned()].into_iter().collect(),
            ..unknown.clone()
        };
        for (full, snapshot, refused, skip) in [
            (&over, Some(&required), false, true),
            (&unknown, Some(&required), false, true),
            (&unpriced, Some(&required), false, true),
            (&required, Some(&required), false, false),
            (&over, Some(&over), true, false),
            (&over, None, true, false),
        ] {
            let (decision, omit_walkthrough) =
                after_equivalence(full, snapshot, false, Some(1.0), false);
            assert_eq!((decision.is_some(), omit_walkthrough), (refused, skip));
        }
    }

    #[test]
    fn related_limit_skips_walkthrough_without_refusing_review() {
        let totals = AccountingTotals::default();
        for limited in [false, true] {
            let (refusal, omit) = after_equivalence(&totals, None, false, None, limited);
            assert!(refusal.is_none());
            assert_eq!(omit, limited);
        }
    }

    #[test]
    fn final_guard_ignores_only_related_cost_and_incompleteness() {
        let totals = |cost_usd, cost_complete| AccountingTotals {
            cost: CostTotal {
                cost_usd,
                cost_complete,
                cost_estimated_usd: None,
            },
            ..Default::default()
        };
        for (full, required, refused) in [
            (
                totals(0.60 + 0.30 + 0.20, true),
                Some(totals(0.60 + 0.20, true)),
                false,
            ),
            (
                totals(0.90 + 0.05 + 0.20, true),
                Some(totals(0.90 + 0.20, true)),
                true,
            ),
            (totals(0.90, false), Some(totals(0.60, true)), false),
            (totals(1.10, true), None, true),
        ] {
            assert_eq!(
                after_walkthrough(&full, required.as_ref(), false, Some(1.0)).is_some(),
                refused
            );
        }
    }

    #[test]
    fn observed_guard_charges_real_spend_and_refuses_unknown_telemetry() {
        let mut totals = AccountingTotals {
            cost_components: Some(CostComponents {
                api: Some(CostTotal {
                    cost_usd: 1.0,
                    cost_complete: true,
                    cost_estimated_usd: None,
                }),
                subscription: Some(CostTotal {
                    cost_usd: 9.0,
                    cost_complete: true,
                    cost_estimated_usd: None,
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(guard(&totals, false, Some(1.0), false).is_none());
        assert!(guard(&totals, false, Some(0.9), false).is_some());
        totals
            .cost_components
            .as_mut()
            .unwrap()
            .api
            .as_mut()
            .unwrap()
            .cost_complete = false;
        let refusal =
            guard(&totals, true, Some(1.0), false).expect("incomplete telemetry must refuse");
        assert_eq!(refusal.accounting_incomplete, Some(true));
    }
}
