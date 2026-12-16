use serde_json::{Value, json};

use crate::{
    output::protocol::{MAX_OUTPUT_EVENT_BYTES, OutputEvent},
    state::StateDb,
};

use super::{LIMIT, fields};

type Events = Vec<(i64, Value)>;

pub(super) fn read(state: &StateDb, id: &str) -> (Events, bool, &'static str) {
    let load = || -> Result<(Events, bool), Box<dyn std::error::Error>> {
        // Do not allocate an oversized persisted event. Validate the first page;
        // the next row is only decoded to distinguish corruption from a cap.
        let mut stmt = state.connection().prepare("SELECT sequence, CASE WHEN length(CAST(event_json AS BLOB)) <= ?2 THEN event_json END FROM run_events WHERE run_id = ?1 AND sequence > 0 ORDER BY sequence LIMIT ?3")?;
        let mut entries = stmt.query((id, MAX_OUTPUT_EVENT_BYTES, LIMIT + 1))?;
        let mut events = Vec::new();
        while let Some(row) = entries.next()? {
            let sequence = row.get(0)?;
            let raw: String = row.get(1)?;
            if events.len() == LIMIT {
                let _: Value = serde_json::from_str(&raw)?;
                return Ok((events, true));
            }
            let event = OutputEvent::from_json(&raw)?;
            if event.run_id() != id {
                return Err("event saved under a different run".into());
            }
            events.push((sequence, serde_json::from_str(&event.to_json())?));
        }
        Ok((events, false))
    };
    match load() {
        Ok((events, capped)) => (events, capped, "available"),
        Err(_) => (Vec::new(), false, "unavailable-or-corrupt"),
    }
}

pub(super) fn metadata((sequence, event): &(i64, Value)) -> Value {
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

pub(super) fn failure((_, event): &(i64, Value)) -> Option<Value> {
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
