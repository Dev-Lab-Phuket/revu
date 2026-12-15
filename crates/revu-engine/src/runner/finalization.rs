//! Finalizers keep the tool schema stable and never execute returned calls.

use serde_json::{Value, json};

use super::{
    contracts::{RunError, RunLimit},
    http::ApiTransport,
};

#[derive(Clone, Copy, Debug, Default)]
pub struct Finalization(Option<RunLimit>);

impl Finalization {
    pub fn limit(self) -> Option<RunLimit> {
        self.0
    }

    pub fn start(
        &mut self,
        limit: RunLimit,
        enabled: bool,
        transport: ApiTransport,
        messages: &mut Vec<Value>,
        prompt: &str,
    ) -> Result<(), RunError> {
        if !enabled || self.0.is_some() {
            return Err(RunError::Limit(limit));
        }
        self.0 = Some(limit);
        if transport == ApiTransport::Anthropic
            && let Some(last) = messages.last_mut()
            && let Some(content) = last["content"].as_array_mut()
            && content.iter().any(|block| block["type"] == "tool_result")
        {
            content.push(json!({"type":"text","text":prompt}));
        } else {
            messages.push(json!({"role":"user","content":prompt}));
        }
        Ok(())
    }

    /// The caller builds the same ordered tool definitions before and after this call.
    pub fn apply(self, transport: ApiTransport, body: &mut Value) {
        if self.0.is_none() {
            return;
        }
        match transport {
            ApiTransport::OpenAiCompatible => body["tool_choice"] = json!("none"),
            ApiTransport::Anthropic if body["tools"].as_array().is_some_and(|t| !t.is_empty()) => {
                body["tool_choice"] = json!({"type":"none"});
            }
            ApiTransport::Anthropic => {}
        }
    }

    pub fn may_execute_tools(self) -> bool {
        self.0.is_none()
    }

    /// Invoke after recording usage, so an empty result cannot discard the final turn.
    pub fn validate_text(self, text: String) -> Result<String, RunError> {
        if !self.may_execute_tools() && text.is_empty() {
            return Err(RunError::EmptyFinalizer);
        }
        Ok(text)
    }
}
