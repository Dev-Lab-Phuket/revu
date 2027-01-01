use std::{collections::BTreeMap, time::Duration};

use revu_core::{
    cost::{Prices, UsageCostTotals, aggregate_instance_costs},
    cost_guard::CostGuardDecision,
    types::{
        CacheAccounting, EffectiveProfile, ModelStats, ReviewInput, StaticCheckStat, TaskCounts,
    },
};
use serde_json::{Value, json};

use crate::{
    cli::{
        local_cache::LocalCachePlan,
        local_runtime::{CallbackError, LocalRun},
    },
    input::selection::PathExclusion,
    output::{
        cost_cache::render_cache_diagnostic,
        documentation::DocumentationOutput,
        protocol::{OutputPlan, ProtocolError, serialize_final_json},
    },
    stages::{
        review::{PlannedReviews, ReviewStageResult},
        verify::VerifyStageResult,
    },
    state::db::transactions::{FinishRun, RunMetrics, RunResult, RunStatus},
};

use revu_core::output::wire::OutputFormat;

use super::{Mode, ResultReport, wire::Events};

pub(super) fn stats(
    accounting: &UsageCostTotals,
    cache: &CacheAccounting,
    models: &ModelStats,
    checks: &[StaticCheckStat],
    counts: TaskCounts,
    attempts_and_steps: (usize, u64),
    findings: usize,
) -> Value {
    let (attempts, steps) = attempts_and_steps;
    let a = &accounting.totals;
    let mut stats = json!({ "tokens_est": a.tokens_input + a.tokens_output,
        "chunks_reused": cache.cache.reused, "cache": cache.cache, "tasks_reused": cache.tasks_reused, "tasks_total": cache.tasks_total,
        "tokens_input": a.tokens_input, "tokens_cache_read": a.tokens_cache_read, "tokens_cache_write": a.tokens_cache_write,
        "tokens_output": a.tokens_output, "tokens_reasoning": a.tokens_reasoning,
        "cost_usd": a.unpriced_models.is_empty().then_some(a.cost.cost_usd), "cost_complete": a.cost.cost_complete,
        "unpriced_models": a.unpriced_models, "reviewers": {} });
    if let Some(estimate) = a.cost.cost_estimated_usd.filter(|v| *v > 0.0) {
        stats["cost_estimated_usd"] = json!(estimate);
    }
    if let Some(complete) = a.cache_detail_complete {
        stats["cache_detail_complete"] = json!(complete);
    }
    if let Some(complete) = a.usage_detail_complete {
        stats["usage_detail_complete"] = json!(complete);
    }
    if let Some(components) = &a.cost_components {
        stats["cost_components"] = json!(components);
    }
    if let Some(attempts) = &accounting.stage_attempts {
        stats["stage_attempts"] = json!(attempts);
    }
    if a.cache_detail_complete != Some(false) {
        stats["cached_input_tokens"] = json!(a.tokens_cache_read);
    }
    stats["findings_n"] = json!(findings);
    stats["static_checks"] = json!(checks);
    stats["task_counts"] = json!(counts);
    stats["attempts"] = json!(attempts);
    stats["steps"] = json!(steps);
    stats["failures"] = json!([]);
    let mut model_fields = serde_json::Map::new();
    use revu_core::types::ModelStage::*;
    for stage in [
        Correctness,
        CorrectnessTests,
        Guidelines,
        Security,
        Maintainability,
        Verifier,
        Classifier,
        Gate,
        Ask,
        Fixer,
    ] {
        if let Some(model) = models.get(&stage) {
            model_fields.insert(json!(stage).as_str().unwrap().into(), json!(model));
        }
    }
    stats["models"] = Value::Object(model_fields);
    stats
}

pub(crate) fn verifier_locations(result: &VerifyStageResult) -> Value {
    let mut line = 0;
    let mut end_line = 0;
    for disposition in result.dispositions.values() {
        match disposition.reason.as_deref() {
            Some("invalid verifier location: line beyond EOF") => line += 1,
            Some("invalid verifier location: end_line beyond EOF") => end_line += 1,
            _ => {}
        }
    }
    json!({ "line_beyond_eof": line, "end_line_beyond_eof": end_line })
}

pub(super) fn completion_fields(
    stats: &mut Value,
    review: Option<&ReviewStageResult>,
    verify: &VerifyStageResult,
    verify_enabled: bool,
) {
    if stats.get("invalid_verifier_locations").is_none() {
        stats["invalid_verifier_locations"] = verifier_locations(verify);
    }
    if verify_enabled && stats.get("unsure_downgraded").is_none() {
        stats["unsure_downgraded"] = json!(0);
    }
    for field in [
        "bench_recall",
        "bench_precision",
        "bench_coverage",
        "bench_golden_digest",
        "bench_status",
    ] {
        stats[field] = Value::Null;
    }
    let instances = review.into_iter().flat_map(|r| &r.reviewer_instances);
    stats["timed_out"] = json!(
        instances
            .clone()
            .filter(|i| i.timed_out == Some(true))
            .count()
    );
    stats["finalized_after_cap"] = json!(
        instances
            .filter(|i| i.finalized_after_cap == Some(true))
            .count()
    );
    stats["duplicate_check"] = json!({ "enabled": verify_enabled, "status": if verify_enabled { "not-needed" } else { "disabled" },
        "candidate_pairs": 0, "reasons": [], "selected_pairs": 0, "omitted_pairs": 0, "requests": 0, "same": 0, "different": 0, "unsure": 0, "merged": 0 });
    let review_failures = review
        .into_iter()
        .flat_map(|r| &r.observations)
        .filter(|row| row.attempted && !row.successful)
        .map(|row| {
            let reviewer = json!(row.reviewer);
            json!({ "stage": format!("review:{}", reviewer.as_str().unwrap_or_default()),
            "message": row.diagnostic.as_deref().unwrap_or("reviewer did not complete") })
        });
    stats["failures"] = json!(
        review_failures
            .chain(
                verify
                    .failures
                    .iter()
                    .map(|failure| json!({ "stage": "verify", "message": failure.message }))
            )
            .collect::<Vec<_>>()
    );
}

pub(super) fn task_counts(
    review: Option<&ReviewStageResult>,
    verify: &VerifyStageResult,
) -> TaskCounts {
    let zero = TaskCounts {
        planned: 0,
        completed: 0,
        successful: 0,
        failed: 0,
    };
    let review = review.map_or(&zero, |r| &r.task_counts);
    TaskCounts {
        planned: review.planned + verify.task_counts.planned,
        completed: review.completed + verify.task_counts.completed,
        successful: review.successful + verify.task_counts.successful,
        failed: review.failed + verify.task_counts.failed,
    }
}

pub(super) fn plan_text(
    profile: &EffectiveProfile,
    plan: &OutputPlan,
    planned: &PlannedReviews<'_>,
    timeout: Duration,
    exclusions: &[PathExclusion],
    diagnostics: &[String],
) -> String {
    let mut counts = BTreeMap::new();
    for task in planned.tasks.iter().filter(|t| t.skip_reason.is_none()) {
        *counts
            .entry(
                json!(task.config.reviewer)
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            )
            .or_insert(0) += 1;
    }
    let routed = counts
        .into_iter()
        .map(|(k, v)| format!("{k} {v}"))
        .collect::<Vec<_>>()
        .join(", ");
    let routed = if routed.is_empty() { "none" } else { &routed };
    let mut text = selection_text(exclusions, diagnostics);
    let turns = profile.max_tool_reads + 5;
    text.push_str(&format!("\nPlan: profile {} ({}), {} chunks, {} reviewers, routed tasks: {routed}, cap: {turns} turns / {} s → {} review runs + verify", profile.name, profile.reason, plan.chunks, plan.reviewers.len(), timeout.as_secs_f64(), plan.review_runs));
    text
}

pub(super) fn selection_text(exclusions: &[PathExclusion], diagnostics: &[String]) -> String {
    exclusions
        .iter()
        .map(|e| {
            format!(
                "Excluded {} by {}",
                terminal_field(&e.file),
                terminal_field(&e.source)
            )
        })
        .chain(
            diagnostics
                .iter()
                .map(|message| format!("Selection diagnostic: {}", super::wire::bounded(message))),
        )
        .collect::<Vec<_>>()
        .join("\n")
}

fn terminal_field(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_control() {
            escaped.extend(ch.escape_debug());
        } else {
            escaped.push(ch);
        }
    }
    escaped
}

pub(super) fn metrics(stats: &Value, profile: &EffectiveProfile, plan: &OutputPlan) -> RunMetrics {
    let counts = &stats["task_counts"];
    RunMetrics {
        profile: Some(profile.name.clone()),
        chunks: Some(plan.chunks as i64),
        samples: stats["tasks_total"].as_i64(),
        findings_n: stats["findings_n"].as_i64(),
        tokens_est: stats["tokens_est"].as_i64(),
        tokens_input: stats["tokens_input"].as_i64(),
        tokens_cache_read: stats["tokens_cache_read"].as_i64(),
        tokens_cache_write: stats["tokens_cache_write"].as_i64(),
        tokens_output: stats["tokens_output"].as_i64(),
        tokens_reasoning: stats["tokens_reasoning"].as_i64(),
        cost_usd: stats["cost_usd"].as_f64(),
        cost_complete: stats["cost_complete"].as_bool(),
        cost_components_json: stats.get("cost_components").map(Value::to_string),
        stage_attempts_json: stats.get("stage_attempts").map(Value::to_string),
        prefix_cache_hits: stats["prefix_cache_hits"].as_i64(),
        prefix_cache_measured: stats["prefix_cache_measured"].as_i64(),
        verifier_reused: stats["verifier_reused"].as_i64(),
        dropped_low: stats["dropped_low"].as_i64(),
        inline_overflow: stats["inline_overflow"].as_i64(),
        timed_out: stats["timed_out"].as_i64(),
        finalized_after_cap: stats["finalized_after_cap"].as_i64(),
        model_stats_json: stats.get("models").map(Value::to_string),
        planned: counts["planned"].as_i64(),
        completed: counts["completed"].as_i64(),
        successful: counts["successful"].as_i64(),
        failed: counts["failed"].as_i64(),
        ..Default::default()
    }
}

pub(super) struct OutputContext<'a, 'run> {
    pub mode: Mode<'a>,
    pub run: &'a LocalRun<'run>,
    pub input: &'a ReviewInput,
    pub profile: &'a EffectiveProfile,
    pub plan: &'a OutputPlan,
    pub documentation: &'a DocumentationOutput,
}

impl OutputContext<'_, '_> {
    fn final_result(&self, stats: &Value, result: &ResultReport) -> Value {
        let Self {
            mode,
            run,
            input,
            profile,
            plan,
            documentation,
        } = self;
        let mut output = json!({ "run": { "id": run.id, "mode": mode.as_str(), "repo": run.repo, "base_sha": input.base_sha, "head_sha": input.head_sha },
        "profile": { "name": profile.name, "reason": profile.reason }, "plan": plan, "findings": result.findings, "skipped": run.reviewer_skips(), "stats": stats,
        "exit_code": result.exit_code });
        if input.hunks.is_empty() {
            output["reviewed_files"] = json!(0);
            output["nothing_reviewed"] = json!(true);
        }
        if result.status == RunStatus::Partial {
            output["status"] = json!("partial");
        }
        output["documentation"] = json!(documentation);
        output
    }

    fn records_result(&self) -> bool {
        matches!(self.mode, Mode::Branch(_) | Mode::Commit(_)) && self.run.state().is_some()
    }

    pub(super) fn result_document(
        &self,
        format: OutputFormat,
        stats: &Value,
        result: &ResultReport,
    ) -> Result<String, ProtocolError> {
        if format != OutputFormat::Json && !self.records_result() {
            return Ok(String::new());
        }
        let mut document = serialize_final_json(&self.final_result(stats, result))?;
        document.push('\n');
        Ok(document)
    }

    pub(super) fn recorded_result<'a>(
        &self,
        document: &'a Result<String, ProtocolError>,
    ) -> Option<RunResult<'a>>
    where
        Self: 'a,
    {
        // If validation failed, there are no JSON stdout bytes to record.
        self.records_result().then_some(RunResult {
            base_sha: &self.input.base_sha,
            head_sha: &self.input.head_sha,
            stdout_json: document.as_ref().ok()?,
        })
    }

    pub(super) fn write_refusal(
        &self,
        events: &mut Events<'_, '_>,
        mut stats: Value,
        guard: CostGuardDecision,
        accounting: (&CacheAccounting, usize, usize),
        presentation: (OutputFormat, &dyn Fn(&str)),
    ) -> Result<ResultReport, CallbackError> {
        let (cache, chargeable, maximum) = accounting;
        let (format, human) = presentation;
        self.run.check_cancelled()?;
        human(&guard.text);
        if let Some(line) = render_cache_diagnostic(
            Some(&cache.cache),
            Some(cache.tasks_reused),
            Some(cache.tasks_total),
        ) {
            human(&line);
        }
        stats["refusal"] = json!({ "planned": chargeable, "max": maximum, "reason": guard.reason });
        let mut metrics = metrics(&stats, self.profile, self.plan);
        metrics.set_cache_accounting(cache)?;
        let result = ResultReport {
            exit_code: 2,
            report_path: None,
            findings: vec![],
            status: RunStatus::Refused,
            scan_scope: None,
        };
        let document = self.result_document(format, &stats, &result);
        events.finalize_run(
            self.run,
            FinishRun {
                status: RunStatus::Refused,
                metrics,
                result: self.recorded_result(&document),
                ..Default::default()
            },
            &[],
        )?;
        events.result(format, document, "")?;
        events.finish(&stats, 2, false)?;
        Ok(result)
    }
}

pub(super) fn review_failure(stopped: &crate::stages::review::ReviewStopped) -> Option<Value> {
    use crate::runner::{contracts::RunError, http::TransportError};
    let error = stopped.error.as_ref()?;
    let fatal_code = error.fatal_code()?;
    let task = stopped
        .partial
        .observations
        .iter()
        .find(|row| {
            row.attempted
                && !row.successful
                && row.diagnostic.as_deref() == Some(stopped.message.as_str())
        })
        .or_else(|| {
            stopped
                .partial
                .observations
                .iter()
                .find(|row| row.attempted && !row.successful)
        })?;
    let mut failure = json!({ "stage": "review", "task_id": task.task_id, "model": task.model, "fatal_code": fatal_code });
    match error {
        RunError::Transport(TransportError::Http { status, .. }) => {
            failure["transport_code"] = json!(if matches!(status, 401 | 403) {
                "auth"
            } else {
                "http"
            });
            failure["http_status"] = json!(status);
        }
        RunError::Transport(TransportError::Authentication) => {
            failure["transport_code"] = json!("auth");
        }
        RunError::Transport(TransportError::Endpoint | TransportError::Proxy) => {
            failure["transport_code"] = json!("policy");
        }
        _ => {}
    }
    Some(failure)
}

pub(crate) fn review_task_events(
    review: &ReviewStageResult,
    cache: &LocalCachePlan<'_, '_>,
    planned: &PlannedReviews<'_>,
    options: &crate::stages::review::ReviewRunOptions<'_>,
    (models, prices): (&ModelStats, &Prices),
    include_cache_hits: bool,
    mut emit: impl FnMut(Value) -> Result<(), crate::output::protocol::ProtocolError>,
) -> Result<(), crate::output::protocol::ProtocolError> {
    let total = cache.accounting.tasks_total;
    for (index, instance) in review.reviewer_instances.iter().enumerate() {
        let task = planned
            .tasks
            .iter()
            .find(|task| instance.task_id.as_ref() == Some(&task.task_id));
        let observed = review
            .observations
            .iter()
            .find(|row| instance.task_id.as_ref() == Some(&row.task_id));
        if let Some(usage) = &instance.usage
            && usage.turns > 0
        {
            let max_turns = task.map_or(options.profile.max_tool_reads as usize + 5, |task| {
                let (_, budget) = crate::stages::review::review_pack_context(
                    task,
                    options.input,
                    options.profile,
                    options.pack,
                );
                crate::stages::review::review_max_turns(task, options.profile, budget)
            });
            emit(
                json!({ "type": "heartbeat", "stage": "review", "reviewer": instance.reviewer,
                "turns": 1, "max_turns": max_turns, "task_id": instance.task_id }),
            )?;
        }
        let mut event = json!({ "type": "task.completed", "reviewer": instance.reviewer, "chunk": instance.chunk + 1, "sample": instance.sample + 1 });
        let instance_fields = json!(instance);
        let copy = |event: &mut Value, keys: &[&str]| {
            for &key in keys {
                if let Some(value) = instance_fields.get(key) {
                    event[key] = value.clone();
                }
            }
        };
        copy(&mut event, &["kind", "chunk_id", "task_id"]);
        event["duration_ms"] = json!(0);
        event["findings_n"] = json!(observed.map_or(0, |row| row.raw_findings.len()));
        event["completed"] = json!(cache.accounting.tasks_reused + index as u64 + 1);
        event["total"] = json!(total);
        copy(
            &mut event,
            &[
                "usage",
                "usage_detail_complete",
                "model",
                "variant",
                "effective_effort",
                "variant_ignored",
                "variant_downgraded",
                "classification",
                "provenance",
            ],
        );
        if let Some(row) = observed.filter(|row| !row.successful) {
            event["failed"] = json!(true);
            let last_outcome = instance
                .provenance
                .as_ref()
                .and_then(|p| p.attempts.as_ref())
                .and_then(|attempts| attempts.last())
                .map(|attempt| attempt.outcome);
            let reason = if last_outcome == Some(revu_core::types::AttemptOutcome::InvalidResponse)
            {
                "invalid_response"
            } else if instance.timed_out == Some(true) {
                "timeout"
            } else {
                "runner_error"
            };
            event["failure"] = json!({ "stage": "review", "task_id": row.task_id, "model": row.model, "reason_code": reason });
        }
        let totals =
            aggregate_instance_costs(std::slice::from_ref(instance), models, prices).totals;
        event["cost_usd"] = json!(
            totals
                .unpriced_models
                .is_empty()
                .then_some(totals.cost.cost_usd)
        );
        event["cost_complete"] = json!(totals.cost.cost_complete);
        event["tokens_est"] = json!(instance.tokens_est);
        copy(&mut event, &["cached_input_tokens"]);
        event["remaining_est_ms"] = json!(0);
        event["reused"] = json!(false);
        copy(&mut event, &["timed_out", "finalized_after_cap"]);
        emit(event)?;
    }
    for hit in cache.hits.iter().filter(|_| include_cache_hits) {
        if let Some(task) = planned.tasks.iter().find(|t| t.task_id == hit.task_id) {
            emit(
                json!({ "type": "task.reused", "reviewer": task.config.reviewer,
                "chunk": task.chunk_index + 1, "sample": task.sample_index + 1, "chunk_id": task.chunk.chunk.wire.id, "task_id": hit.task_id }),
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_text_escapes_control_characters() {
        let rendered = selection_text(
            &[PathExclusion {
                file: "name\r\u{1b}[2K.ts".into(),
                source: "review.ignore".into(),
            }],
            &[],
        );
        assert_eq!(rendered, r"Excluded name\r\u{1b}[2K.ts by review.ignore");
    }
}
