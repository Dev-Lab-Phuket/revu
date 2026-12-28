//! Engine-side optional admission and accounting; no review command dispatch.

use std::collections::HashMap;

use revu_core::{
    cost::{AccountingTotals, Prices, aggregate_run_costs, real_spend_cost},
    cost_guard::{CostGuardInput, estimated_metered_review_cost, select_cost_guard},
    types::{Billing, ModelStats, TaskCounts},
};
use serde_json::{Value, json};

use super::{
    EquivalenceEligibility, EquivalentGroup, PairVerdict, canonical_finding_key, index_findings,
    join_related, nearby_edges, nearby_groups, prepare_equivalence_pairs, prepare_related_pairs,
    render_groups, same_edges,
};
use crate::{
    runner::contracts::{RunError, RunFailure, Runner},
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
    /// Verifier accounting after nearby work, before any related attempt.
    pub required_accounting: Option<StageAccounting>,
    pub related_limited: bool,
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
    let posted = filter.posted;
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
            required_accounting: None,
            related_limited: false,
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
    let batches = pairs.pairs.chunks(EQUIVALENCE_LIMITS.batch_pairs);
    execution.plan(base_tasks, base_verifier_tasks, batches.len());
    let mut judgments = HashMap::new();
    let mut requests = 0;
    let mut settled_plans = 0;
    let mut nearby_refused = false;
    let mut reasons = Vec::new();
    if pairs.omitted > 0 {
        reasons.push("candidate evidence or pair limit omitted work");
    }
    let planned = batches.len();
    for (index, batch) in batches.enumerate() {
        if options.cancel.is_cancelled() {
            return Err(RunFailure {
                kind: RunError::Aborted,
                meta: Default::default(),
            }
            .into());
        }
        if !execution.admit(
            planned - index,
            requests,
            runner.billing_for_model(options.model),
        ) {
            nearby_refused = true;
            reasons.push("optional admission refused");
            execution.plan(base_tasks, base_verifier_tasks, settled_plans);
            break;
        }
        (execution.emit)(json!({ "type": "stage.started", "stage": "equivalence" }));
        match run_equivalence_stage(batch, runner, options).await {
            Ok(result) => {
                nearby_refused |= result.admission_refused;
                execution.account(options.model, &result);
                requests += result.accounting.attempt_costs.len();
                settled_plans += result.task_counts.planned as usize;
                if !result.complete && !reasons.contains(&"incomplete equivalence response") {
                    reasons.push("incomplete equivalence response");
                }
                judgments.extend(result.judgments);
            }
            Err(error) => {
                execution.account(options.model, &error.partial);
                return Err(error.into());
            }
        }
    }
    let indexed = index_findings(&prepared.candidates);
    let nearby = nearby_edges(&indexed, &pairs, &judgments);
    let groups = nearby_groups(&indexed, &nearby);
    let capacity = if nearby_refused {
        0
    } else {
        (EQUIVALENCE_LIMITS.pairs - pairs.pairs.len())
            .min((EQUIVALENCE_LIMITS.requests - planned) * EQUIVALENCE_LIMITS.batch_pairs)
    };
    let (related, found) = prepare_related_pairs(
        root,
        &groups.groups,
        &pairs.eligibility,
        posted,
        policy,
        capacity,
    );
    let mut related_judgments = HashMap::new();
    let nearby_requests = requests;
    let required_accounting = (!related.is_empty()).then(|| execution.verifier.clone());
    let mut related_limited = false;
    for batch in related.chunks(EQUIVALENCE_LIMITS.batch_pairs) {
        if !execution.admit(1, requests, runner.billing_for_model(options.model)) {
            related_limited = true;
            break;
        }
        let result = run_equivalence_stage(batch, runner, options).await;
        let outcome = result.as_ref().unwrap_or_else(|error| &error.partial);
        if !outcome.requests.is_empty() {
            requests += outcome.requests.len();
            settled_plans += outcome.requests.len();
            execution.plan(base_tasks, base_verifier_tasks, settled_plans);
            (execution.emit)(json!({ "type": "stage.started", "stage": "equivalence" }));
            execution.account(options.model, outcome);
        }
        let result = result?;
        related_limited |= result.related_limited;
        related_judgments.extend(result.judgments);
        if !result.complete {
            break;
        }
    }
    if found != 0 && options.cancel.is_cancelled() {
        return Err(RunFailure {
            kind: RunError::Aborted,
            meta: Default::default(),
        }
        .into());
    }
    let answered = related_judgments.len();
    let related_edges = same_edges(&related, &related_judgments, &pairs.eligibility, |key| {
        groups.membership.contains_key(key)
    });
    let groups = render_groups(
        join_related(groups, &nearby, &related_edges),
        &pairs.eligibility,
        |f| prepared.inline_eligible(f),
    );
    judgments.extend(related_judgments);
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
        } else if pairs.pairs.is_empty() && answered == 0 {
            if found == 0 { "not-needed" } else { "skipped" }
        } else {
            "complete"
        },
        reasons,
        selected_pairs: pairs.pairs.len() + answered,
        omitted_pairs: pairs.omitted + found - answered,
        requests,
        required_accounting: required_accounting.filter(|_| requests != nearby_requests),
        related_limited,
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
