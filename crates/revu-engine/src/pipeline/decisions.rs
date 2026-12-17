//! Shared gate planning and projection into the review chunker.

use std::collections::{BTreeMap, HashSet};

use revu_core::{
    cost::{Prices, StageCostInput},
    profile::{ReviewScope, exceeds_source_sample_threshold, matching_security_paths},
    types::{EffectiveProfile, ReviewInput, RiskReport},
};
use serde_json::{Value, json};

use super::observed_cost::stage_cost;

use crate::{
    input::{
        chunk::{ChunkOptions, RulesByFile, Treatment},
        selection::FileClassification,
    },
    stages::{
        delta::DeltaClassification,
        gate::{
            GateFilesInput, GateMode, GateOptions, GatePlan, GateResult, GateTreatment, gate_files,
            gate_treatments, hunk_treatment, plan_gate,
        },
        review::ReviewRouting,
    },
};

pub(crate) struct RoutingInput<'a, 'r> {
    pub comparison: &'a ReviewInput,
    pub classifications: &'a BTreeMap<String, FileClassification>,
    pub scoped_paths: Option<&'a HashSet<String>>,
    pub profile: &'a EffectiveProfile,
    pub scan: bool,
    pub risk_only: bool,
    pub risk: Option<&'r RiskReport>,
    pub security_patterns: &'a [String],
    pub rules: RulesByFile,
}

pub(crate) fn routing<'r>(input: RoutingInput<'_, 'r>) -> ReviewRouting<'r> {
    let comparison = input.comparison;
    let large = !input.scan
        && exceeds_source_sample_threshold(
            ReviewScope {
                changed_files: &comparison.changed_files,
                hunks: &comparison.hunks,
            },
            |path| input.classifications.get(path) == Some(&FileClassification::Source),
            input.profile,
            input.scoped_paths,
        );
    ReviewRouting {
        large_pr: large,
        single_sample_correctness: input.scan || large,
        risk_only_second_sample: input.risk_only,
        risk: input.risk,
        security_paths: matching_security_paths(input.security_patterns, &comparison.changed_files)
            .into_iter()
            .map(str::to_owned)
            .collect(),
        rules: input.rules,
    }
}

async fn plan(files: &GateFilesInput<'_>, options: &GateOptions<'_>) -> GatePlan {
    if (options.mode == GateMode::Off && options.decision.is_none())
        || options.force
        || !matches!(options.profile, "standard" | "quick")
    {
        return plan_gate(&[], options).await;
    }
    let files = gate_files(files);
    let candidates: Vec<_> = files.iter().map(|file| file.candidate()).collect();
    plan_gate(&candidates, options).await
}

/// Freeze only routes that can dispatch. The baseline roster is also used to
/// reserve the mandatory no-cache review work before issuing a gate request.
pub(crate) async fn baseline<'a>(
    input: &crate::stages::review::ReviewPlanInput<'a>,
) -> crate::stages::review::PlannedReviews<'a> {
    crate::stages::review::plan_review_tasks(&crate::stages::review::ReviewPlanInput {
        decisions: None,
        ..*input
    })
    .await
}

pub(crate) fn gate_files_input<'a>(
    input: &'a ReviewInput,
    prepared: &crate::input::git::local::PreparedInput,
    classifications: &BTreeMap<String, FileClassification>,
    routing: &ReviewRouting<'a>,
) -> GateFilesInput<'a> {
    use revu_core::input::repo_contracts::ChangeStatus;
    GateFilesInput {
        paths: &input.changed_files,
        hunks: &input.hunks,
        classifications: classifications.clone(),
        blobs: prepared.head_blobs.clone().unwrap_or_default(),
        risk: routing.risk.map_or(&[], |report| report.entries.as_slice()),
        rules: routing
            .rules
            .iter()
            .map(|(path, rules)| {
                (
                    path.clone(),
                    rules.iter().map(|rule| rule.rule_id.clone()).collect(),
                )
            })
            .collect(),
        security_paths: routing.security_paths.iter().cloned().collect(),
        new_files: prepared
            .prepared_changes
            .iter()
            .filter(|change| change.status == ChangeStatus::Added)
            .filter_map(|change| change.new_path.clone())
            .collect(),
        ..Default::default()
    }
}

#[derive(Default)]
pub(crate) struct GateExecution {
    pub gate: GateResult,
    pub stop: Option<crate::stages::gate::GateStopCause>,
    pub tokens: Vec<u64>,
    pub refusal: Option<revu_core::cost_guard::CostGuardDecision>,
}

pub(crate) async fn run_gate(
    files: &GateFilesInput<'_>,
    options: &GateOptions<'_>,
    runner: &mut dyn crate::runner::contracts::Runner,
    timeout: std::time::Duration,
    cancel: &tokio_util::sync::CancellationToken,
    limits: revu_core::cost_guard::CostGuardInput,
) -> std::io::Result<GateExecution> {
    let plan = plan_cancellable(files, options, cancel).await?;
    let refusal = (plan.result.planned > 0)
        .then(|| {
            revu_core::cost_guard::select_cost_guard(revu_core::cost_guard::CostGuardInput {
                planned: plan.result.planned + limits.planned,
                ..limits
            })
        })
        .flatten();
    if refusal.is_some() || plan.batches().is_empty() {
        return Ok(GateExecution {
            gate: plan.result,
            stop: None,
            tokens: vec![],
            refusal,
        });
    }
    Ok(dispatch(plan, options, runner, timeout, cancel).await)
}

pub(crate) async fn dispatch(
    plan: GatePlan,
    options: &GateOptions<'_>,
    runner: &mut dyn crate::runner::contracts::Runner,
    timeout: std::time::Duration,
    cancel: &tokio_util::sync::CancellationToken,
) -> GateExecution {
    let (result, tokens) = execute(plan, options, runner, timeout, cancel).await;
    let (gate, stop) = match result {
        Ok(gate) => (gate, None),
        Err(stopped) => (*stopped.result, Some(stopped.cause)),
    };
    GateExecution {
        gate,
        stop,
        tokens,
        refusal: None,
    }
}

pub(crate) async fn plan_cancellable(
    files: &GateFilesInput<'_>,
    options: &GateOptions<'_>,
    cancel: &tokio_util::sync::CancellationToken,
) -> std::io::Result<GatePlan> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            options.cancellation.cancel();
            super::cancellation::check(cancel)?;
            unreachable!()
        },
        result = plan(files, options) => Ok(result),
    }
}

async fn execute(
    plan: GatePlan,
    options: &GateOptions<'_>,
    runner: &mut dyn crate::runner::contracts::Runner,
    timeout: std::time::Duration,
    cancel: &tokio_util::sync::CancellationToken,
) -> (
    Result<GateResult, crate::stages::gate::GateStopped>,
    Vec<u64>,
) {
    let mut tokens = Vec::new();
    let result = {
        let run =
            crate::stages::gate::execute_gate_with_tokens(plan, options, runner, timeout, |n| {
                tokens.push(n)
            });
        tokio::pin!(run);
        tokio::select! {
            biased;
            _ = cancel.cancelled() => { options.cancellation.cancel(); run.await },
            result = &mut run => result,
        }
    };
    (result, tokens)
}

pub(crate) fn gate_mode(value: Option<&str>) -> GateMode {
    match value {
        Some("on") => GateMode::On,
        Some("shadow") => GateMode::Shadow,
        _ => GateMode::Off,
    }
}

pub(crate) fn task_events<'a>(
    gate: &'a GateResult,
    attempt_tokens: &'a [u64],
    model: &'a str,
    prices: &'a Prices,
) -> impl Iterator<Item = Value> + 'a {
    assert_eq!(gate.attempts.len(), attempt_tokens.len());
    gate.attempts.iter().zip(attempt_tokens).enumerate().map(move |(index, (batch, tokens_est))| {
        let mut event = json!({"type": "task.completed", "reviewer": "verifier", "chunk": index + 1,
            "chunk_id": "gate", "task_id": batch.task_id, "failed": batch.failure.is_some(),
            "sample": 1, "duration_ms": 0, "findings_n": 0, "completed": index + 1,
            "total": gate.planned, "usage": batch.usage, "tokens_est": tokens_est,
            "remaining_est_ms": 0, "model": model, "classification": "gate"});
        let event_fields = event.as_object_mut().expect("gate task event object");
        if let Some(failure) = &batch.failure {
            event_fields.insert("failure".into(), json!(failure));
        }
        stage_cost(
            event_fields,
            StageCostInput {
                name: "gate",
                model,
                usage: &batch.usage,
                attempts: 1,
                usage_complete: Some(batch.usage_complete),
                cost_reported: batch.cost_reported,
                attempt_costs: Some(std::slice::from_ref(&batch.attempt_cost)),
            },
            prices,
        );
        event
    })
}

#[derive(Default)]
pub(crate) struct GateChunkTreatments {
    files: BTreeMap<String, Treatment>,
    hunks: BTreeMap<usize, Treatment>,
}

impl GateChunkTreatments {
    pub(crate) fn new(
        input: &ReviewInput,
        gate: &GateResult,
        mode: GateMode,
        delta: Option<&DeltaClassification>,
    ) -> Self {
        let treatments = gate_treatments(&gate.verdicts, mode == GateMode::On);
        let hunks = input
            .hunks
            .iter()
            .enumerate()
            .filter_map(|(index, hunk)| {
                let treatment = treatments.get(&hunk.file).copied();
                let fix_local = delta.is_some_and(|delta| delta.light_override(index));
                (treatment.is_some() || fix_local).then(|| {
                    (
                        index,
                        to_chunk(hunk_treatment(treatment, false, delta, index)),
                    )
                })
            })
            .collect();
        let files = treatments
            .into_iter()
            .map(|(path, treatment)| (path, to_chunk(treatment)))
            .collect();
        Self { files, hunks }
    }

    pub(crate) fn summary(&self, gate: &GateResult) -> Option<crate::output::summary::GateOptions> {
        (!self.files.is_empty() || gate.planned > 0).then(|| crate::output::summary::GateOptions {
            skipped: self
                .files
                .values()
                .filter(|t| **t == Treatment::Skip)
                .count() as u64,
            light: self
                .files
                .values()
                .filter(|t| **t == Treatment::Light)
                .count() as u64,
            memo_hits: gate.memo_hits as u64,
        })
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.files.is_empty() && self.hunks.is_empty()
    }

    pub(crate) fn files(&self) -> Option<&BTreeMap<String, Treatment>> {
        (!self.files.is_empty()).then_some(&self.files)
    }

    pub(crate) fn apply<'a>(&'a self, options: ChunkOptions<'a>) -> ChunkOptions<'a> {
        ChunkOptions {
            file_treatments: (!self.files.is_empty())
                .then_some(&self.files)
                .or(options.file_treatments),
            hunk_treatments: (!self.hunks.is_empty())
                .then_some(&self.hunks)
                .or(options.hunk_treatments),
            ..options
        }
    }
}

fn to_chunk(treatment: GateTreatment) -> Treatment {
    match treatment {
        GateTreatment::Full => Treatment::Full,
        GateTreatment::Light => Treatment::Light,
        GateTreatment::Skip => Treatment::Skip,
    }
}
