//! Shared, bounded HTTP boundary for the API adapters.

use std::time::Duration;

use reqwest::{Client, Response, header};
use revu_core::control::js_whitespace;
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

pub fn endpoint_url(raw: &str) -> Result<Url, TransportError> {
    let url = Url::parse(raw).map_err(|_| TransportError::Endpoint)?;
    let authority = raw
        .split_once("://")
        .map(|(_, tail)| tail.split('/').next().unwrap_or_default());
    if authority.is_none_or(|value| value.is_empty() || value.contains('@'))
        || !url.username().is_empty()
        || url.password().is_some()
        || raw.contains(['?', '#', '\\'])
        || raw
            .chars()
            .any(|c| js_whitespace(c) || c.is_ascii_control())
    {
        return Err(TransportError::Endpoint);
    }
    if url.scheme() == "https" {
        return Ok(url);
    }
    let host = url.host_str().ok_or(TransportError::Endpoint)?;
    let remainder = authority.and_then(|a| a.strip_prefix(host));
    let loopback = matches!(host, "localhost" | "[::1]")
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback());
    if raw.starts_with("http://")
        && loopback
        && remainder.is_some_and(|suffix| {
            suffix.is_empty()
                || suffix.strip_prefix(':').is_some_and(|port| {
                    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())
                })
        })
    {
        Ok(url)
    } else {
        Err(TransportError::Endpoint)
    }
}

pub fn validate_endpoint(
    raw: &str,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Url, TransportError> {
    let url = endpoint_url(raw)?;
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

pub struct HttpClient(Client);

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
            .map(Self)
            .map_err(|_| TransportError::Network)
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
        let mut request = self.0.post(url).json(args.body).timeout(args.timeout);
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

async fn read_response(
    mut response: Response,
    key: Option<&str>,
) -> Result<Vec<u8>, TransportError> {
    let status = response.status().as_u16();
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        return Err(TransportError::Redirect);
    }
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

fn credential_forms(key: &str) -> [String; 3] {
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
