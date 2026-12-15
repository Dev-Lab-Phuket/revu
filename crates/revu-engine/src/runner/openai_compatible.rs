//! Normalize OpenAI-compatible chat completions for the shared Direct loop.

use serde_json::{Value, json};

use super::{
    contracts::{ToolCall, TurnResponse},
    http::{TransportError, redact_credential},
    routing::Route,
    usage,
};

const MALFORMED: TransportError = TransportError::Protocol("malformed chat completion response");

pub fn decode_turn(route: &Route, bytes: &[u8]) -> Result<TurnResponse, TransportError> {
    decode_turn_with_key(route, bytes, None)
}

pub fn decode_turn_with_key(
    route: &Route,
    bytes: &[u8],
    key: Option<&str>,
) -> Result<TurnResponse, TransportError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| MALFORMED)?;
    let choices = value["choices"]
        .as_array()
        .filter(|choices| !choices.is_empty())
        .ok_or(MALFORMED)?;
    // Decode every choice before returning anything executable; only replay the first.
    let mut decoded_choices = choices.iter().map(decode_calls);
    let calls = decoded_choices.next().ok_or(MALFORMED)??;
    for remaining in decoded_choices {
        remaining?;
    }
    let message = &choices[0]["message"];
    let text = redact_credential(message["content"].as_str().unwrap_or_default(), key);
    let mut assistant_message = json!({"role": "assistant", "content": text});
    if let Some(wire_calls) = message["tool_calls"]
        .as_array()
        .filter(|calls| !calls.is_empty())
    {
        let mut continuation = wire_calls.clone();
        for call in &mut continuation {
            if let Some(arguments) = call["function"]["arguments"].as_str() {
                call["function"]["arguments"] = json!(redact_credential(arguments, key));
            }
        }
        assistant_message["tool_calls"] = json!(continuation);
    }
    Ok(TurnResponse::new(
        text,
        calls,
        assistant_message,
        usage::openai(route, &value, key)?,
    ))
}

fn decode_calls(choice: &Value) -> Result<Vec<ToolCall>, TransportError> {
    if !choice.get("finish_reason").is_some_and(string_or_null) {
        return Err(MALFORMED);
    }
    let message = choice["message"].as_object().ok_or(MALFORMED)?;
    if message
        .get("content")
        .is_some_and(|value| !string_or_null(value))
    {
        return Err(MALFORMED);
    }
    let Some(calls) = message.get("tool_calls") else {
        return Ok(Vec::new());
    };
    calls
        .as_array()
        .ok_or(MALFORMED)?
        .iter()
        .map(decode_call)
        .collect()
}

fn decode_call(call: &Value) -> Result<ToolCall, TransportError> {
    if call.get("type").is_some_and(|kind| kind != "function") {
        return Err(MALFORMED);
    }
    let id = nonempty_string(&call["id"])?;
    let function = &call["function"];
    let name = nonempty_string(&function["name"])?;
    let arguments = function["arguments"].as_str().ok_or(MALFORMED)?;
    let input = serde_json::from_str(arguments).map_err(|_| MALFORMED)?;
    Ok(ToolCall { id, name, input })
}

fn nonempty_string(value: &Value) -> Result<String, TransportError> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or(MALFORMED)
}

fn string_or_null(value: &Value) -> bool {
    value.is_string() || value.is_null()
}
