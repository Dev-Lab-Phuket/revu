//! Persisted event envelopes, with the same JSON encoding as live output.

use std::fmt::Write as _;

use super::protocol::OutputEvent;

pub type StoredOutputEvent = revu_core::output::wire::StoredOutputEvent<OutputEvent>;

/// Serialize replay without losing wire number spelling or object key order.
pub fn serialize_event_replay(rows: &[StoredOutputEvent]) -> String {
    let mut json = String::from("[");
    for (index, row) in rows.iter().enumerate() {
        if index > 0 {
            json.push(',');
        }
        write!(json, r#"{{"sequence":{},"event":"#, row.sequence).expect("write to String");
        row.event.write_json_to(&mut json);
        json.push('}');
    }
    json.push(']');
    json
}
