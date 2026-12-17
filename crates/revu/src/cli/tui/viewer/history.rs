use revu_core::control::{has_ascii_control, utf16_prefix};
use revu_engine::{
    output::protocol::{EventKind, MAX_OUTPUT_EVENT_BYTES, OutputEvent},
    state::StateDb,
};
use revu_tui::contracts::StoredOutputEvent;
use serde_json::{Value, json};

use super::Error;

const MAX_EVENTS: usize = 10_000;
pub(super) const MAX_HISTORY_BYTES: usize = 64 * 1024 * 1024;
const MAX_SEQUENCE: u64 = 9_007_199_254_740_991;

pub(crate) type Envelope = StoredOutputEvent<OutputEvent>;

#[derive(Clone, Copy, Default)]
pub(in crate::cli::tui) struct Position {
    pub sequence: u64,
    pub bytes: usize,
    terminal: bool,
}

/// Validate an entire read before exposing any event to an action.
#[cfg(test)]
pub(super) fn read_history(db: &StateDb, run_id: &str, after: u64) -> Result<Vec<Envelope>, Error> {
    let mut events = Vec::new();
    visit_history(
        db,
        run_id,
        Position {
            sequence: after,
            ..Default::default()
        },
        |row| {
            events.push(row);
            Ok(())
        },
    )?;
    Ok(events)
}

/// Stream the indexed suffix in a single read snapshot, materializing one row
/// at a time. The visitor must keep its results private until the read succeeds.
pub(in crate::cli::tui) fn visit_history(
    db: &StateDb,
    run_id: &str,
    mut position: Position,
    mut visit: impl FnMut(Envelope) -> Result<(), Error>,
) -> Result<Position, Error> {
    if run_id.is_empty()
        || run_id.encode_utf16().count() > 255
        || has_ascii_control(run_id)
        || position.sequence > MAX_SEQUENCE
    {
        return Err("invalid stored event run id or cursor".into());
    }
    // Read raw envelopes for legacy normalization. Ask for one extra row so
    // reaching the count limit cannot be mistaken for a complete history.
    let mut stmt = db.connection().prepare(
        "SELECT sequence, CASE WHEN length(CAST(event_json AS BLOB)) <= ?4 THEN event_json END \
         FROM run_events WHERE run_id = ?1 AND sequence > ?2 ORDER BY sequence LIMIT ?3",
    )?;
    let rows = stmt.query_map(
        (
            run_id,
            position.sequence,
            MAX_EVENTS + 1,
            MAX_OUTPUT_EVENT_BYTES,
        ),
        |row| Ok((row.get::<_, u64>(0)?, row.get::<_, Option<String>>(1)?)),
    )?;
    for (i, row) in rows.enumerate() {
        let (sequence, raw) = row?;
        let raw = raw.ok_or("stored event exceeds viewer limit")?;
        if sequence != position.sequence + 1 || sequence > MAX_SEQUENCE {
            return Err(format!("run {run_id} has non-contiguous event history").into());
        }
        if i == MAX_EVENTS {
            return Err(format!("run {run_id} event history exceeds {MAX_EVENTS}").into());
        }
        position.bytes += raw.len();
        if position.bytes > MAX_HISTORY_BYTES {
            return Err(
                format!("run {run_id} event history exceeds {MAX_HISTORY_BYTES} bytes").into(),
            );
        }
        let event = decode(&raw)?;
        if event.run_id() != run_id {
            return Err(format!("run {run_id} has malformed event: foreign run id").into());
        }
        if position.sequence == 0 && event.kind() != EventKind::RunStarted {
            return Err(
                format!("run {run_id} has malformed event history: missing run.started").into(),
            );
        }
        if position.terminal || (position.sequence > 0 && event.kind() == EventKind::RunStarted) {
            return Err(
                format!("run {run_id} has malformed event history: invalid event order").into(),
            );
        }
        position.terminal = matches!(event.kind(), EventKind::RunCompleted | EventKind::RunFailed);
        visit(StoredOutputEvent { sequence, event })?;
        position.sequence = sequence;
    }
    Ok(position)
}

fn decode(raw: &str) -> Result<OutputEvent, Error> {
    let mut value: Value = serde_json::from_str(raw)?;
    match value["type"].as_str() {
        Some("run.aborted") => {
            let reason = value["reason"].as_str().unwrap_or("aborted");
            let reason = utf16_prefix(reason, 500);
            value["type"] = json!("run.failed");
            value["status"] = json!("aborted");
            value["error"] = json!(reason);
            if let Some(stats) = value["stats"].as_object_mut()
                && stats.get("task_counts").is_none_or(Value::is_null)
            {
                stats.insert(
                    "task_counts".into(),
                    json!({"planned":0,"completed":0,"successful":0,"failed":0}),
                );
            }
        }
        Some("documentation.updated") => {
            if let Some(reasons) = value
                .pointer_mut("/documentation/diagnostics/suppression_reasons")
                .and_then(Value::as_object_mut)
            {
                for key in [
                    "malformed_invalid_json",
                    "malformed_not_array_or_length",
                    "malformed_candidate_ids",
                ] {
                    reasons.entry(key).or_insert(json!(0));
                }
            }
        }
        _ => return Ok(OutputEvent::from_json(raw)?),
    }
    Ok(OutputEvent::from_json(&value.to_string())?)
}
