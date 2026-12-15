//! Admission decisions for measured spend, estimates, and run count.
use crate::{output::js_number::fixed, types::Billing};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CostGuardReason {
    Cost,
    Size,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CostGuardDecision {
    pub reason: CostGuardReason,
    pub text: String,
    #[serde(
        rename = "accountingIncomplete",
        skip_serializing_if = "Option::is_none"
    )]
    pub accounting_incomplete: Option<bool>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct CostGuardInput {
    pub force: bool,
    pub planned: usize,
    pub max_planned_runs: usize,
    pub estimated_cost: Option<f64>,
    pub measured_cost: Option<f64>,
    pub measured_cost_complete: Option<bool>,
    pub max_cost: Option<f64>,
}

pub fn select_cost_guard(input: CostGuardInput) -> Option<CostGuardDecision> {
    if let Some(max) = input.max_cost
        && input.measured_cost_complete == Some(false)
    {
        return Some(CostGuardDecision {
            reason: CostGuardReason::Cost,
            text: format!(
                "Refusing further work: observed cost accounting is incomplete, so the ${} limit cannot be established.",
                fixed::<2>(max)
            ),
            accounting_incomplete: Some(true),
        });
    }
    if input.force {
        return None;
    }
    let estimation = input.estimated_cost.unwrap_or_default();
    let measured = input.measured_cost.unwrap_or_default();
    let cost = if estimation.is_nan() || measured.is_nan() {
        f64::NAN
    } else {
        estimation.max(measured)
    };
    if let Some(max) = input.max_cost
        && cost > max
    {
        return Some(CostGuardDecision {
            reason: CostGuardReason::Cost,
            text: format!(
                "Refusing estimated cost ${} (max ${}). Re-run with --force to continue.",
                fixed::<2>(cost),
                fixed::<2>(max)
            ),
            accounting_incomplete: None,
        });
    }
    (input.planned > input.max_planned_runs).then(|| CostGuardDecision {
        reason: CostGuardReason::Size,
        text: format!(
            "Refusing {} planned review runs (max {}). Re-run with --force to continue.",
            input.planned, input.max_planned_runs
        ),
        accounting_incomplete: None,
    })
}

/// Native subscription work is not metered. An absent estimator or unavailable history
/// still leaves any nonempty metered plan unpriced.
pub fn estimated_metered_review_cost<T>(
    reviewers: &[T],
    billing: impl Fn(&T) -> Option<Billing>,
    estimate: impl FnOnce(&[&T]) -> Option<f64>,
) -> Option<f64> {
    let metered: Vec<_> = reviewers
        .iter()
        .filter(|reviewer| billing(reviewer) != Some(Billing::Subscription))
        .collect();
    if metered.is_empty() {
        Some(0.0)
    } else {
        estimate(&metered)
    }
}
