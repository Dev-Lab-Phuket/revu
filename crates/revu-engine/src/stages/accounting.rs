//! Shared stage accounting from actual Direct runner metadata.

use revu_core::cost::{
    ReportedCostAccumulator, StageAttemptCost, StageCostInput, stage_attempt_cost,
};

use crate::runner::contracts::{RunMeta, RunUsage};

#[derive(Clone, Debug)]
pub struct StageAccounting {
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub tokens_est: u64,
    pub steps: usize,
    pub attempt_costs: Vec<StageAttemptCost>,
    reported: ReportedCostAccumulator,
}

impl Default for StageAccounting {
    fn default() -> Self {
        Self {
            usage: RunUsage::default(),
            usage_complete: true,
            tokens_est: 0,
            steps: 0,
            attempt_costs: Vec::new(),
            reported: ReportedCostAccumulator::default(),
        }
    }
}

impl StageAccounting {
    pub fn cost_reported(&self) -> Option<f64> {
        self.reported.cost_reported()
    }

    pub fn from_verified(verified: &super::verify::VerifyStageResult) -> Self {
        let mut result = Self::default();
        for attempt in &verified.attempts {
            result.record(&attempt.meta, attempt.interrupted);
        }
        result.usage_complete &= verified.usage_complete;
        result
    }

    pub fn cost_input<'a>(&'a self, name: &'a str, model: &'a str) -> StageCostInput<'a> {
        StageCostInput {
            name,
            model,
            usage: &self.usage,
            attempts: self.attempt_costs.len(),
            usage_complete: Some(self.usage_complete),
            cost_reported: self.cost_reported(),
            attempt_costs: Some(&self.attempt_costs),
        }
    }

    pub(crate) fn record(&mut self, meta: &RunMeta, failed: bool) {
        self.reported.add(meta.cost_reported);
        self.usage_complete &= !failed && meta.usage_complete;
        self.steps += meta.steps;
        self.attempt_costs.push(attempt_cost(meta, failed));
        add_usage(&mut self.usage, &meta.usage);
        self.tokens_est += meta.usage.input
            + meta.usage.cache_read
            + meta.usage.cache_write
            + meta.usage.output
            + meta.usage.reasoning;
    }

    pub(crate) fn extend(&mut self, other: &Self) {
        add_usage(&mut self.usage, &other.usage);
        self.tokens_est += other.tokens_est;
        self.steps += other.steps;
        self.usage_complete &= other.usage_complete;
        for attempt in &other.attempt_costs {
            self.reported.add(attempt.cost_reported);
        }
        self.attempt_costs
            .extend(other.attempt_costs.iter().cloned());
    }
}

pub(super) fn attempt_cost(meta: &RunMeta, failed: bool) -> StageAttemptCost {
    stage_attempt_cost(
        StageAttemptCost {
            usage: RunUsage {
                first_turn_cache_read: None,
                ..meta.usage.clone()
            },
            usage_complete: Some(meta.usage_complete),
            usage_gaps: meta.usage_gaps.clone(),
            usage_detail_complete: meta.usage_details_complete,
            billing: meta.billing,
            backend: meta.backend.map(str::to_owned),
            provider: meta.provider.clone(),
            endpoint: meta.endpoint.clone(),
            fallback_from: meta.fallback_from.clone(),
            cost_reported: meta.cost_reported,
        },
        failed,
    )
}

pub(super) fn add_usage(total: &mut RunUsage, next: &RunUsage) {
    total.input += next.input;
    total.cache_read += next.cache_read;
    total.cache_write += next.cache_write;
    total.output += next.output;
    total.reasoning += next.reasoning;
    total.turns += next.turns;
}
