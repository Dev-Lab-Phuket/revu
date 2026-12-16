//! Persisted event envelopes, with the same JSON encoding as live output.

use revu_core::output::js_number::json_stringify;

use super::protocol::OutputEvent;

pub type StoredOutputEvent = revu_core::output::wire::StoredOutputEvent<OutputEvent>;

/// Serialize replay without losing wire number spelling or object key order.
pub fn serialize_event_replay(rows: &[StoredOutputEvent]) -> String {
    json_stringify(rows)
}
