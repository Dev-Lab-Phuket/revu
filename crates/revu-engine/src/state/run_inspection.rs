//! Narrow, redacted projection of persisted run evidence. Never reconstructs a review pack.

mod chunks;
mod events;
pub(super) mod redact;

use rusqlite::{OptionalExtension, params};
use serde_json::{Map, Value, json};

use crate::context::gitnexus::diagnostics::GraphDiagnostics;

use super::{
    StateDb,
    db::admin_runs::{AdminRunError, StoredAdminRun},
    retention::RetentionError,
};

const LIMIT: usize = 1000;
const FAILURE_NOTE: &str = "Only recorded failed tasks are listed. Missing historical details cannot be recovered; static failures may be reported in static checks.";

pub fn inspect_run(
    state: &StateDb,
    id: &str,
    include_output: bool,
) -> Result<Option<Value>, AdminRunError> {
    state
        .admin_run(id)?
        .map(|run| project(state, run, include_output))
        .transpose()
}

fn project(
    state: &StateDb,
    run: StoredAdminRun,
    include_output: bool,
) -> Result<Value, AdminRunError> {
    let id = run.summary["id"].as_str().ok_or(AdminRunError::RunId)?;
    let repo = run.summary["repo"].as_str().ok_or(AdminRunError::RunId)?;
    let (events, events_capped, event_status) = events::read(state, id);
    let chunks = chunks::project(state, id, repo, &events);
    let failures = events
        .iter()
        .filter_map(events::failure)
        .collect::<Vec<_>>();
    let reasons = failures
        .iter()
        .filter(|failure| failure["failure"]["reason_code"].is_string())
        .count() as i64;
    let mut diagnostics = json!({
        "rows": failures,
        "recorded": failures.len(),
        "counted": run.summary["failed"],
        "unavailable": run.summary["failed"].as_i64().unwrap_or(0).saturating_sub(reasons).max(0),
        "note": FAILURE_NOTE,
    });
    if events_capped || event_status != "available" {
        diagnostics["incomplete"] = json!(true);
    }
    let mut summary = fields(
        &run.summary,
        &[
            "id",
            "repo",
            "pr",
            "mode",
            "status",
            "profile",
            "started_at",
            "planned",
            "completed",
            "successful",
            "failed",
            "cache",
            "tasks_reused",
            "tasks_total",
        ],
    );
    summary.insert("finished_at".into(), run.finished_at);
    let task_rows = run
        .instances
        .iter()
        .take(LIMIT)
        .map(|instance| {
            let item = serde_json::to_value(instance).expect("validated stored instance stats");
            task(&item)
        })
        .collect::<Vec<_>>();
    let mut result = json!({
        "schema": 1,
        "run": summary,
        "tasks": task_rows,
        "tasks_omitted": run.instances.len().saturating_sub(LIMIT),
        "failure_diagnostics": diagnostics,
        "memory_diagnostics": state.memory_diagnostics(id),
        "skipped": run.skipped,
        "events": {"status": event_status, "capped": events_capped, "rows": events.iter().map(events::metadata).collect::<Vec<_>>()},
        "chunks": chunks,
        "reviewer_outputs": if include_output { outputs(state, id) } else {
            json!({"included": false, "hint": "Use --include-output for retained redacted responses"})
        },
        "prompt_artifacts": {"note": "Only explicit PR --debug-artifacts captures private prompts; see the capture path printed by that run. Legacy prompt bodies are unavailable."},
        "limitations": "Recorded metadata only, not proof of model coverage or recall. No source chunks or prompts included.",
    });
    if let Some(graph) = state.gitnexus_diagnostics(id) {
        result["gitnexus"] = json!(graph);
    }
    if let Ok(rows) = state.retained_outputs(id, Some(include_output))
        && !rows.is_empty()
    {
        let mut counts = std::collections::BTreeMap::<&str, usize>::new();
        let mut details = Vec::new();
        for row in &rows {
            let Some((outcome, _)) = row
                .task_id
                .strip_prefix("documentation-decision-")
                .and_then(|id| id.split_once('-'))
            else {
                continue;
            };
            if !matches!(
                outcome,
                "repository_only" | "evidence_accepted" | "kept_without_lookup" | "removed"
            ) {
                continue;
            }
            *counts.entry(outcome).or_default() += 1;
            if include_output && let Ok(value) = serde_json::from_str(&row.text) {
                details.push(Value::Object(fields(
                    &value,
                    &[
                        "id", "title", "file", "line", "verdict", "outcome", "reason",
                    ],
                )));
            }
        }
        result["documentation_decisions"] = json!({"counts": counts});
        if include_output {
            result["documentation_decisions"]["rows"] = json!(details);
        }
    }
    redact::projection(&mut result);
    Ok(result)
}

impl StateDb {
    // The reserved object lives with private run metadata, not in the public
    // event stream, input receipts or per-stage accounting.
    pub(crate) fn record_gitnexus_diagnostics(
        &self,
        id: &str,
        graph: &GraphDiagnostics,
    ) -> Result<(), rusqlite::Error> {
        self.connection().execute(
            "UPDATE runs SET model_stats_json = json_set(
                model_stats_json, '$.gitnexus', json(?2)) WHERE id = ?1",
            params![id, json!(graph).to_string()],
        )?;
        Ok(())
    }

    fn gitnexus_diagnostics(&self, id: &str) -> Option<GraphDiagnostics> {
        let stored: Option<String> = self
            .connection()
            .query_row(
                "SELECT CASE WHEN json_valid(model_stats_json)
                THEN json_extract(model_stats_json, '$.gitnexus') END FROM runs WHERE id = ?",
                [id],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten()?;
        let stored = stored.filter(|value| value.len() <= 2048)?;
        serde_json::from_str::<GraphDiagnostics>(&stored)
            .ok()
            .filter(GraphDiagnostics::is_measured)
    }
}

fn fields(value: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter()
        .filter_map(|&key| value.get(key).map(|v| (key.into(), v.clone())))
        .collect()
}

fn task(value: &Value) -> Value {
    let mut output = fields(
        value,
        &[
            "task_id",
            "reviewer",
            "model",
            "variant",
            "effective_effort",
            "sample",
            "chunk",
            "chunk_id",
            "variant_ignored",
            "variant_downgraded",
            "timed_out",
            "finalized_after_cap",
        ],
    );
    let provenance = &value["provenance"];
    let attempts = provenance["attempts"].as_array();
    output.insert(
        "status".into(),
        json!(
            attempts
                .and_then(|items| items.last())
                .and_then(|item| item["outcome"].as_str())
                .unwrap_or("unavailable")
        ),
    );
    if provenance.is_object() {
        let mut metadata = fields(provenance, &["location"]);
        if let Some(attempts) = attempts {
            metadata.insert(
                "attempts".into(),
                json!(
                    attempts
                        .iter()
                        .map(|attempt| fields(
                            attempt,
                            &[
                                "ordinal",
                                "purpose",
                                "outcome",
                                "application_prompt",
                                "effective_effort",
                                "variant_ignored",
                                "variant_downgraded"
                            ]
                        ))
                        .collect::<Vec<_>>()
                ),
            );
        }
        output.insert("provenance".into(), Value::Object(metadata));
    }
    Value::Object(output)
}

fn outputs(state: &StateDb, id: &str) -> Value {
    match state.list_reviewer_outputs(id) {
        Ok(rows) => json!({
            "rows": rows.iter().take(LIMIT).map(|row| json!({"task_id": row.task_id, "text": row.text,
                "candidate_count": row.candidate_count, "truncated": row.truncated})).collect::<Vec<_>>(),
            "capped": rows.len() > LIMIT,
            "retention": "redacted; capped at 16 KiB per final response",
        }),
        Err(RetentionError::Expired(_)) => json!({"unavailable": "artifacts-expired"}),
        Err(_) => json!({"unavailable": "output-unavailable-or-corrupt"}),
    }
}
