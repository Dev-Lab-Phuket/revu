use std::io::{self, Write};

use chrono::Utc;
use revu_core::{output::wire::OutputFormat, types::ReviewerSamples};
use serde_json::{Value, json};

use crate::{
    cli::{
        local_runtime::{CallbackError, LocalRun},
        poll,
    },
    output::protocol::{JsonEventSink, OutputPlan, ProtocolError},
};

use super::{Mode, review_error};

pub(super) struct SharedWriter<'a>(pub std::cell::RefCell<&'a mut dyn Write>);

impl Write for &SharedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.borrow_mut().write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.borrow_mut().flush()
    }
}

type Sink<'a, 'w> = JsonEventSink<'a, &'a SharedWriter<'w>, fn() -> String, &'a dyn Fn(&str)>;

pub(super) struct Events<'a, 'w> {
    sink: Sink<'a, 'w>,
    stdout: &'a SharedWriter<'w>,
    started: bool,
    run_finalized: bool,
    terminal_attempted: bool,
    stats: Value,
    failure: Option<Value>,
}

impl<'a, 'w> Events<'a, 'w> {
    pub fn new(
        run: &'a LocalRun<'_>,
        output: OutputFormat,
        stdout: &'a SharedWriter<'w>,
        warn: &'a dyn Fn(&str),
    ) -> Self {
        Self {
            sink: run.event_sink(output, poll::now as fn() -> String, stdout, warn),
            stdout,
            started: false,
            run_finalized: false,
            terminal_attempted: false,
            stats: json!({
                "tokens_est": 0, "findings_n": 0, "chunks_reused": 0,
                "cache": { "status": "off", "reason": "not started", "reused": 0, "total": 0 },
                "tasks_reused": 0, "tasks_total": 0, "tokens_input": 0, "tokens_cache_read": 0,
                "tokens_cache_write": 0, "tokens_output": 0, "tokens_reasoning": 0,
                "cost_usd": 0, "cost_complete": true, "unpriced_models": [], "attempts": 0, "steps": 0, "static_checks": [],
                "task_counts": { "planned": 0, "completed": 0, "successful": 0, "failed": 0 }
            }),
            failure: None,
        }
    }

    pub fn start(&mut self, event: Value) -> Result<(), ProtocolError> {
        self.emit(event)?;
        self.started = true;
        Ok(())
    }

    pub fn emit(&mut self, value: Value) -> Result<(), ProtocolError> {
        self.sink.emit(&value)
    }

    pub(super) fn qmd_sink(&mut self) -> &mut Sink<'a, 'w> {
        &mut self.sink
    }

    pub fn stage(
        &mut self,
        stage: &str,
        phase: &str,
        findings: Option<usize>,
    ) -> Result<(), ProtocolError> {
        let mut event = json!({"type": format!("stage.{phase}"), "stage": stage});
        if let Some(findings) = findings {
            event["counts"] = json!({ "findings": findings });
        }
        self.emit(event)
    }

    pub fn finalize_run(
        &mut self,
        run: &LocalRun<'_>,
        finish: crate::state::db::transactions::FinishRun<'_>,
        stages: &[crate::cli::run_completion::Stage<'_>],
    ) -> Result<(), CallbackError> {
        run.finish(finish, stages)?;
        self.run_finalized = true;
        Ok(())
    }

    pub fn run_finalized(&self) -> bool {
        self.run_finalized
    }

    pub fn stats(&mut self, stats: &Value) {
        self.stats = stats.clone();
    }
    pub fn failure(&mut self, failure: Option<Value>) {
        self.failure = failure;
    }

    pub fn failure_metrics(&self) -> crate::state::db::transactions::RunMetrics {
        let s = &self.stats;
        let tasks = &s["task_counts"];
        crate::state::db::transactions::RunMetrics {
            tokens_est: s["tokens_est"].as_i64(),
            tokens_input: s["tokens_input"].as_i64(),
            tokens_cache_read: s["tokens_cache_read"].as_i64(),
            tokens_cache_write: s["tokens_cache_write"].as_i64(),
            tokens_output: s["tokens_output"].as_i64(),
            tokens_reasoning: s["tokens_reasoning"].as_i64(),
            cost_usd: s["cost_usd"].as_f64(),
            cost_complete: s["cost_complete"].as_bool(),
            cost_components_json: s.get("cost_components").map(Value::to_string),
            planned: tasks["planned"].as_i64(),
            completed: tasks["completed"].as_i64(),
            successful: tasks["successful"].as_i64(),
            failed: tasks["failed"].as_i64(),
            chunks_reused: s["chunks_reused"].as_i64(),
            tasks_reused: s["tasks_reused"].as_i64(),
            tasks_total: s["tasks_total"].as_i64(),
            ..Default::default()
        }
    }

    pub fn failed(
        &mut self,
        mode: Mode<'_>,
        repo: &str,
        error: &CallbackError,
        abort: Option<&str>,
    ) -> Result<(), ProtocolError> {
        if self.terminal_attempted {
            return Ok(());
        }
        if !self.started {
            if abort.is_some() {
                return Ok(());
            }
            self.start(json!({
                "type": "run.started", "mode": mode.as_str(), "repo": repo,
                "profile": "unknown", "reason": "unavailable", "plan": OutputPlan {
                    chunks: 0, reviewers: vec![], samples: zero_samples(), review_runs: 0,
                },
            }))?;
        }
        let mut event = json!({ "type": "run.failed" });
        if let Some(failure) = &self.failure {
            event["failure"] = failure.clone();
        }
        if abort.is_some() {
            event["status"] = json!("aborted");
        }
        let message = abort.map_or_else(|| error.to_string(), str::to_owned);
        event["error"] = json!(bounded(&message));
        event["stats"] = terminal_stats(&self.stats);
        self.terminal_attempted = true;
        self.emit(event)
    }

    pub fn finish(&mut self, stats: &Value, exit: u8, partial: bool) -> Result<(), ProtocolError> {
        let mut event =
            json!({ "type": "run.completed", "stats": terminal_stats(stats), "exit_code": exit });
        if partial {
            event["status"] = json!("partial");
        }
        // The writer may have accepted part of the terminal frame before erroring.
        self.terminal_attempted = true;
        self.emit(event)
    }

    pub fn result(
        &mut self,
        format: OutputFormat,
        document: Result<String, ProtocolError>,
        text: &str,
    ) -> Result<(), CallbackError> {
        match format {
            OutputFormat::StreamJson => Ok(()),
            OutputFormat::Json => {
                self.stdout
                    .write_all(document?.as_bytes())
                    .map_err(ProtocolError::Io)?;
                Ok(())
            }
            OutputFormat::Text if !text.is_empty() => {
                writeln!(&mut &*self.stdout, "{text}").map_err(review_error)
            }
            OutputFormat::Text => Ok(()),
        }
    }
}

fn terminal_stats(stats: &Value) -> Value {
    const FIELDS: &[&str] = &[
        "tokens_est",
        "cached_input_tokens",
        "findings_n",
        "usage",
        "tokens_input",
        "tokens_cache_read",
        "tokens_cache_write",
        "tokens_output",
        "tokens_reasoning",
        "cost_usd",
        "cost_estimated_usd",
        "cost_complete",
        "cost_components",
        "stage_attempts",
        "unpriced_models",
        "attempts",
        "steps",
        "duration_ms",
        "failures",
        "refusal",
        "models",
        "skipped_reason",
        "excluded",
        "selection_diagnostics",
        "verifier_reused",
        "unsure_downgraded",
        "duplicate_check",
        "invalid_verifier_locations",
        "fix_checks",
        "dropped_low",
        "inline_overflow",
        "chunks_reused",
        "cache",
        "tasks_reused",
        "tasks_total",
        "task_counts",
        "prefix_cache_hits",
        "prefix_cache_measured",
        "timed_out",
        "finalized_after_cap",
        "instances",
        "bench_recall",
        "bench_precision",
        "bench_coverage",
        "bench_golden_digest",
        "bench_status",
        "approval",
        "static_checks",
    ];
    Value::Object(
        FIELDS
            .iter()
            .filter_map(|&field| {
                stats
                    .get(field)
                    .map(|value| (field.to_owned(), value.clone()))
            })
            .collect(),
    )
}

pub(super) fn zero_samples() -> ReviewerSamples {
    ReviewerSamples {
        correctness: 0,
        guidelines: 0,
        security: 0,
        maintainability: None,
    }
}

pub(super) fn bounded(message: &str) -> String {
    let mut collapsed = String::new();
    let mut spacing = false;
    for ch in message.chars() {
        if revu_core::control::js_whitespace(ch) {
            if !spacing {
                collapsed.push(' ');
            }
            spacing = true;
        } else {
            collapsed.push(ch);
            spacing = false;
        }
    }
    revu_core::control::utf16_prefix(&collapsed, 500)
}

pub(super) fn utc_now() -> chrono::DateTime<Utc> {
    std::time::SystemTime::now().into()
}

pub(super) fn report_error(repo: &std::path::Path, error: io::Error) -> CallbackError {
    if repo
        .join(".revu/reports")
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file())
    {
        return review_error(format!(
            "EEXIST: file already exists, mkdir '{}'",
            repo.join(".revu/reports").display()
        ));
    }
    review_error(error)
}
