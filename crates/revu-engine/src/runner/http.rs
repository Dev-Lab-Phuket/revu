//! Shared, bounded HTTP boundary for the API adapters.

use std::{sync::LazyLock, time::Duration};

use regex::Regex;
use reqwest::{Client, Response, header};
use revu_core::{config::direct_url, control::js_whitespace};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use url::Url;

pub const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
pub const ANTHROPIC_VERSION: &str = "2023-06-01";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApiTransport {
    OpenAiCompatible,
    Anthropic,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum TransportError {
    #[error("endpoint must use HTTPS or loopback HTTP without userinfo, query, or fragment")]
    Endpoint,
    #[error(
        "loopback HTTP is blocked while proxy environment is configured without an exact NO_PROXY host"
    )]
    Proxy,
    #[error("endpoint API key is required")]
    Authentication,
    #[error("request aborted")]
    Aborted,
    #[error("request timed out")]
    Timeout,
    #[error("redirect refused")]
    Redirect,
    #[error("network request failed")]
    Network,
    #[error("request failed ({status})")]
    Http {
        status: u16,
        retry_after: Option<String>,
    },
    #[error("{0}")]
    Protocol(&'static str),
}

impl TransportError {
    pub fn retryable(&self) -> bool {
        matches!(
            self,
            Self::Network
                | Self::Timeout
                | Self::Http {
                    status: 429 | 500..=599,
                    ..
                }
        )
    }
}

pub fn validate_endpoint(
    raw: &str,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Url, TransportError> {
    let url = direct_url(raw).ok_or(TransportError::Endpoint)?;
    if url.scheme() == "http"
        && [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "http_proxy",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
        ]
        .iter()
        .any(|name| env(name).is_some_and(|v| !v.is_empty()))
    {
        let host = url.host_str().ok_or(TransportError::Endpoint)?;
        let exact = format!("{host}:{}", url.port().unwrap_or(80));
        let mut lists = ["NO_PROXY", "no_proxy"]
            .into_iter()
            .filter_map(env)
            .filter(|v| !v.is_empty())
            .peekable();
        if lists.peek().is_none()
            || !lists.all(|list| {
                list.split(',')
                    .map(|v| v.trim_matches(js_whitespace))
                    .any(|v| v == host || v == exact)
            })
        {
            return Err(TransportError::Proxy);
        }
    }
    Ok(url)
}

pub const CODEX_TOKEN_URL: &str = "https://auth.openai.com/oauth/token";
pub const CODEX_RESPONSES_URL: &str = "https://chatgpt.com/backend-api/codex/responses";
const MAX_TOKEN_BYTES: usize = 65_536;

pub struct HttpClient {
    client: Client,
    #[cfg(any(test, feature = "test-support"))]
    codex_fixture_origin: Option<Url>,
    #[cfg(any(test, feature = "test-support"))]
    codex_fixture_clock: Option<Box<dyn Fn() -> i64 + Send + Sync>>,
}

/// One physical attempt. Retry and quota decisions belong to the runner.
pub struct CodexHttpRequest<'a> {
    pub body: &'a Value,
    pub access: &'a str,
    pub account_id: &'a str,
    pub session_id: &'a str,
    pub secrets: &'a super::codex_secrets::CodexSecrets,
}

#[derive(PartialEq, Eq)]
pub struct CodexHttpHead {
    pub status: u16,
    pub retry_after: Option<String>,
}

impl std::fmt::Debug for CodexHttpHead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CodexHttpHead")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

pub struct HttpRequest<'a> {
    pub transport: ApiTransport,
    pub base_url: &'a str,
    pub key_env: Option<&'a str>,
    pub body: &'a Value,
    pub timeout: Duration,
    pub cancel: &'a CancellationToken,
}

impl HttpClient {
    pub fn new() -> Result<Self, TransportError> {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .build()
            .map(|client| Self {
                client,
                #[cfg(any(test, feature = "test-support"))]
                codex_fixture_origin: None,
                #[cfg(any(test, feature = "test-support"))]
                codex_fixture_clock: None,
            })
            .map_err(|_| TransportError::Network)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn with_codex_fixture_origin(origin: &str) -> Result<Self, TransportError> {
        let url = direct_url(origin).ok_or(TransportError::Endpoint)?;
        if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.path() != "/" {
            return Err(TransportError::Endpoint);
        }
        let mut client = Self::new()?;
        client.codex_fixture_origin = Some(url);
        Ok(client)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn with_codex_fixture_clock(
        mut self,
        clock: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Self {
        self.codex_fixture_clock = Some(Box::new(clock));
        self
    }

    pub(super) fn codex_retry_now_ms(&self) -> i64 {
        #[cfg(any(test, feature = "test-support"))]
        if let Some(clock) = &self.codex_fixture_clock {
            return clock();
        }
        crate::state::subscription::unix_ms()
    }

    fn codex_url(&self, production: &str) -> Url {
        let production = Url::parse(production).expect("constant Codex URL");
        #[cfg(any(test, feature = "test-support"))]
        if let Some(origin) = &self.codex_fixture_origin {
            let mut fixture = origin.clone();
            fixture.set_path(production.path());
            return fixture;
        }
        production
    }

    pub async fn codex_token(
        &self,
        form: &[(&str, &str)],
        deadline: super::deadline::RequestDeadline,
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>, TransportError> {
        let url = self.codex_url(CODEX_TOKEN_URL);
        deadline
            .run(cancel, async {
                let response = self
                    .client
                    .post(url)
                    .form(form)
                    .send()
                    .await
                    .map_err(network_error)?;
                check_redirect(&response)?;
                if !response.status().is_success() {
                    return Err(TransportError::Http {
                        status: response.status().as_u16(),
                        retry_after: None,
                    });
                }
                let mut body = Vec::new();
                read_chunks(
                    response,
                    MAX_TOKEN_BYTES,
                    "Codex response exceeds size limit",
                    |chunk| {
                        body.extend_from_slice(chunk);
                        Ok(())
                    },
                )
                .await?;
                Ok(body)
            })
            .await
    }

    /// The adapter owns the attempt-local accumulator; nothing is dispatched from `chunk`.
    /// Auth failures need only headers; other error bodies are bounded for quota classification.
    pub async fn codex_responses(
        &self,
        args: CodexHttpRequest<'_>,
        deadline: super::deadline::RequestDeadline,
        cancel: &CancellationToken,
        mut chunk: impl FnMut(&CodexHttpHead, &[u8]) -> Result<(), TransportError>,
    ) -> Result<CodexHttpHead, TransportError> {
        let url = self.codex_url(CODEX_RESPONSES_URL);
        deadline
            .run(cancel, async {
                let response = self
                    .client
                    .post(url)
                    .bearer_auth(args.access)
                    .header("chatgpt-account-id", args.account_id)
                    .header("originator", "revu")
                    .header(header::USER_AGENT, "revu")
                    .header("openai-beta", "responses=experimental")
                    .header(header::ACCEPT, "text/event-stream")
                    .header("session_id", args.session_id)
                    .header("x-client-request-id", args.session_id)
                    .json(args.body)
                    .send()
                    .await
                    .map_err(network_error)?;
                check_redirect(&response)?;
                let retry_after = response
                    .headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    // Expose only restricted scalar metadata, never a provider-authored string.
                    // Using a far-future clock here checks date syntax without imposing a second clock.
                    .filter(|value| {
                        value.len() <= 128
                            && super::retry::codex_retry_after(value, i64::MAX).is_some()
                            && !args
                                .secrets
                                .contains_current(value, args.access, args.account_id)
                    })
                    .map(str::to_owned);
                let head = CodexHttpHead {
                    status: response.status().as_u16(),
                    retry_after,
                };
                if matches!(head.status, 401 | 403) {
                    return Ok(head);
                }
                read_chunks(
                    response,
                    MAX_RESPONSE_BYTES,
                    "Codex response exceeds size limit",
                    |bytes| chunk(&head, bytes),
                )
                .await?;
                Ok(head)
            })
            .await
    }

    /// Advisory OpenAI-compatible model inventory, without inference or fallback.
    pub async fn model_inventory(
        &self,
        base_url: &str,
        key_env: Option<&str>,
        env: &dyn Fn(&str) -> Option<String>,
        timeout: Duration,
    ) -> Result<Vec<u8>, TransportError> {
        let mut url = validate_endpoint(base_url, env)?;
        let key_env = key_env.filter(|name| !name.is_empty());
        let key = key_env.and_then(env).filter(|key| !key.is_empty());
        if (url.scheme() == "https" || key_env.is_some()) && key.is_none() {
            return Err(TransportError::Authentication);
        }
        url.set_path(&format!("{}/models", url.path().trim_end_matches('/')));
        let mut request = self.client.get(url).timeout(timeout);
        if let Some(key) = key {
            request = request.bearer_auth(key);
        }
        let response = request.send().await.map_err(network_error)?;
        if response.status().is_redirection() {
            return Err(TransportError::Redirect);
        }
        if !response.status().is_success() {
            return Err(TransportError::Http {
                status: response.status().as_u16(),
                retry_after: None,
            });
        }
        let mut body = Vec::new();
        read_chunks(
            response,
            256 * 1024,
            "model inventory exceeds size limit",
            |chunk| {
                body.extend_from_slice(chunk);
                Ok(())
            },
        )
        .await?;
        Ok(body)
    }

    pub async fn post(
        &self,
        args: HttpRequest<'_>,
        env: &(dyn Fn(&str) -> Option<String> + Sync),
    ) -> Result<Vec<u8>, TransportError> {
        self.post_and_decode(args, env, |bytes, _| Ok(bytes)).await
    }

    pub(super) async fn post_and_decode<T>(
        &self,
        args: HttpRequest<'_>,
        env: &(dyn Fn(&str) -> Option<String> + Sync),
        decode: impl FnOnce(Vec<u8>, Option<&str>) -> Result<T, TransportError>,
    ) -> Result<T, TransportError> {
        let mut url = validate_endpoint(args.base_url, env)?;
        let key = args
            .key_env
            .filter(|name| !name.is_empty())
            .and_then(env)
            .filter(|key| !key.is_empty());
        if url.scheme() == "https" && key.is_none() {
            return Err(TransportError::Authentication);
        }
        let path = url.path();
        let path = match args.transport {
            ApiTransport::OpenAiCompatible => format!(
                "{}/chat/completions",
                path.strip_suffix('/').unwrap_or(path)
            ),
            ApiTransport::Anthropic => {
                let path = path
                    .strip_suffix("/v1/")
                    .or_else(|| path.strip_suffix("/v1"))
                    .unwrap_or(path);
                format!("{}/v1/messages", path.strip_suffix('/').unwrap_or(path))
            }
        };
        url.set_path(&path);
        let mut request = self.client.post(url).json(args.body).timeout(args.timeout);
        match args.transport {
            ApiTransport::OpenAiCompatible => {
                if let Some(key) = &key {
                    request = request.bearer_auth(key);
                }
            }
            ApiTransport::Anthropic => {
                request = request.header("anthropic-version", ANTHROPIC_VERSION);
                if let Some(key) = &key {
                    request = request.header("x-api-key", key);
                }
            }
        }
        tokio::select! {
            biased;
            () = args.cancel.cancelled() => Err(TransportError::Aborted),
            result = async {
                let response = request.send().await.map_err(network_error)?;
                let bytes = read_response(response, key.as_deref()).await?;
                decode(bytes, key.as_deref())
            } => result,
        }
    }
}

fn network_error(error: reqwest::Error) -> TransportError {
    if error.is_timeout() {
        TransportError::Timeout
    } else {
        TransportError::Network
    }
}

fn check_redirect(response: &Response) -> Result<(), TransportError> {
    if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
        return Err(TransportError::Redirect);
    }
    Ok(())
}

async fn read_chunks(
    mut response: Response,
    mut remaining: usize,
    size_error: &'static str,
    mut consume: impl FnMut(&[u8]) -> Result<(), TransportError>,
) -> Result<(), TransportError> {
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        remaining = remaining
            .checked_sub(chunk.len())
            .ok_or(TransportError::Protocol(size_error))?;
        consume(&chunk)?;
    }
    Ok(())
}

async fn read_response(
    mut response: Response,
    key: Option<&str>,
) -> Result<Vec<u8>, TransportError> {
    check_redirect(&response)?;
    let status = response.status().as_u16();
    let success = response.status().is_success();
    let retry_after = response
        .headers()
        .get(header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .filter(|value| {
            value.len() <= 128 && key.is_none_or(|key| !contains_credential(value, key))
        })
        .filter(|value| {
            !value.is_empty()
                && (value.bytes().all(|byte| byte.is_ascii_digit())
                    || chrono::DateTime::parse_from_rfc2822(value).is_ok())
        })
        .map(str::to_owned);
    let mut body = Vec::new();
    let mut read = 0;
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Err(error) if success => return Err(network_error(error)),
            Ok(None) | Err(_) => break,
        };
        if chunk.len() > MAX_RESPONSE_BYTES - read {
            if success {
                return Err(TransportError::Protocol("response body exceeds 8 MiB"));
            }
            break;
        }
        read += chunk.len();
        if success {
            body.extend_from_slice(&chunk);
        }
    }
    if success {
        Ok(body)
    } else {
        Err(TransportError::Http {
            status,
            retry_after,
        })
    }
}

/// Redact recognizable secrets in persisted and operator-facing evidence.
pub(crate) fn redact_secrets(text: &str) -> String {
    static PRIVATE_KEY: LazyLock<Regex> = LazyLock::new(|| {
        // Match both literal newlines and JSON-escaped text, and fail closed
        // through the end of the input if a private key has been cut short.
        Regex::new(r"(?s)-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----.*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|\z)")
            .expect("valid private key pattern")
    });
    static BEARER: LazyLock<Regex> = LazyLock::new(|| {
        // ECMAScript whitespace includes BOM but not NEXT LINE.
        let space = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
        Regex::new(&format!(r"(?i-u:Bearer)[{space}]+[^{space}]+")).expect("valid bearer pattern")
    });
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?-u:\b)(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}",
            r"|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}",
            r"|(?:sk|rk)_live_[A-Za-z0-9]{24,256}|sk-[A-Za-z0-9_-]{16,}",
            r"|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?-u:\b)",
        ))
        .expect("valid token pattern")
    });
    let text = PRIVATE_KEY.replace_all(text, "[REDACTED]");
    let text = BEARER.replace_all(&text, "Bearer [REDACTED]");
    TOKEN.replace_all(&text, "[REDACTED]").into_owned()
}

pub(crate) fn contains_credential(value: &str, key: &str) -> bool {
    credential_forms(key)
        .iter()
        .any(|form| value.contains(form))
}

pub(crate) fn redact_credential(value: &str, key: Option<&str>) -> String {
    let Some(key) = key.filter(|key| !key.is_empty()) else {
        return value.to_owned();
    };
    let mut forms = credential_forms(key);
    forms.sort_by_key(|form| std::cmp::Reverse(form.len()));
    forms.iter().fold(value.to_owned(), |text, form| {
        text.replace(form, "[REDACTED]")
    })
}

pub(crate) fn credential_forms(key: &str) -> [String; 3] {
    let escaped = serde_json::to_string(key).expect("serializing a string cannot fail");
    let encoded = key
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect::<String>();
    [
        key.to_owned(),
        encoded,
        escaped[1..escaped.len() - 1].to_owned(),
    ]
}
