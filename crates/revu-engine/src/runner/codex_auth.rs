//! Owner-local authentication operations and the safe status projection.
mod terminal;

use std::{
    future::{Future, pending},
    time::Duration,
};

use chrono::{DateTime, Datelike, SecondsFormat, Utc};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;

use super::{
    codex_auth_lock::{CodexAuthMutation, LockError},
    codex_credentials::{CodexCredentialStore, CredentialError},
    codex_oauth::{Authorization, CALLBACK_ADDRESS, MAX_OWNER_INPUT, OAuthError, ROTATION_WARNING},
    deadline::RequestDeadline,
    http::HttpClient,
};
use crate::state::subscription::unix_ms;

const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const MUTATION_TIMEOUT: Duration = Duration::from_secs(60);
const CALLBACK_IO_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CodexStatus {
    SignedOut,
    LoggedIn { expires_ms: f64 },
}
impl CodexStatus {
    pub fn text(self, now_ms: i64) -> String {
        let Self::LoggedIn { expires_ms } = self else {
            return "openai-codex: not logged in (optional; API reviews are unaffected)".into();
        };
        let date = if expires_ms <= 8_640_000_000_000_000.0 {
            DateTime::<Utc>::from_timestamp_millis(expires_ms as i64)
        } else {
            None
        };
        let date = date.map_or_else(
            || "outside supported date range".into(),
            |date| {
                // JavaScript ISO dates use signed six-digit years outside 0000–9999.
                if date.year() > 9999 {
                    format!("+{:06}{}", date.year(), date.format("-%m-%dT%H:%M:%S%.3fZ"))
                } else {
                    date.to_rfc3339_opts(SecondsFormat::Millis, true)
                }
            },
        );
        let validity = if expires_ms <= now_ms as f64 {
            "expired"
        } else {
            "valid"
        };
        format!(
            "openai-codex: logged in; expiry {date} ({validity}); permissions owned 0700 directory / 0600 file"
        )
    }
}

pub fn status(store: &CodexCredentialStore) -> Result<CodexStatus, CredentialError> {
    Ok(match store.snapshot()? {
        None => CodexStatus::SignedOut,
        Some(snapshot) => CodexStatus::LoggedIn {
            expires_ms: snapshot.credentials.expires,
        },
    })
}

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error(transparent)]
    Lock(#[from] LockError),
    #[error(transparent)]
    OAuth(#[from] OAuthError),
    #[error(transparent)]
    Storage(#[from] CredentialError),
}

/// The UI is host-owned. Dropping an in-progress future must stop and clean up its operation.
pub trait LoginUi {
    fn warning(&self, text: &str);
    fn authorize(&self, url: &str) -> impl Future<Output = Result<(), OAuthError>>;
    fn read_hidden(&self) -> impl Future<Output = Result<String, OAuthError>>;

    #[cfg(feature = "test-support")]
    fn callback_listener(&self) -> impl Future<Output = Option<TcpListener>> {
        async { TcpListener::bind(CALLBACK_ADDRESS).await.ok() }
    }
}

pub async fn login(
    store: &CodexCredentialStore,
    http: &HttpClient,
    ui: &impl LoginUi,
    deadline: Instant,
    cancel: &CancellationToken,
    now: impl FnOnce() -> i64,
    callback_host: Option<&str>,
) -> Result<(), AuthError> {
    let deadline = deadline.min(Instant::now() + LOGIN_TIMEOUT);
    let lock = CodexAuthMutation::acquire(
        store,
        deadline.min(Instant::now() + MUTATION_TIMEOUT),
        cancel,
    )
    .await?;
    let outcome = async {
        check(deadline, cancel)?;
        ui.warning(ROTATION_WARNING);
        if callback_host.is_some_and(|host| host != "127.0.0.1") {
            return Err(OAuthError::CallbackHost.into());
        }
        let authorization = Authorization::new()?;
        let code = tokio::select! {
            biased;
            () = cancel.cancelled() => Err(OAuthError::Cancelled),
            () = tokio::time::sleep_until(deadline) => Err(OAuthError::Timeout),
            result = owner_code(ui, &authorization) => result,
        }?;
        // Callback and terminal futures have both been closed before exchanging any code.
        let request = RequestDeadline::new(Instant::now(), deadline, MUTATION_TIMEOUT);
        let credentials = authorization
            .exchange(http, &code, request, cancel, now)
            .await?;
        check(deadline, cancel)?;
        lock.write(&credentials)?;
        check(deadline, cancel)?;
        Ok(())
    }
    .await;
    lock.finish(outcome).await
}

pub async fn logout(
    store: &CodexCredentialStore,
    deadline: Instant,
    cancel: &CancellationToken,
) -> Result<(), AuthError> {
    let deadline = deadline.min(Instant::now() + MUTATION_TIMEOUT);
    let lock = CodexAuthMutation::acquire(store, deadline, cancel).await?;
    let outcome = (|| {
        check(deadline, cancel)?;
        lock.logout()?;
        check(deadline, cancel)?;
        Ok(())
    })();
    lock.finish(outcome).await
}

fn check(deadline: Instant, cancel: &CancellationToken) -> Result<(), OAuthError> {
    if cancel.is_cancelled() {
        Err(OAuthError::Cancelled)
    } else if Instant::now() >= deadline {
        Err(OAuthError::Timeout)
    } else {
        Ok(())
    }
}

async fn owner_code(ui: &impl LoginUi, auth: &Authorization) -> Result<String, OAuthError> {
    // The unchanged reference still hands off to the browser with an occupied port;
    // the single manual prompt can then win. Browser launch failure is a refusal.
    #[cfg(not(feature = "test-support"))]
    let listener = TcpListener::bind(CALLBACK_ADDRESS).await.ok();
    #[cfg(feature = "test-support")]
    let listener = ui.callback_listener().await;
    let handoff = ui.authorize(auth.url.as_str());
    let code = async {
        tokio::select! {
            biased;
            result = callback(listener, auth) => result,
            result = ui.read_hidden() => auth.manual(&result?),
        }
    };
    let ((), code) = tokio::try_join!(handoff, code)?;
    Ok(code)
}

async fn callback(
    listener: Option<TcpListener>,
    auth: &Authorization,
) -> Result<String, OAuthError> {
    let Some(listener) = listener else {
        return pending().await;
    };
    loop {
        let (mut stream, _) = listener.accept().await.map_err(|_| OAuthError::Startup)?;
        if let Ok(Some(code)) = timeout(CALLBACK_IO_TIMEOUT, read_callback(&mut stream, auth)).await
        {
            return Ok(code);
        }
    }
}

async fn read_callback(stream: &mut TcpStream, auth: &Authorization) -> Option<String> {
    let mut request = Vec::new();
    let mut chunk = [0; 1024];
    let (status, code) = loop {
        let count = stream.read(&mut chunk).await.ok()?;
        if count == 0 {
            return None;
        }
        request.extend_from_slice(&chunk[..count]);
        if request.len() > MAX_OWNER_INPUT {
            break (400, None);
        }
        if request.windows(4).any(|w| w == b"\r\n\r\n") {
            let line = request.split(|b| *b == b'\n').next()?;
            let line = std::str::from_utf8(line.strip_suffix(b"\r")?).ok()?;
            let mut fields = line.split(' ');
            let target = match (fields.next(), fields.next(), fields.next(), fields.next()) {
                (Some("GET"), Some(target), Some("HTTP/1.0" | "HTTP/1.1"), None) => target,
                _ => break (400, None),
            };
            break match auth.callback(target) {
                Ok(code) => (200, Some(code)),
                Err(status) => (status, None),
            };
        }
    };
    let (status, body) = match status {
        200 => (
            "200 OK",
            "OpenAI authentication completed. You can close this window.",
        ),
        404 => ("404 Not Found", "Callback route not found."),
        _ => ("400 Bad Request", "Invalid authentication callback."),
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
    code
}

pub fn owner_login(store: &CodexCredentialStore) -> Result<(), AuthError> {
    let http = HttpClient::new().map_err(|_| OAuthError::Startup)?;
    let host = std::env::var_os("PI_OAUTH_CALLBACK_HOST");
    terminal::run(true, |deadline, cancel| async move {
        login(
            store,
            &http,
            &terminal::OwnerTerminal,
            deadline,
            &cancel,
            unix_ms,
            host.as_deref().map(|s| s.to_str().unwrap_or("")),
        )
        .await
    })
}

pub fn owner_logout(store: &CodexCredentialStore) -> Result<(), AuthError> {
    terminal::run(false, |deadline, cancel| async move {
        logout(store, deadline, &cancel).await
    })
}
