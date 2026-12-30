use revu_core::types::{CacheSummary, Finding};
use revu_engine::output::{
    cost_cache::render_cache_diagnostic,
    protocol::{EventKind, OutputEvent, qmd_stage_text},
};
use revu_tui::viewer::{
    Outcome, Progress, ProgressState, Refusal, RunStart, Stage, Task, TerminalEvent,
};
use serde_json::Value;

use super::Error;

pub(super) fn reduce(state: &mut ProgressState, event: &OutputEvent) -> Result<(), Error> {
    if let Some(update) = Update::from_event(event)? {
        update.apply(state);
    }
    Ok(())
}

/// A decoded viewer mutation. Preparing a batch can fail; committing it cannot.
pub(super) enum Update {
    Start(RunStart),
    Stage(String, Stage),
    Qmd(String),
    Task(Task),
    Finding(Finding, Option<String>),
    Retry(String, Option<String>, String),
    Heartbeat(Option<String>, String, u64, u64),
    Skipped(String),
    Terminal(TerminalEvent),
}

impl Update {
    pub fn apply(self, state: &mut ProgressState) {
        if state.terminal.is_some() {
            return;
        }
        match self {
            Self::Start(run) if state.run.is_none() => state.start(run),
            Self::Start(_) => (),
            Self::Stage(name, stage) => state.stage(name, stage),
            Self::Qmd(text) => state.qmd = Some(text),
            Self::Task(task) => state.task(task),
            Self::Finding(finding, rule) => state.finding(finding, rule),
            Self::Retry(reviewer, id, identity) => state.retry(&reviewer, id.as_deref(), identity),
            Self::Heartbeat(id, reviewer, turns, max) => state.heartbeat(id, reviewer, turns, max),
            Self::Skipped(reason) => state.skipped = Some(reason),
            Self::Terminal(event) => state.terminal = Some(event),
        }
    }

    pub fn from_event(event: &OutputEvent) -> Result<Option<Self>, Error> {
        use EventKind::*;
        let v = serde_json::to_value(event)?;
        let string = |key| v[key].as_str().map(str::to_owned);
        let text = |key| string(key).unwrap_or_default();
        let n = |key| number(&v[key]).unwrap_or(0);
        let update = match event.kind() {
            RunStarted => Self::Start(RunStart {
                id: event.run_id().into(),
                repo: text("repo"),
                mode: text("mode"),
                profile: text("profile"),
                reason: text("reason"),
                head: string("head_sha"),
                chunks: number(&v["plan"]["chunks"]).unwrap_or(0),
                reviewers: serde_json::from_value(v["plan"]["reviewers"].clone())?,
                planned: number(&v["plan"]["review_runs"]).unwrap_or(0),
            }),
            StageStarted => Self::Stage(text("stage"), Stage::default()),
            StageCompleted if let Some(text) = qmd_stage_text(&v) => Self::Qmd(text),
            StageCompleted => Self::Stage(
                text("stage"),
                Stage {
                    done: true,
                    duration_ms: number(&v["duration_ms"]),
                    counts: v["counts"]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .filter_map(|(key, n)| Some((key.clone(), number(n)?)))
                        .collect(),
                },
            ),
            TaskCompleted | TaskFailed | TaskSkipped | TaskReused => {
                let completed = event.kind() == TaskCompleted;
                let usage = &v["usage"];
                let tokens = if usage.is_object() {
                    ["input", "cache_read", "cache_write", "output", "reasoning"]
                        .into_iter()
                        .filter_map(|key| number(&usage[key]))
                        .sum()
                } else {
                    n("tokens_est")
                };
                Self::Task(Task {
                    id: string("task_id"),
                    reviewer: text("reviewer"),
                    kind: string("kind"),
                    chunk_id: string("chunk_id"),
                    chunk: n("chunk"),
                    sample: n("sample"),
                    gate: v["classification"] == "gate",
                    reused: event.kind() == TaskReused || v["reused"] == true,
                    tokens,
                    cost: v["cost_usd"].as_f64(),
                    cost_incomplete: v["cost_complete"] == false,
                    duration_ms: if completed { n("duration_ms") } else { 0 },
                    eta_ms: if completed { n("remaining_est_ms") } else { 0 },
                    progress: Progress {
                        completed: n("completed"),
                        planned: n("total"),
                    },
                })
            }
            FindingAdded => Self::Finding(
                serde_json::from_value(v["finding"].clone())?,
                string("rule_text"),
            ),
            Retry => Self::Retry(
                text("reviewer"),
                string("task_id"),
                event.to_json().to_string(),
            ),
            Heartbeat => match (
                string("reviewer"),
                number(&v["turns"]),
                number(&v["max_turns"]),
            ) {
                (Some(who), Some(turns), Some(max)) => {
                    Self::Heartbeat(string("task_id"), who, turns, max)
                }
                _ => return Ok(None),
            },
            RunSkipped => Self::Skipped(text("reason")),
            RunCompleted | RunFailed => {
                let outcome = if event.kind() == RunCompleted {
                    Outcome::Completed {
                        partial: v["status"] == "partial",
                        code: v["exit_code"].as_f64().unwrap_or(1.) as i32,
                    }
                } else {
                    Outcome::Failed {
                        aborted: v["status"] == "aborted",
                        error: text("error"),
                    }
                };
                let stats = &v["stats"];
                let cache = serde_json::from_value::<CacheSummary>(stats["cache"].clone()).ok();
                let counts =
                    stats["task_counts"]
                        .as_object()
                        .map(|c| revu_core::types::TaskCounts {
                            planned: number(&c["planned"]).unwrap_or(0),
                            completed: number(&c["completed"]).unwrap_or(0),
                            successful: number(&c["successful"]).unwrap_or(0),
                            failed: number(&c["failed"]).unwrap_or(0),
                        });
                Self::Terminal(TerminalEvent {
                    outcome,
                    refusal: stats["refusal"].as_object().map(|refusal| Refusal {
                        reason: refusal
                            .get("reason")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    }),
                    counts,
                    cache_status: cache.as_ref().map(|cache| cache.status),
                    cache: render_cache_diagnostic(
                        cache.as_ref(),
                        number(&stats["tasks_reused"]),
                        number(&stats["tasks_total"]),
                    ),
                    tokens: number(&stats["tokens_est"]),
                    cost: stats["cost_usd"].as_f64(),
                })
            }
            DocumentationUpdated | AskCompleted | TaskStarted => return Ok(None),
        };
        Ok(Some(update))
    }
}

pub(super) fn number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|n| *n >= 0. && n.fract() == 0.)
            .map(|n| n as u64)
    })
}
