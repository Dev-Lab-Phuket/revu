//! Native OAuth protocol. The shared HTTP client owns all token egress.
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;
use url::Url;

use super::{
    codex_credentials::CodexCredentials,
    deadline::RequestDeadline,
    http::{HttpClient, TransportError},
};

pub const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub const REDIRECT_URI: &str = "http://localhost:1455/auth/callback";
pub const CALLBACK_ADDRESS: (std::net::Ipv4Addr, u16) = (std::net::Ipv4Addr::LOCALHOST, 1455);
pub const ROTATION_WARNING: &str =
    "log in with a separate session; using the same login in Codex CLI may sign one of them out";
const CALLBACK_PATH: &str = "/auth/callback";
pub const MAX_OWNER_INPUT: usize = 8192;

#[derive(Debug, thiserror::Error)]
pub enum OAuthError {
    #[error("Codex OAuth token request refused or failed")]
    Exchange,
    #[error("Invalid Codex OAuth token reply")]
    Reply,
    #[error("Codex OAuth initialization failed")]
    Startup,
    #[error("Codex OAuth callback host refused")]
    CallbackHost,
    #[error("Codex OAuth browser handoff failed")]
    Browser,
    #[error("Codex OAuth owner input failed")]
    Input,
    #[error("Codex authentication cancelled")]
    Cancelled,
    #[error("Codex login timed out")]
    Timeout,
}

pub(crate) struct Authorization {
    verifier: String,
    state: String,
    pub(crate) url: Url,
}
impl Authorization {
    pub(crate) fn new() -> Result<Self, OAuthError> {
        let mut randomness = [0; 48];
        getrandom::fill(&mut randomness).map_err(|_| OAuthError::Startup)?;
        let verifier = URL_SAFE_NO_PAD.encode(&randomness[..32]);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let state: String = randomness[32..]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let mut url =
            Url::parse("https://auth.openai.com/oauth/authorize").expect("constant OAuth URL");
        url.query_pairs_mut().extend_pairs([
            ("response_type", "code"),
            ("client_id", CLIENT_ID),
            ("redirect_uri", REDIRECT_URI),
            ("scope", "openid profile email offline_access"),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("state", &state),
            ("id_token_add_organizations", "true"),
            ("codex_cli_simplified_flow", "true"),
            ("originator", "revu"),
        ]);
        Ok(Self {
            verifier,
            state,
            url,
        })
    }

    pub(crate) fn callback(&self, target: &str) -> Result<String, u16> {
        if !target.starts_with('/') || target.starts_with("//") || target.contains(['#', '\\']) {
            return Err(400);
        }
        // Match the raw route, without accepting normalized path traversal aliases.
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        if path != CALLBACK_PATH {
            return Err(404);
        }
        self.query(url::form_urlencoded::parse(query.as_bytes()), true)
            .map_err(|_| 400)
    }

    pub(crate) fn manual(&self, input: &str) -> Result<String, OAuthError> {
        if input.len() > MAX_OWNER_INPUT {
            return Err(OAuthError::Input);
        }
        let input = input.trim();
        if let Ok(url) = Url::parse(input) {
            if url.scheme() != "http"
                || !matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
                || url.port() != Some(1455)
                || url.path() != CALLBACK_PATH
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
            {
                return Err(OAuthError::Input);
            }
            return self.query(url.query_pairs(), false);
        }
        if let Some((code, state)) = input.split_once('#') {
            return self.check_code(Some(code.into()), Some(state), false);
        }
        if input.contains('=') {
            return self.query(url::form_urlencoded::parse(input.as_bytes()), false);
        }
        self.check_code(Some(input.into()), None, false)
    }

    fn query<'a>(
        &self,
        pairs: impl Iterator<Item = (std::borrow::Cow<'a, str>, std::borrow::Cow<'a, str>)>,
        required: bool,
    ) -> Result<String, OAuthError> {
        let (mut code, mut state) = (None, None);
        for (key, value) in pairs {
            match key.as_ref() {
                "error" => return Err(OAuthError::Input),
                "code" if code.is_none() => code = Some(value.into_owned()),
                "state" if state.is_none() => state = Some(value.into_owned()),
                "code" | "state" => return Err(OAuthError::Input),
                _ => (),
            }
        }
        self.check_code(code, state.as_deref(), required)
    }

    fn check_code(
        &self,
        code: Option<String>,
        state: Option<&str>,
        required: bool,
    ) -> Result<String, OAuthError> {
        if state.is_some_and(|state| state != self.state) || (required && state.is_none()) {
            return Err(OAuthError::Input);
        }
        code.filter(|code| {
            !code.is_empty()
                && code.len() <= MAX_OWNER_INPUT
                && !code.chars().any(|c| c.is_control() || c.is_whitespace())
        })
        .ok_or(OAuthError::Input)
    }

    pub(crate) async fn exchange(
        &self,
        http: &HttpClient,
        code: &str,
        deadline: RequestDeadline,
        cancel: &CancellationToken,
        now: impl FnOnce() -> i64,
    ) -> Result<CodexCredentials, OAuthError> {
        exchange(
            http,
            &[
                ("grant_type", "authorization_code"),
                ("client_id", CLIENT_ID),
                ("code", code),
                ("code_verifier", &self.verifier),
                ("redirect_uri", REDIRECT_URI),
            ],
            deadline,
            cancel,
            now,
        )
        .await
    }
}

pub(crate) async fn refresh(
    http: &HttpClient,
    current: &CodexCredentials,
    deadline: RequestDeadline,
    cancel: &CancellationToken,
    now: impl FnOnce() -> i64,
) -> Result<CodexCredentials, OAuthError> {
    exchange(
        http,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &current.refresh),
            ("client_id", CLIENT_ID),
        ],
        deadline,
        cancel,
        now,
    )
    .await
}

async fn exchange(
    http: &HttpClient,
    form: &[(&str, &str)],
    deadline: RequestDeadline,
    cancel: &CancellationToken,
    now: impl FnOnce() -> i64,
) -> Result<CodexCredentials, OAuthError> {
    let body = http
        .codex_token(form, deadline, cancel)
        .await
        .map_err(|err| match err {
            TransportError::Aborted => OAuthError::Cancelled,
            TransportError::Timeout => OAuthError::Timeout,
            _ => OAuthError::Exchange,
        })?;
    parse_reply(&body, now())
}

#[derive(Deserialize)]
struct Reply {
    access_token: String,
    refresh_token: String,
    expires_in: f64,
}
fn parse_reply(body: &[u8], now: i64) -> Result<CodexCredentials, OAuthError> {
    let reply: Reply = serde_json::from_slice(body).map_err(|_| OAuthError::Reply)?;
    let expires = now as f64 + reply.expires_in * 1000.0;
    if !reply.expires_in.is_finite() || reply.expires_in <= 0.0 || expires <= now as f64 {
        return Err(OAuthError::Reply);
    }
    let account_id = account_claim(&reply.access_token).ok_or(OAuthError::Reply)?;
    let credentials = CodexCredentials {
        access: reply.access_token,
        refresh: reply.refresh_token,
        expires,
        account_id: Some(account_id),
    };
    credentials
        .validated_bytes()
        .map_err(|_| OAuthError::Reply)?;
    Ok(credentials)
}

fn account_claim(access: &str) -> Option<String> {
    let mut parts = access.split('.');
    let (_, payload, _) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || payload.len() > 16_384 {
        return None;
    }
    // The pinned TypeScript OAuth decoder uses atob, not the inference header decoder.
    let decoded = STANDARD_NO_PAD
        .decode(payload)
        .or_else(|_| STANDARD.decode(payload))
        .ok()?;
    let text: String = decoded.into_iter().map(char::from).collect();
    let claims: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some(
        claims
            .get("https://api.openai.com/auth")?
            .get("chatgpt_account_id")?
            .as_str()?
            .to_owned(),
    )
}
