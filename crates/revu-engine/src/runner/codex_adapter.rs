//! Native request encoding and single-attempt HTTP/SSE decoding.

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    codex_admission::{ProviderFailure, classify_failure},
    codex_credentials::CodexCredentials,
    codex_response::{NativeResponse, ResponseError, ResponseReader},
    codex_secrets::{CodexSecrets, derived_account},
    contracts::RunUsage,
    deadline::RequestDeadline,
    http::{CodexHttpRequest, HttpClient, TransportError},
};

pub struct Request<'a> {
    pub model: &'a str,
    pub instructions: &'a str,
    pub history: &'a [Value],
    pub tools: Vec<Value>,
    pub session: &'a str,
    pub effort: Option<&'a str>,
    pub allow_calls: bool,
}

impl Request<'_> {
    pub fn body(self) -> Value {
        let mut body = json!({
            "model":self.model, "instructions":self.instructions, "input":self.history,
            "stream":true, "store":false, "text":{"verbosity":"low"},
            "include":["reasoning.encrypted_content"], "prompt_cache_key":self.session,
            "parallel_tool_calls":true, "tool_choice":if self.allow_calls { "auto" } else { "none" },
        });
        if !self.tools.is_empty() {
            body["tools"] = Value::Array(self.tools);
        }
        if let Some(effort) = self.effort {
            body["reasoning"] = json!({"effort":effort,"summary":"auto"});
        }
        body
    }
}

pub fn user_text(text: &str) -> Value {
    json!({"role":"user","content":[{"type":"input_text","text":text}]})
}

pub enum AttemptError {
    Http(TransportError),
    Response(ResponseError),
}

pub struct FailedAttempt {
    pub error: AttemptError,
    pub usage: RunUsage,
    pub measured: bool,
    pub retry_after: Option<std::time::Duration>,
}

pub struct Attempt<'a> {
    pub body: &'a Value,
    pub credentials: &'a CodexCredentials,
    pub secrets: &'a CodexSecrets,
    pub now_ms: i64,
    pub deadline: RequestDeadline,
    pub cancel: &'a CancellationToken,
}

impl Attempt<'_> {
    pub async fn send(self, http: &HttpClient) -> Result<NativeResponse, Box<FailedAttempt>> {
        let credentials = self.credentials;
        let account = credentials
            .account_id
            .clone()
            .or_else(|| derived_account(&credentials.access));
        let Some(account_id) = account.as_deref().filter(|id| !id.is_empty()) else {
            return Err(Box::new(FailedAttempt {
                error: AttemptError::Response(ResponseError::Provider(ProviderFailure::Auth)),
                usage: RunUsage::default(),
                measured: false,
                retry_after: None,
            }));
        };
        let offered = self.body["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tool| tool["name"].as_str())
            .collect::<Vec<_>>();
        let mut reader = ResponseReader::new(&offered, self.now_ms);
        let mut error_body = Vec::new();
        let mut rejected = None;
        let result = http
            .codex_responses(
                CodexHttpRequest {
                    body: self.body,
                    access: &credentials.access,
                    account_id,
                    session_id: self.body["prompt_cache_key"].as_str().unwrap_or_default(),
                    secrets: self.secrets,
                },
                self.deadline,
                self.cancel,
                |head, chunk| {
                    if (200..300).contains(&head.status) {
                        reader
                            .push(chunk, head.retry_after.as_deref())
                            .map_err(|error| {
                                let delay = head.retry_after.as_deref().and_then(|value| {
                                    super::retry::codex_retry_after(value, self.now_ms)
                                });
                                rejected = Some((AttemptError::Response(error), delay));
                                TransportError::Protocol("Codex response refused")
                            })?;
                    } else {
                        error_body.extend_from_slice(chunk);
                    }
                    Ok(())
                },
            )
            .await;
        let (usage, _) = reader.measured();
        let measured = reader.has_usage();
        let failure = |error, retry_after| {
            Box::new(FailedAttempt {
                error,
                usage,
                measured,
                retry_after,
            })
        };
        match result {
            Err(error) => {
                let (error, delay) = rejected.unwrap_or((AttemptError::Http(error), None));
                Err(failure(error, delay))
            }
            Ok(head) if !(200..300).contains(&head.status) => {
                let body = serde_json::from_slice(&error_body).unwrap_or(Value::Null);
                let kind = classify_failure(
                    Some(head.status),
                    &body,
                    head.retry_after.as_deref(),
                    self.now_ms,
                );
                let delay = head
                    .retry_after
                    .as_deref()
                    .and_then(|value| super::retry::codex_retry_after(value, self.now_ms));
                Err(failure(
                    AttemptError::Response(ResponseError::Provider(kind)),
                    delay,
                ))
            }
            Ok(_) => reader
                .finish(self.secrets)
                .map_err(|error| failure(AttemptError::Response(error), None)),
        }
    }
}
