//! Engine-side optional admission and accounting; no review command dispatch.

use std::collections::HashMap;

use revu_core::{
    cost::{AccountingTotals, Prices, aggregate_run_costs, real_spend_cost},
    cost_guard::{CostGuardInput, estimated_metered_review_cost, select_cost_guard},
    types::{Billing, ModelStats, TaskCounts},
};
use serde_json::{Value, json};

use super::{
    EquivalenceEligibility, EquivalentGroup, PairVerdict, canonical_finding_key,
    group_equivalent_findings, prepare_equivalence_pairs,
};
use crate::{
    runner::{
        admission::AdmissionError,
        codex_admission,
        contracts::{RunError, RunFailure, Runner},
    },
    stages::{
        accounting::StageAccounting,
        equivalence::{
            EquivalenceRunOptions, EquivalenceStageFailure, EquivalenceStageResult,
            run_equivalence_stage,
        },
        equivalence_source::EQUIVALENCE_LIMITS,
        filter::{
            FilterError, FilterInput, FilteredFindings, FindingGroup, finalize_findings,
            prepare_findings,
        },
    },
    tools::policy::ToolPolicy,
};

pub struct EquivalenceExecution<'a> {
    pub verifier: &'a mut StageAccounting,
    pub verifier_tasks: &'a mut TaskCounts,
    pub task_counts: &'a mut TaskCounts,
    pub base_planned: usize,
    pub max_planned_runs: usize,
    pub max_cost: Option<f64>,
    pub walkthrough: bool,
    pub models: &'a ModelStats,
    pub prices: &'a Prices,
    /// Other stages plus the current verifier aggregate, which includes settled equivalence work.
    pub observed: &'a dyn Fn(&StageAccounting) -> AccountingTotals,
    pub estimate: &'a dyn Fn(usize) -> Option<f64>,
    pub plan_changed: &'a mut dyn FnMut(u64),
    pub emit: &'a mut dyn FnMut(Value),
}

#[derive(Debug)]
pub struct DuplicateCheck {
    pub filtered: FilteredFindings,
    pub groups: Vec<EquivalentGroup>,
    pub status: &'static str,
    pub reasons: Vec<&'static str>,
    pub selected_pairs: usize,
    pub omitted_pairs: usize,
    pub requests: usize,
    pub same: usize,
    pub different: usize,
    pub unsure: usize,
}

#[derive(Debug, thiserror::Error)]
pub enum DuplicateCheckError {
    #[error(transparent)]
    Filter(#[from] FilterError),
    #[error(transparent)]
    Execution(#[from] EquivalenceStageFailure),
    #[error(transparent)]
    Cancelled(#[from] RunFailure),
}

pub async fn coordinate_finding_equivalence(
    filter: FilterInput<'_>,
    verify: bool,
    eligibility: &HashMap<String, EquivalenceEligibility>,
    policy: &ToolPolicy,
    runner: &mut dyn Runner,
    options: &EquivalenceRunOptions<'_>,
    execution: &mut EquivalenceExecution<'_>,
) -> Result<DuplicateCheck, DuplicateCheckError> {
    let root = filter.cwd;
    let originals = filter.findings;
    let prepared = prepare_findings(filter)?;
    let base_tasks = execution.task_counts.planned;
    let base_verifier_tasks = execution.verifier_tasks.planned;
    if !verify {
        execution.plan(base_tasks, base_verifier_tasks, 0);
        return Ok(DuplicateCheck {
            filtered: finalize_findings(prepared, None),
            groups: Vec::new(),
            status: "disabled",
            reasons: Vec::new(),
            selected_pairs: 0,
            omitted_pairs: 0,
            requests: 0,
            same: 0,
            different: 0,
            unsure: 0,
        });
    }
    let mut by_content = HashMap::new();
    for finding in originals {
        let mut identity = finding.clone();
        identity.fingerprint = Some(String::new());
        let receipt = eligibility.get(&canonical_finding_key(finding));
        by_content
            .entry(canonical_finding_key(&identity))
            .and_modify(|prior: &mut Option<&EquivalenceEligibility>| {
                if receipt.is_none() {
                    *prior = None;
                }
            })
            .or_insert(receipt);
    }
    let rebound: HashMap<_, _> = prepared
        .candidates
        .iter()
        .filter_map(|f| {
            let mut identity = f.clone();
            identity.fingerprint = Some(String::new());
            let proof = by_content
                .get(&canonical_finding_key(&identity))
                .copied()
                .flatten()?;
            Some((canonical_finding_key(f), proof.clone()))
        })
        .collect();
    let pairs = prepare_equivalence_pairs(root, &prepared.candidates, &rebound, policy);
    // Related pairs are optional, so they never share a request with nearby ones
    // and one that is refused or answered badly does not make the check incomplete.
    let (nearby, related) = pairs
        .pairs
        .split_at(pairs.pairs.partition_point(|p| p.related_source.is_none()));
    let nearby = nearby.chunks(EQUIVALENCE_LIMITS.batch_pairs);
    let required = nearby.len();
    let batches = nearby.chain(related.chunks(EQUIVALENCE_LIMITS.batch_pairs));
    execution.plan(
        base_tasks,
        base_verifier_tasks,
        required + related.len().div_ceil(EQUIVALENCE_LIMITS.batch_pairs),
    );
    let mut judgments = HashMap::new();
    let mut requests = 0;
    let mut settled_plans = 0;
    let mut reasons = Vec::new();
    if pairs.omitted > 0 {
        reasons.push("candidate evidence or pair limit omitted work");
    }
    for (index, batch) in batches.enumerate() {
        if options.cancel.is_cancelled() {
            return Err(RunFailure {
                kind: RunError::Aborted,
                meta: Default::default(),
            }
            .into());
        }
        if !execution.admit(
            required.saturating_sub(index).max(1),
            requests,
            runner.billing_for_model(options.model),
        ) {
            if index < required {
                reasons.push("optional admission refused");
            }
            execution.plan(base_tasks, base_verifier_tasks, settled_plans);
            break;
        }
        (execution.emit)(json!({ "type": "stage.started", "stage": "equivalence" }));
        match run_equivalence_stage(batch, runner, options).await {
            Ok(result) => {
                execution.account(options.model, &result);
                requests += result.accounting.attempt_costs.len();
                settled_plans += result.task_counts.planned as usize;
                if !result.complete
                    && index < required
                    && !reasons.contains(&"incomplete equivalence response")
                {
                    reasons.push("incomplete equivalence response");
                }
                judgments.extend(result.judgments);
            }
            Err(error) => {
                execution.account(options.model, &error.partial);
                // A budget or quota refusal only ends the optional work. Anything
                // else, such as lost ownership or bad credentials, stops the run.
                let refused = matches!(
                    error.cause.kind,
                    RunError::Policy(AdmissionError::Budget)
                        | RunError::CodexExhausted(_)
                        | RunError::SubscriptionAdmission(
                            codex_admission::AdmissionError::Deferred(_)
                        )
                );
                if index < required || options.cancel.is_cancelled() || !refused {
                    return Err(error.into());
                }
                requests += error.partial.accounting.attempt_costs.len();
                settled_plans += error.partial.task_counts.planned as usize;
                execution.plan(base_tasks, base_verifier_tasks, settled_plans);
                break;
            }
        }
    }
    // Optional pairs without an answer were skipped, not checked.
    let skipped = related
        .iter()
        .filter(|pair| !judgments.contains_key(&pair.id))
        .count();
    let groups = group_equivalent_findings(&prepared.candidates, &pairs, &judgments, |f| {
        prepared.inline_eligible(f)
    });
    let filtered = finalize_findings(
        prepared,
        Some(
            groups
                .iter()
                .map(|group| FindingGroup {
                    finding: group.finding.clone(),
                    fingerprints: group.fingerprints.clone(),
                })
                .collect(),
        ),
    );
    Ok(DuplicateCheck {
        filtered,
        groups,
        status: if !reasons.is_empty() {
            "incomplete"
        } else if judgments.is_empty() {
            "not-needed"
        } else {
            "complete"
        },
        reasons,
        selected_pairs: pairs.pairs.len() - skipped,
        omitted_pairs: pairs.omitted + pairs.related_omitted + skipped,
        requests,
        same: judgments
            .values()
            .filter(|v| **v == PairVerdict::Same)
            .count(),
        different: judgments
            .values()
            .filter(|v| **v == PairVerdict::Different)
            .count(),
        unsure: judgments
            .values()
            .filter(|v| **v == PairVerdict::Unsure)
            .count(),
    })
}

impl EquivalenceExecution<'_> {
    fn plan(&mut self, base: u64, verifier_base: u64, requests: usize) {
        self.task_counts.planned = base + requests as u64;
        self.verifier_tasks.planned = verifier_base + requests as u64;
        (self.plan_changed)(self.task_counts.planned);
    }

    fn admit(&self, remaining: usize, started: usize, billing: Option<Billing>) -> bool {
        let observed = (self.observed)(self.verifier);
        let spent = real_spend_cost(observed.cost, observed.cost_components.as_ref());
        let reserved = remaining + usize::from(self.walkthrough);
        let estimate =
            estimated_metered_review_cost(&[reserved], |_| billing, |_| (self.estimate)(reserved));
        select_cost_guard(CostGuardInput {
            planned: self.base_planned + remaining + started,
            max_planned_runs: self.max_planned_runs,
            estimated_cost: estimate.map(|estimate| spent.cost_usd + estimate),
            measured_cost: Some(spent.cost_usd),
            measured_cost_complete: Some(spent.cost_complete),
            max_cost: self.max_cost,
            force: false,
        })
        .is_none()
            && !(self.max_cost == Some(0.0) && billing != Some(Billing::Subscription))
    }

    fn account(&mut self, model: &str, result: &EquivalenceStageResult) {
        self.verifier.extend(&result.accounting);
        for counts in [&mut *self.task_counts, &mut *self.verifier_tasks] {
            counts.completed += result.task_counts.completed;
            counts.successful += result.task_counts.successful;
            counts.failed += result.task_counts.failed;
        }
        if let Some(request) = result.requests.first() {
            let stage = result.accounting.cost_input("equivalence", model);
            let cost = aggregate_run_costs(&[], self.models, self.prices, &[stage])
                .totals
                .cost;
            (self.emit)(json!({
                "type": "task.completed", "reviewer": "verifier", "task_id": format!("equivalence:{}", request.payload_digest),
                "model": model, "chunk": 1, "sample": 1, "completed": self.verifier_tasks.completed,
                "total": self.verifier_tasks.planned, "duration_ms": 0, "findings_n": 0, "usage": result.accounting.usage,
                "tokens_est": result.accounting.tokens_est, "cost_usd": cost.cost_complete.then_some(cost.cost_usd), "remaining_est_ms": 0,
            }));
        }
        (self.emit)(
            json!({ "type": "stage.completed", "stage": "equivalence", "counts": {
                "requests": result.accounting.attempt_costs.len(), "failed": result.task_counts.failed,
            }}),
        );
    }
}
