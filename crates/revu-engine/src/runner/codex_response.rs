//! Assemble a native response privately until framing, output policy and EOF are verified.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use serde_json::{Value, json};

use super::{
    codex_admission::{ProviderFailure, classify_failure_with_delay},
    codex_secrets::CodexSecrets,
    codex_sse::{Frame, Framing, StreamError, rejected_event_label},
    codex_usage::{NativeUsage, count},
    contracts::{RunUsage, ToolCall},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResponseError {
    Stream(StreamError),
    Provider(ProviderFailure),
    Incomplete,
    CredentialEcho,
}

impl From<StreamError> for ResponseError {
    fn from(error: StreamError) -> Self {
        Self::Stream(error)
    }
}

pub struct NativeResponse {
    pub text: String,
    pub history: Vec<Value>,
    pub calls: Vec<ToolCall>,
    pub usage: RunUsage,
    pub usage_complete: bool,
}

pub struct ResponseReader<'a> {
    framing: Framing,
    response: Assembly<'a>,
    failure: Option<ResponseError>,
}

impl<'a> ResponseReader<'a> {
    pub fn new(offered: &'a [&'a str], now_ms: i64) -> Self {
        Self {
            framing: Framing::default(),
            response: Assembly {
                offered,
                now_ms,
                retry_after: None,
                usage: NativeUsage::default(),
                terminal: None,
                sentinel: false,
                calls: HashMap::new(),
                call_ids: HashSet::new(),
                active: None,
                items: Vec::new(),
                delta_text: String::new(),
                provider_failure: None,
            },
            failure: None,
        }
    }

    pub fn push(&mut self, chunk: &[u8], retry_after: Option<&str>) -> Result<(), ResponseError> {
        let delay = retry_after
            .and_then(|value| super::retry::codex_retry_after(value, self.response.now_ms));
        self.push_with_delay(chunk, delay)
    }

    pub(super) fn push_with_delay(
        &mut self,
        chunk: &[u8],
        delay: Option<Duration>,
    ) -> Result<(), ResponseError> {
        if let Some(error) = self.failure {
            return Err(error);
        }
        self.response.retry_after = delay;
        let result = self
            .framing
            .push(chunk, |frame| self.response.accept(frame));
        if let Err(error) = result {
            let error = self
                .response
                .provider_failure
                .map_or(ResponseError::Stream(error), ResponseError::Provider);
            self.failure = Some(error);
            return Err(error);
        }
        Ok(())
    }

    pub fn has_usage(&self) -> bool {
        self.response.usage.has_measurements()
    }

    pub fn measured(&self) -> (RunUsage, bool) {
        self.response.usage.measured()
    }

    pub fn finish(self, secrets: &CodexSecrets) -> Result<NativeResponse, ResponseError> {
        if let Some(error) = self.failure {
            return Err(error);
        }
        self.framing.eof()?;
        self.response.finish(secrets)
    }
}

struct Call {
    call_id: String,
    name: String,
    deltas: String,
    args: Option<Value>,
    done: bool,
}

struct Assembly<'a> {
    offered: &'a [&'a str],
    now_ms: i64,
    retry_after: Option<Duration>,
    usage: NativeUsage,
    terminal: Option<(bool, Option<Vec<Value>>)>,
    sentinel: bool,
    calls: HashMap<String, Call>,
    call_ids: HashSet<String>,
    active: Option<String>,
    items: Vec<Value>,
    delta_text: String,
    provider_failure: Option<ProviderFailure>,
}

const CALL: StreamError = StreamError::Protocol("sse-call");
const ITEM: StreamError = StreamError::Protocol("sse-item-shape");
const EVENT: StreamError = StreamError::Protocol("sse-event-shape");
const RESPONSE: StreamError = StreamError::Protocol("sse-response-shape");
const POST_TERMINAL: StreamError = StreamError::Protocol("sse-post-terminal");

impl Assembly<'_> {
    fn accept(&mut self, frame: Frame) -> Result<(), StreamError> {
        let Frame::Event(event) = frame else {
            if self.terminal.is_none() || self.sentinel {
                return Err(StreamError::Framing);
            }
            self.sentinel = true;
            return Ok(());
        };
        if self.terminal.is_some() {
            return Err(POST_TERMINAL);
        }
        if !event.is_object() {
            return Err(EVENT);
        }
        let kind = event["type"].as_str().unwrap_or_default();
        if matches!(
            kind,
            "response.metadata" | "codex.response.metadata" | "keepalive"
        ) {
            return informational(kind, &event);
        }
        let name = kind.strip_prefix("response.").unwrap_or_default();
        if [
            "web_search",
            "file_search",
            "computer",
            "code_interpreter",
            "image_generation",
            "mcp",
            "tool",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        {
            return Err(StreamError::Policy);
        }
        let terminal = matches!(
            kind,
            "response.completed" | "response.done" | "response.incomplete"
        );
        let response = event.get("response");
        if (terminal || kind == "response.failed") && response.is_none() {
            return Err(StreamError::Protocol("sse-terminal-envelope"));
        }
        if !matches!(
            kind,
            "error"
                | "response.created"
                | "response.queued"
                | "response.in_progress"
                | "response.completed"
                | "response.done"
                | "response.incomplete"
                | "response.failed"
                | "response.cancelled"
                | "response.output_item.added"
                | "response.output_item.done"
                | "response.content_part.added"
                | "response.content_part.done"
                | "response.output_text.delta"
                | "response.output_text.done"
                | "response.output_text.annotation.added"
                | "response.refusal.delta"
                | "response.refusal.done"
                | "response.reasoning_summary_part.added"
                | "response.reasoning_summary_part.done"
                | "response.reasoning_summary_text.delta"
                | "response.reasoning_summary_text.done"
                | "response.reasoning_text.delta"
                | "response.reasoning_text.done"
                | "response.function_call_arguments.delta"
                | "response.function_call_arguments.done"
        ) {
            return Err(StreamError::Event(rejected_event_label(
                event["type"].as_str(),
            )));
        }
        if let Some(response) = response {
            self.response(kind, response, terminal)?;
        }
        if kind == "error" {
            return Err(self.provider_error(&event));
        }
        if kind == "response.cancelled" {
            return Err(StreamError::Aborted);
        }
        if let Some(item) = event.get("item") {
            validate_item(item, self.offered)?;
        }
        if let Some(part) = event.get("part") {
            validate_part(part, kind.starts_with("response.reasoning"))?;
        }
        let delta = if kind.ends_with(".delta") {
            Some(
                event["delta"]
                    .as_str()
                    .ok_or(StreamError::Protocol("sse-delta"))?,
            )
        } else {
            None
        };
        match kind {
            "response.output_item.added" | "response.output_item.done" => {
                self.item(&event["item"], kind.ends_with(".done"))?
            }
            "response.function_call_arguments.delta" | "response.function_call_arguments.done" => {
                self.arguments(&event, delta)?
            }
            "response.output_text.delta" => self.delta_text.push_str(delta.unwrap_or_default()),
            "response.content_part.added"
            | "response.content_part.done"
            | "response.reasoning_summary_part.added"
            | "response.reasoning_summary_part.done" => {
                validate_part(&event["part"], kind.starts_with("response.reasoning"))?;
            }
            "response.output_text.done"
            | "response.reasoning_text.done"
            | "response.reasoning_summary_text.done"
                if event["text"].as_str().is_none() =>
            {
                return Err(EVENT);
            }
            "response.refusal.done" if event["refusal"].as_str().is_none() => return Err(EVENT),
            "response.output_text.annotation.added" if !event["annotation"].is_object() => {
                return Err(EVENT);
            }
            _ => (),
        }
        Ok(())
    }

    fn response(
        &mut self,
        kind: &str,
        response: &Value,
        terminal: bool,
    ) -> Result<(), StreamError> {
        let response = response.as_object().ok_or(RESPONSE)?;
        if let Some(usage) = response.get("usage").filter(|u| !u.is_null()) {
            self.usage
                .record(usage)
                .map_err(|_| StreamError::Protocol("usage-validation"))?;
        }
        if let Some(tools) = response.get("tools") {
            for tool in tools.as_array().ok_or(RESPONSE)? {
                if tool["type"] != "function"
                    || !self
                        .offered
                        .contains(&tool["name"].as_str().unwrap_or_default())
                {
                    return Err(StreamError::Policy);
                }
            }
        }
        let output = response
            .get("output")
            .map(|v| v.as_array().ok_or(RESPONSE))
            .transpose()?;
        if let Some(items) = output {
            for item in items {
                validate_item(item, self.offered)?;
            }
        }
        if response.get("error").is_some_and(|v| !v.is_null()) || kind == "response.failed" {
            return Err(self.provider_error(&Value::Object(response.clone())));
        }
        if terminal {
            self.reconcile(output)?;
            let interrupted = match response.get("status") {
                None => kind == "response.incomplete",
                Some(status) => match status.as_str() {
                    Some("completed") => kind == "response.incomplete",
                    Some("incomplete") => true,
                    Some("cancelled") => return Err(StreamError::Aborted),
                    _ => return Err(RESPONSE),
                },
            };
            self.terminal = Some((interrupted, output.cloned()));
        }
        Ok(())
    }

    fn provider_error(&mut self, response: &Value) -> StreamError {
        self.provider_failure = Some(classify_failure_with_delay(
            None,
            response,
            self.retry_after,
            self.now_ms,
        ));
        StreamError::Protocol("sse-provider-error")
    }

    fn item(&mut self, item: &Value, done: bool) -> Result<(), StreamError> {
        validate_item(item, self.offered)?;
        if item["type"] != "function_call" {
            if self.active.is_some() {
                return Err(CALL);
            }
            if done {
                self.items.push(item.clone());
            }
            return Ok(());
        }
        let (id, call_id, name, args) = call_fields(item)?;
        if !done {
            if self.active.is_some()
                || self.calls.contains_key(id)
                || !self.call_ids.insert(call_id.to_owned())
            {
                return Err(CALL);
            }
            self.active = Some(id.to_owned());
            self.calls.insert(
                id.to_owned(),
                Call {
                    call_id: call_id.into(),
                    name: name.into(),
                    deltas: args.into(),
                    args: None,
                    done: false,
                },
            );
            return Ok(());
        }
        let call = self.calls.get_mut(id).ok_or(CALL)?;
        if self.active.as_deref() != Some(id)
            || call.done
            || call.call_id != call_id
            || call.name != name
        {
            return Err(CALL);
        }
        let args = parse_arguments(args)?;
        compare_arguments(call, &args)?;
        call.args = Some(args);
        call.done = true;
        self.active = None;
        self.items.push(item.clone());
        Ok(())
    }

    fn arguments(&mut self, event: &Value, delta: Option<&str>) -> Result<(), StreamError> {
        let id = event["item_id"].as_str().ok_or(CALL)?;
        let call = self.calls.get_mut(id).ok_or(CALL)?;
        if self.active.as_deref() != Some(id) || call.done || call.args.is_some() {
            return Err(CALL);
        }
        if event.get("name").is_some_and(|n| n != &call.name) {
            return Err(StreamError::Policy);
        }
        if let Some(delta) = delta {
            call.deltas.push_str(delta);
        } else {
            let args = parse_arguments(event["arguments"].as_str().ok_or(CALL)?)?;
            compare_arguments(call, &args)?;
            call.args = Some(args);
        }
        Ok(())
    }

    fn reconcile(&self, output: Option<&Vec<Value>>) -> Result<(), StreamError> {
        if self.active.is_some() {
            return Err(CALL);
        }
        let mut seen = HashSet::new();
        let mut output_ids = HashSet::new();
        for item in output.into_iter().flatten() {
            if let Some(id) = item["id"].as_str()
                && (!output_ids.insert(id)
                    || (item["type"] != "function_call" && self.calls.contains_key(id)))
            {
                return Err(CALL);
            }
            if item["type"] != "function_call" {
                continue;
            }
            let (id, call_id, name, args) = call_fields(item)?;
            let call = self.calls.get(id).ok_or(CALL)?;
            if !seen.insert(id)
                || !call.done
                || call.call_id != call_id
                || call.name != name
                || call.args.as_ref() != Some(&parse_arguments(args)?)
            {
                return Err(CALL);
            }
        }
        if seen.len() == self.calls.len() {
            Ok(())
        } else {
            Err(CALL)
        }
    }

    fn finish(self, secrets: &CodexSecrets) -> Result<NativeResponse, ResponseError> {
        let Some((interrupted, output)) = self.terminal else {
            return Err(StreamError::Framing.into());
        };
        if interrupted {
            return Err(ResponseError::Incomplete);
        }
        secrets
            .inspect(&self.delta_text, &Value::Array(self.items.clone()))
            .map_err(|_| ResponseError::CredentialEcho)?;
        let mut history = output
            .filter(|items| !items.is_empty())
            .unwrap_or(self.items);
        let mut text = String::new();
        for item in &history {
            if item["type"] == "message" {
                for part in item["content"].as_array().into_iter().flatten() {
                    if let Some(fragment) =
                        part["text"].as_str().or_else(|| part["refusal"].as_str())
                    {
                        text.push_str(fragment);
                    }
                }
            }
        }
        if text.is_empty() && !self.delta_text.is_empty() {
            text.clone_from(&self.delta_text);
            history.push(json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":text,"annotations":[]}]}));
        }
        let native = Value::Array(history);
        secrets
            .inspect(&text, &native)
            .map_err(|_| ResponseError::CredentialEcho)?;
        let Value::Array(history) = native else {
            unreachable!()
        };
        let mut calls = Vec::new();
        for item in &history {
            if item["type"] == "function_call" {
                let (_, id, name, args) = call_fields(item)?;
                calls.push(ToolCall {
                    id: id.into(),
                    name: name.into(),
                    input: parse_arguments(args)?,
                });
            }
        }
        let (usage, usage_complete) = self.usage.measured();
        Ok(NativeResponse {
            text,
            history,
            calls,
            usage,
            usage_complete,
        })
    }
}

fn informational(kind: &str, event: &Value) -> Result<(), StreamError> {
    let fields = event.as_object().ok_or(EVENT)?;
    if kind == "keepalive" {
        return if fields.len() == 2 && count(&event["sequence_number"]).is_some() {
            Ok(())
        } else {
            Err(EVENT)
        };
    }
    for (key, value) in fields {
        let valid = match key.as_str() {
            "type" => true,
            "response_id" => value.is_string(),
            "sequence_number" => count(value).is_some(),
            "headers" | "metadata" => value.is_object(),
            "safety_buffering" => value.is_object() || value.is_boolean() || value.is_null(),
            _ => false,
        };
        if !valid {
            return Err(EVENT);
        }
    }
    Ok(())
}

fn validate_item(item: &Value, offered: &[&str]) -> Result<(), StreamError> {
    if !item.is_object() {
        return Err(ITEM);
    }
    match item["type"].as_str() {
        Some("function_call") => {
            let (_, _, name, _) = call_fields(item)?;
            if !offered.contains(&name) {
                return Err(StreamError::Policy);
            }
        }
        Some("message" | "reasoning") => {
            for key in ["content", "summary"] {
                if let Some(parts) = item.get(key) {
                    for part in parts.as_array().ok_or(ITEM)? {
                        validate_part(part, item["type"] == "reasoning")?;
                    }
                }
            }
        }
        _ => return Err(StreamError::Policy),
    }
    Ok(())
}

fn validate_part(part: &Value, reasoning: bool) -> Result<(), StreamError> {
    let key = match (reasoning, part["type"].as_str()) {
        (true, Some("summary_text" | "reasoning_text")) | (false, Some("output_text")) => "text",
        (false, Some("refusal")) => "refusal",
        _ => return Err(StreamError::Policy),
    };
    if part[key].is_string() {
        Ok(())
    } else {
        Err(StreamError::Protocol("sse-part-shape"))
    }
}

fn call_fields(item: &Value) -> Result<(&str, &str, &str, &str), StreamError> {
    let string = |key| item[key].as_str().ok_or(ITEM);
    let (id, call_id, name, args) = (
        string("id")?,
        string("call_id")?,
        string("name")?,
        string("arguments")?,
    );
    if id.is_empty() || call_id.is_empty() {
        return Err(ITEM);
    }
    Ok((id, call_id, name, args))
}

fn parse_arguments(args: &str) -> Result<Value, StreamError> {
    serde_json::from_str::<Value>(args)
        .ok()
        .filter(Value::is_object)
        .ok_or(CALL)
}

fn compare_arguments(call: &Call, args: &Value) -> Result<(), StreamError> {
    if (!call.deltas.is_empty() && &parse_arguments(&call.deltas)? != args)
        || call.args.as_ref().is_some_and(|parsed| parsed != args)
    {
        Err(CALL)
    } else {
        Ok(())
    }
}
