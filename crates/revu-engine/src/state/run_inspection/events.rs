use serde_json::{Value, json};

use crate::state::{StateDb, db::events::OutputEventPage};

use super::{LIMIT, fields};

type Events = Vec<(u64, Value)>;

pub(super) fn read(state: &StateDb, id: &str) -> (Events, bool, &'static str) {
    let load = || -> Result<(Events, bool), Box<dyn std::error::Error>> {
        let page = |after, limit| {
            state.list_output_events(
                id,
                OutputEventPage {
                    after,
                    limit: Some(limit),
                },
            )
        };
        let rows = page(None, LIMIT as f64)?;
        let capped = rows.len() == LIMIT
            && !page(rows.last().map(|row| row.sequence as f64), 1.0)?.is_empty();
        let mut events = Vec::with_capacity(rows.len());
        for row in rows {
            let raw = row.event.validated_json()?;
            if row.event.run_id() != id {
                return Err("event saved under a different run".into());
            }
            let event: Value = serde_json::from_str(&raw)?;
            // Storage checkpoints are projected separately, never as review lifecycle rows.
            if !event["stage"]
                .as_str()
                .is_some_and(|stage| stage.starts_with("memory-diagnostics:"))
            {
                events.push((row.sequence, event));
            }
        }
        Ok((events, capped))
    };
    match load() {
        Ok((events, capped)) => (events, capped, "available"),
        Err(_) => (Vec::new(), false, "unavailable-or-corrupt"),
    }
}

pub(super) fn metadata((sequence, event): &(u64, Value)) -> Value {
    let kind = event["type"].as_str().unwrap_or_default();
    let mut row = fields(event, &["type", "ts"]);
    row.insert("sequence".into(), json!(sequence));
    let (projection, status): (&[&str], _) = match kind {
        "run.started" => (
            &[
                "profile",
                "reason",
                "base_sha",
                "head_sha",
                "scope",
                "scope_reason",
            ],
            None,
        ),
        "run.skipped" => (&["reason"], None),
        "task.completed" => (
            &["task_id", "reviewer", "sample", "chunk", "failure"],
            Some(if event["failed"] == true {
                "failed"
            } else if event["reused"] == true {
                "reused"
            } else {
                "completed"
            }),
        ),
        "task.started" | "task.failed" | "task.skipped" | "task.reused" => (
            &[
                "task_id", "chunk_id", "reviewer", "sample", "chunk", "kind", "variant", "reason",
            ],
            kind.strip_prefix("task."),
        ),
        _ => (&[], None),
    };
    row.extend(fields(event, projection));
    if let Some(status) = status {
        row.insert("status".into(), json!(status));
    }
    Value::Object(row)
}

pub(super) fn failure((_, event): &(u64, Value)) -> Option<Value> {
    if event["type"] != "task.completed" || event["failed"] != true {
        return None;
    }
    let mut row = fields(
        event,
        &["task_id", "reviewer", "chunk", "sample", "model", "failure"],
    );
    let failure = &event["failure"];
    row.insert(
        "stage".into(),
        json!(failure["stage"].as_str().unwrap_or("unavailable")),
    );
    row.insert("reason".into(), json!(match failure["reason_code"].as_str() {
        Some("invalid_response") => "Output validation failed after available format-repair attempts; retry the review or inspect retained reviewer output when available.",
        Some("invalid_assessment") => "Verifier returned a missing or invalid assessment/location; retry verification against the reviewed snapshot.",
        Some("runner_error") => "Runner execution failed; check endpoint availability, authentication and configured task limits before retrying.",
        Some("timeout") => "Runner exceeded its task deadline; check endpoint latency and configured task limits before retrying.",
        Some("aborted") => "Task was interrupted; check the run termination before retrying.",
        Some("incomplete_usage") => "Runner returned incomplete execution/usage evidence; check endpoint health before retrying.",
        _ => "Failure details unavailable (not recorded by this version).",
    }));
    if let Some(code) = failure["validation_code"].as_str() {
        let message = match code {
            "invalid_json" => {
                "Inventory output was not valid JSON; the model must return the required JSON array."
            }
            "invalid_shape_or_count" => {
                "Inventory was not an array with exactly one entry per requested candidate; check complete batch coverage."
            }
            "invalid_candidate_ids" => {
                "Inventory contained missing, duplicate or unrequested candidate identities; return each requested candidate exactly once."
            }
            "invalid_candidate_schema" => {
                "Inventory candidate classification or claims shape was invalid; follow the inventory schema."
            }
            "unexpected_claims" => {
                "A repository-only or unknown candidate included claims; those classifications require an empty claims array."
            }
            "invalid_claim_schema" => {
                "An inventory claim had invalid fields or source-span correspondence; return exact supported claim spans."
            }
            "duplicate_claim" => "Inventory repeated a claim; return each claim once.",
            _ => return Some(Value::Object(row)),
        };
        row.insert("validation_detail".into(), json!(message));
        row.insert("validation_basis".into(), json!(if failure["validation_phase"] == "initial" {
            "Initial parse result retained after available repair attempts; this is not a claim about the repair response."
        } else {
            "Repair response validation result; valid initial candidate records may be retained independently."
        }));
    }
    Some(Value::Object(row))
}
