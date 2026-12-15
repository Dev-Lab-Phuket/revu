//! Persisted event envelopes, with the same JSON encoding as live output.

use revu_core::output::js_number::JsonFormatter;
use serde::Serialize;

use super::protocol::OutputEvent;

pub type StoredOutputEvent = revu_core::output::wire::StoredOutputEvent<OutputEvent>;

/// Serialize replay without losing wire number spelling or object key order.
pub fn serialize_event_replay(rows: &[StoredOutputEvent]) -> String {
    let mut bytes = Vec::new();
    rows.serialize(&mut serde_json::Serializer::with_formatter(
        &mut bytes,
        JsonFormatter,
    ))
    .expect("serializable replay");
    String::from_utf8(bytes).expect("JSON is UTF-8")
}
