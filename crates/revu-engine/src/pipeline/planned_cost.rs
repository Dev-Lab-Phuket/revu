//! Chargeable plan counts at the pre-review and post-review checkpoints.

use revu_core::{
    cost::{AccountingTotals, Prices},
    cost_guard::{CostGuardDecision, CostGuardInput, select_cost_guard},
    plan_guard::{PostReviewPlan, post_review_run_count},
};

use revu_core::plan_guard::VERIFY_BATCH_SIZE;

#[derive(Clone, Copy, Default)]
pub(crate) struct ReviewPlan {
    pub gate: usize,
    pub fresh: usize,
    pub logical_review: usize,
    pub fix_check: usize,
    pub verify: bool,
    pub walkthrough: bool,
    pub findings: usize,
    /// None reserves the pre-review floor; Some(0) means no inventory is needed.
    pub inventory_runs: Option<usize>,
}

impl ReviewPlan {
    fn post_review(&self) -> usize {
        if let Some(inventory) = self
            .inventory_runs
            .filter(|_| self.verify && self.fresh > 0)
        {
            inventory + self.findings.div_ceil(VERIFY_BATCH_SIZE) + usize::from(self.walkthrough)
        } else {
            post_review_run_count(PostReviewPlan {
                verify: self.verify,
                fresh_review_runs: self.fresh,
                walkthrough: self.walkthrough,
                ..Default::default()
            })
        }
    }

    pub(crate) fn chargeable(&self) -> usize {
        self.gate + self.fresh + self.fix_check + self.post_review()
    }

    pub(crate) fn logical(&self) -> usize {
        self.gate + self.logical_review + self.fix_check + self.post_review()
    }

    pub(crate) fn guard(&self, limits: CostGuardInput) -> Option<CostGuardDecision> {
        select_cost_guard(CostGuardInput {
            planned: self.chargeable(),
            ..limits
        })
    }

    pub(crate) fn admit_post_review(
        &self,
        limits: CostGuardInput,
        totals: &AccountingTotals,
        estimate: impl FnOnce(usize) -> Option<f64>,
    ) -> Option<CostGuardDecision> {
        super::observed_cost::guard(totals, limits.force, limits.max_cost, true).or_else(|| {
            let additional = limits.max_cost.and_then(|_| estimate(self.post_review()));
            self.guard(super::observed_cost::usage_limits(
                totals, limits, true, additional,
            ))
        })
    }
}

pub(crate) fn estimated_followups(
    count: usize,
    metered: bool,
    model: &str,
    prices: &Prices,
    state: Option<&crate::state::StateDb>,
    repo: &str,
) -> Option<f64> {
    if count == 0 || !metered {
        return Some(0.0);
    }
    crate::cli::review_history::median_task_cost(state?, repo, "verifier", model, prices)
        .ok()
        .flatten()
        .map(|median| median * count as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn post_review_reserves_estimated_followups_against_incurred_spend() {
        let plan = ReviewPlan {
            fresh: 1,
            verify: true,
            inventory_runs: Some(0),
            findings: 1,
            ..Default::default()
        };
        let mut totals = AccountingTotals::default();
        totals.cost.cost_usd = 0.4;
        totals.cost.cost_complete = true;
        let limits = CostGuardInput {
            max_planned_runs: 10,
            max_cost: Some(1.0),
            ..Default::default()
        };
        let refusal = plan
            .admit_post_review(limits, &totals, |runs| {
                assert_eq!(runs, 1);
                Some(0.7)
            })
            .expect("combined estimate must refuse");
        assert_eq!(refusal.reason, revu_core::cost_guard::CostGuardReason::Cost);
        assert!(
            plan.admit_post_review(limits, &totals, |_| Some(0.5))
                .is_none()
        );
    }

    #[test]
    fn planned_gate_and_post_review_floor_count_before_dispatch() {
        let mut plan = ReviewPlan {
            gate: 1,
            fresh: 2,
            logical_review: 4,
            fix_check: 1,
            verify: true,
            walkthrough: true,
            findings: 0,
            inventory_runs: None,
        };
        assert_eq!(plan.chargeable(), 7);
        assert_eq!(plan.logical(), 9);
        let limits = CostGuardInput {
            max_planned_runs: 6,
            ..Default::default()
        };
        assert!(plan.guard(limits).is_some());
        plan.inventory_runs = Some(0);
        assert_eq!(plan.chargeable(), 5);
        assert!(plan.guard(limits).is_none());
    }
}
