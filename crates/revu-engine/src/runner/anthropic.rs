//! Normalize native Anthropic messages without losing continuation blocks.

use serde_json::{Value, json};

use super::{
    contracts::{ToolCall, TurnResponse},
    http::TransportError,
    routing::Route,
    usage,
};

const MALFORMED: TransportError = TransportError::Protocol("malformed Anthropic message response");
const INCOMPLETE: TransportError =
    TransportError::Protocol("incomplete Anthropic message response");

pub fn decode_turn(route: &Route, bytes: &[u8]) -> Result<TurnResponse, TransportError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| MALFORMED)?;
    if value["type"] != "message" || value["role"] != "assistant" {
        return Err(MALFORMED);
    }
    let blocks = value["content"].as_array().ok_or(MALFORMED)?;
    let mut text = String::new();
    let mut calls = Vec::new();
    for block in blocks {
        match block["type"].as_str() {
            Some("text") => text.push_str(block["text"].as_str().ok_or(MALFORMED)?),
            Some("tool_use") => calls.push(ToolCall {
                id: nonempty_string(&block["id"])?,
                name: nonempty_string(&block["name"])?,
                input: block.get("input").ok_or(MALFORMED)?.clone(),
            }),
            Some("thinking") if block["thinking"].is_string() => (),
            Some("redacted_thinking") if block["data"].is_string() => (),
            _ => return Err(MALFORMED),
        }
    }
    let stop = value.get("stop_reason").ok_or(MALFORMED)?;
    match stop.as_str() {
        Some("pause_turn" | "max_tokens" | "model_context_window_exceeded") => {
            return Err(INCOMPLETE);
        }
        None if !stop.is_null() => return Err(MALFORMED),
        _ => (),
    }
    Ok(TurnResponse::new(
        text,
        calls,
        json!({"role": "assistant", "content": blocks}),
        usage::anthropic(route, &value),
    ))
}

fn nonempty_string(value: &Value) -> Result<String, TransportError> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or(MALFORMED)
}
