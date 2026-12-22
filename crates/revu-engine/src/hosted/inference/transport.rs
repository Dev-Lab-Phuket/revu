//! Fixed operator HTTPS transport. No discovery, fallback, retries, or tools.

use reqwest::{StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};

use super::REQUEST_TIMEOUT;
use crate::{
    hosted::{
        contracts::{HostedError, HostedResult},
        transport::strict_https_client,
    },
    runner::{
        contracts::{Billing, BoxFuture, RunUsage, Transport, TurnRequest, TurnResponse},
        direct::{HOSTED_COMPLETION_TOKENS, hosted_input_token_bound},
        http::{ApiTransport, TransportError, contains_credential},
        routing::Route,
        usage::TurnAccounting,
    },
};

const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_TEXT_BYTES: usize = 24 * 1024;
const BAD_RESPONSE: TransportError = TransportError::Protocol("invalid hosted completion response");

pub(super) struct MeteredChat {
    endpoint: url::Url,
    model: String,
    authorization: header::HeaderValue,
    key: String,
    client: reqwest::Client,
}

impl MeteredChat {
    pub(super) fn new(endpoint: url::Url, model: String, key: String) -> HostedResult<Self> {
        let invalid = HostedError("invalid hosted completion route");
        if endpoint.scheme() != "https"
            || endpoint.host_str().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || !endpoint.path().ends_with("/chat/completions")
            || model.is_empty()
            || model.len() > 160
            || !model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
        {
            return Err(invalid);
        }
        let credential = || HostedError("invalid hosted completion credential");
        if key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(credential());
        }
        let mut authorization =
            header::HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| credential())?;
        authorization.set_sensitive(true);
        Ok(Self {
            endpoint,
            model,
            authorization,
            key,
            client: strict_https_client(REQUEST_TIMEOUT)?,
        })
    }

    pub(super) fn validate(&self, request: &TurnRequest<'_>) -> Result<(), TransportError> {
        let route = request.route;
        if route.alias() != "hosted-metered"
            || route.url() != &self.endpoint
            || route.model() != self.model
            || route.billing() != Billing::Api
            || route.codex().is_some()
            || route.transport() != Some(ApiTransport::OpenAiCompatible)
            || route.fallback_from().is_some()
            || route.provider_pin().is_some()
        {
            return Err(TransportError::Endpoint);
        }
        let body = request.body.as_object().ok_or(TransportError::Endpoint)?;
        if body.len() != 3
            || request.body["model"] != self.model
            || request.body["max_completion_tokens"] != HOSTED_COMPLETION_TOKENS
        {
            return Err(TransportError::Endpoint);
        }
        let messages = body
            .get("messages")
            .and_then(Value::as_array)
            .ok_or(TransportError::Endpoint)?;
        if messages.len() != 2
            || messages
                .iter()
                .zip(["system", "user"])
                .any(|(message, role)| {
                    message["role"] != role
                        || !message["content"].is_string()
                        || !message.as_object().is_some_and(|m| m.len() == 2)
                })
        {
            return Err(TransportError::Endpoint);
        }
        Ok(())
    }
}

impl Transport for MeteredChat {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            self.validate(&request)?;
            let input_cap =
                hosted_input_token_bound(request.body).ok_or(TransportError::Endpoint)?;
            let mut response = self
                .client
                .post(self.endpoint.clone())
                .header(header::AUTHORIZATION, self.authorization.clone())
                .header(header::ACCEPT, "application/json")
                .timeout(request.timeout)
                .json(request.body)
                .send()
                .await
                .map_err(network_error)?;
            let status = response.status();
            if status != StatusCode::OK {
                return Err(if status.is_redirection() {
                    TransportError::Redirect
                } else {
                    TransportError::Http {
                        status: status.as_u16(),
                        retry_after: None,
                    }
                });
            }
            if response
                .content_length()
                .is_some_and(|n| n > MAX_RESPONSE_BYTES as u64)
            {
                return Err(BAD_RESPONSE);
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(network_error)? {
                if chunk.len() > MAX_RESPONSE_BYTES - bytes.len() {
                    return Err(BAD_RESPONSE);
                }
                bytes.extend_from_slice(&chunk);
            }
            decode(request.route, &bytes, &self.key, input_cap)
        })
    }
}

fn network_error(error: reqwest::Error) -> TransportError {
    if error.is_timeout() {
        TransportError::Timeout
    } else {
        TransportError::Network
    }
}

#[derive(Deserialize)]
struct Completion {
    model: String,
    // Checked separately: a malformed answer must not hide its measured cost.
    #[serde(default)]
    choices: Value,
    usage: Usage,
    error: Option<Value>,
}

#[derive(Deserialize)]
struct Choice {
    index: u32,
    finish_reason: Option<String>,
    message: Message,
}

#[derive(Deserialize)]
struct Message {
    role: String,
    content: Option<String>,
    refusal: Option<Value>,
    tool_calls: Option<Value>,
    function_call: Option<Value>,
}

#[derive(Deserialize)]
struct Usage {
    prompt_tokens: u64,
    completion_tokens: u64,
    total_tokens: u64,
}

pub(super) fn decode(
    route: &Route,
    bytes: &[u8],
    key: &str,
    input_cap: u64,
) -> Result<TurnResponse, TransportError> {
    let response: Completion = serde_json::from_slice(bytes).map_err(|_| BAD_RESPONSE)?;
    let usage = response.usage;
    if response.model != route.model()
        || response.error.is_some()
        || usage.prompt_tokens == 0
        || usage.prompt_tokens > input_cap
        || usage.completion_tokens > HOSTED_COMPLETION_TOKENS
        || usage.prompt_tokens.checked_add(usage.completion_tokens) != Some(usage.total_tokens)
    {
        return Err(BAD_RESPONSE);
    }
    // A complete accounting envelope can accompany a failed answer (truncation,
    // refusal, forbidden tool call); retain measured usage, not the answer.
    let text = serde_json::from_value::<[Choice; 1]>(response.choices)
        .ok()
        .filter(|_| usage.completion_tokens != 0)
        .and_then(|[choice]| answer(choice, key))
        .unwrap_or_default();
    // Totals alone set the charge: every cache and reasoning bucket is billed at
    // the full rate, so optional details are neither needed nor trusted.
    let counts = RunUsage {
        input: usage.prompt_tokens,
        output: usage.completion_tokens,
        turns: 1,
        ..RunUsage::default()
    };
    Ok(TurnResponse::new(
        text.clone(),
        Vec::new(),
        json!({"role": "assistant", "content": text}),
        TurnAccounting::new(route, counts, true),
    ))
}

fn answer(choice: Choice, key: &str) -> Option<String> {
    let message = choice.message;
    if choice.index != 0
        || choice.finish_reason.as_deref() != Some("stop")
        || message.role != "assistant"
        || message.refusal.is_some()
        || message.tool_calls.is_some()
        || message.function_call.is_some()
    {
        return None;
    }
    message.content.filter(|text| {
        !text.is_empty() && text.len() <= MAX_TEXT_BYTES && !contains_credential(text, key)
    })
}
