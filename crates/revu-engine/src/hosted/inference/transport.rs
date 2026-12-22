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
        contracts::{Billing, BoxFuture, Transport, TurnRequest, TurnResponse},
        direct::{HOSTED_COMPLETION_TOKENS, hosted_input_token_bound},
        http::{ApiTransport, TransportError},
        openai_compatible,
        routing::Route,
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
struct Completion<'a> {
    model: &'a str,
    choices: Vec<Choice<'a>>,
    usage: Usage,
    error: Option<Value>,
}

#[derive(Deserialize)]
struct Choice<'a> {
    index: u32,
    finish_reason: Option<&'a str>,
    message: Message<'a>,
}

#[derive(Deserialize)]
struct Message<'a> {
    role: &'a str,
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
    let response: Completion<'_> = serde_json::from_slice(bytes).map_err(|_| BAD_RESPONSE)?;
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
    let valid =
        match response.choices.as_slice() {
            [choice] => {
                choice.index == 0
                    && choice.finish_reason == Some("stop")
                    && choice.message.role == "assistant"
                    && choice.message.refusal.is_none()
                    && choice.message.tool_calls.is_none()
                    && choice.message.function_call.is_none()
                    && usage.completion_tokens != 0
                    && choice.message.content.as_ref().is_some_and(|s| {
                        !s.is_empty() && s.len() <= MAX_TEXT_BYTES && !s.contains(key)
                    })
            }
            _ => false,
        };
    let mut envelope: Value = serde_json::from_slice(bytes).map_err(|_| BAD_RESPONSE)?;
    if !valid {
        envelope["choices"] = json!([{"finish_reason":"stop", "message":{"content":""}}]);
    } else if let Some(message) = envelope["choices"][0]["message"].as_object_mut()
        && message.get("tool_calls").is_some_and(Value::is_null)
    {
        // The shared decoder requires an array when the field is present.
        message.remove("tool_calls");
    }
    let mut turn = openai_compatible::decode_turn_with_key(
        route,
        &serde_json::to_vec(&envelope).map_err(|_| BAD_RESPONSE)?,
        Some(key),
    )?;
    // The existing decoder preserves cache and reasoning buckets. Require its
    // totals to agree with the exact integer, non-saturating usage envelope.
    let counts = &turn.accounting.usage;
    if counts.input.checked_add(counts.cache_read) != Some(usage.prompt_tokens)
        || counts.output.checked_add(counts.reasoning) != Some(usage.completion_tokens)
    {
        turn.accounting.usage_complete = false;
    }
    Ok(turn)
}
