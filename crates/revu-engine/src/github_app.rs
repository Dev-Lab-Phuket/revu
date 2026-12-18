use crate::{
    state::db::StateDb,
    vcs::{GhError, Operation, TokenSource, adapter::repo_name},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::DateTime;
use jsonwebtoken::{Algorithm, EncodingKey, crypto::sign};
use reqwest::{Client, Method, Url, redirect::Policy};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{OnceCell, watch};

const API: &str = "https://api.github.com";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const REFRESH_MS: i64 = 300_000;

#[derive(Clone)]
pub struct AppAuth(Arc<Inner>);

/// Only the built-in AppAuth can certify a token acquisition error as safe to report.
/// Its errors contain static diagnostics and validated GitHub endpoint paths, never
/// raw provider responses, key paths, or bearer credentials.
#[derive(Clone, Debug, thiserror::Error)]
#[error(transparent)]
pub struct AppTokenError(Box<GhError>);

impl AppTokenError {
    pub(crate) fn into_inner(self) -> GhError {
        *self.0
    }
}

struct Inner {
    app_id: u64,
    private_key: PathBuf,
    overrides: BTreeMap<String, u64>,
    state: Option<Arc<Mutex<StateDb>>>,
    client: Client,
    origin: Url,
    clock_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    identity: OnceCell<AppIdentity>,
    tokens: Mutex<TokenCache>,
}

#[derive(Clone)]
struct Token {
    value: String,
    expires_ms: i64,
}
type Mint = Result<Token, GhError>;

#[derive(Default)]
struct TokenCache {
    valid: BTreeMap<u64, Token>,
    pending: BTreeMap<u64, watch::Receiver<Option<Mint>>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AppIdentity {
    pub slug: String,
    pub id: Option<u64>,
    pub name: Option<String>,
    pub owner_login: Option<String>,
    pub html_url: Option<String>,
    pub external_url: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct AppPermissions {
    pub contents: Option<String>,
    pub pull_requests: Option<String>,
    pub issues: Option<String>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct AppRepo {
    pub full_name: Option<String>,
    pub private: Option<bool>,
}

impl AppAuth {
    pub fn from_config(
        config: &revu_core::config::Config,
        home: Option<&Path>,
        cwd: &Path,
        state: Option<Arc<Mutex<StateDb>>>,
    ) -> Result<Self, GhError> {
        let settings = &config["github"];
        let id = settings["app_id"]
            .as_u64()
            .ok_or(GhError::Invalid("GitHub App ID"))?;
        let path = revu_core::path::expand_path(
            settings["private_key_path"]
                .as_str()
                .unwrap_or("~/.config/revu/app.pem"),
            home,
            cwd,
        );
        let overrides = settings["installations"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(repo, id)| Ok((repo.clone(), installation_id(id)?)))
            .collect::<Result<_, GhError>>()?;
        Self::new(id, path, overrides, state)
    }

    pub fn new(
        app_id: u64,
        private_key: PathBuf,
        overrides: BTreeMap<String, u64>,
        state: Option<Arc<Mutex<StateDb>>>,
    ) -> Result<Self, GhError> {
        Self::with_options(
            app_id,
            private_key,
            overrides,
            state,
            API,
            REQUEST_TIMEOUT,
            Arc::new(|| {
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as i64
            }),
        )
    }

    /// Host-owned constructor; the alternate endpoint is intended for loopback fixtures.
    pub fn with_options(
        app_id: u64,
        private_key: PathBuf,
        overrides: BTreeMap<String, u64>,
        state: Option<Arc<Mutex<StateDb>>>,
        origin: &str,
        timeout: Duration,
        clock_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Result<Self, GhError> {
        if app_id == 0 || app_id > 9_007_199_254_740_991 {
            return Err(GhError::Invalid("GitHub App ID"));
        }
        let overrides = overrides
            .into_iter()
            .map(|(name, id)| {
                if id == 0 || id > 9_007_199_254_740_991 {
                    return Err(GhError::Invalid("GitHub App installation ID"));
                }
                Ok((repo_name(&name)?, id))
            })
            .collect::<Result<_, _>>()?;
        let origin = Url::parse(origin).map_err(|_| GhError::Invalid("GitHub App API origin"))?;
        if origin.path() != "/"
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !origin.username().is_empty()
            || origin.password().is_some()
            || !(origin.as_str() == "https://api.github.com/"
                || origin.scheme() == "http"
                    && matches!(origin.host_str(), Some("127.0.0.1" | "[::1]")))
        {
            return Err(GhError::Invalid("GitHub App API origin"));
        }
        let client = Client::builder()
            // GitHub requires a User-Agent; Bun fetch supplied one implicitly.
            .user_agent("revu")
            .no_proxy()
            .redirect(Policy::none())
            .timeout(timeout)
            .build()
            .map_err(|_| GhError::Failed("could not build GitHub App HTTP client"))?;
        Ok(Self(Arc::new(Inner {
            app_id,
            private_key,
            overrides,
            state,
            client,
            origin,
            clock_ms,
            identity: OnceCell::new(),
            tokens: Mutex::default(),
        })))
    }

    pub async fn identity(&self) -> Result<AppIdentity, GhError> {
        self.0
            .identity
            .get_or_try_init(|| async {
                let value = self.app_request(Method::GET, "/app").await?;
                let slug = text(&value, "slug")
                    .filter(|slug| {
                        !slug.trim().is_empty() && !revu_core::control::has_ascii_control(slug)
                    })
                    .ok_or(GhError::Failed("GitHub App identity missing slug"))?;
                Ok(AppIdentity {
                    slug,
                    id: value["id"].as_u64(),
                    name: text(&value, "name"),
                    owner_login: text(&value["owner"], "login"),
                    html_url: text(&value, "html_url"),
                    external_url: text(&value, "external_url"),
                    description: text(&value, "description"),
                })
            })
            .await
            .cloned()
    }

    pub async fn resolve_installation(&self, repo: &str) -> Result<u64, GhError> {
        let name = repo_name(repo)?;
        if let Some(id) = self.0.overrides.get(&name) {
            return Ok(*id);
        }
        if let Some(state) = &self.0.state {
            // Both SQLite and the shared mutex can block when another writer holds the database.
            let state = state.clone();
            let name = name.clone();
            let cached = tokio::task::spawn_blocking(move || {
                state
                    .lock()
                    .map_err(|_| cache_error())?
                    .get_repo_installation(&name)
                    .map_err(|_| cache_error())
            })
            .await
            .map_err(|_| cache_error())??;
            if let Some(id) = cached.filter(|id| *id > 0 && *id <= 9_007_199_254_740_991) {
                return Ok(id);
            }
        }
        let value = self
            .app_request(Method::GET, &format!("/repos/{name}/installation"))
            .await?;
        let id = installation_id(&value["id"])?;
        if let Some(state) = &self.0.state {
            let state = state.clone();
            tokio::task::spawn_blocking(move || {
                state
                    .lock()
                    .map_err(|_| cache_error())?
                    .set_repo_installation(&name, id)
                    .map_err(|_| cache_error())
            })
            .await
            .map_err(|_| cache_error())??;
        }
        Ok(id)
    }

    pub async fn installation_permissions(&self, repo: &str) -> Result<AppPermissions, GhError> {
        let id = self.resolve_installation(repo).await?;
        let value = self
            .app_request(Method::GET, &format!("/app/installations/{id}"))
            .await?;
        let permissions = &value["permissions"];
        if !permissions.is_object()
            || ["contents", "pull_requests", "issues"]
                .iter()
                .any(|key| permissions.get(key).is_some_and(|entry| !entry.is_string()))
        {
            return Err(GhError::Malformed("GitHub App installation permissions"));
        }
        Ok(AppPermissions {
            contents: text(permissions, "contents"),
            pull_requests: text(permissions, "pull_requests"),
            issues: text(permissions, "issues"),
        })
    }

    pub async fn repo_read_probe(&self, owner: &str, repo: &str) -> Result<AppRepo, GhError> {
        let target = format!("{owner}/{repo}");
        let token = self.token_for_repo(&target).await?;
        let value = self
            .request(Method::GET, &format!("/repos/{target}"), &token)
            .await?;
        let full_name = text(&value, "full_name").filter(|name| name.eq_ignore_ascii_case(&target));
        let private = value["private"].as_bool();
        if full_name.is_none() || private.is_none() {
            return Err(GhError::Malformed("GitHub App repository probe"));
        }
        Ok(AppRepo { full_name, private })
    }

    pub async fn token_for_repo(&self, repo: &str) -> Result<String, GhError> {
        let id = self.resolve_installation(repo).await?;
        let mut receiver =
            {
                let mut cache = self.0.tokens.lock().map_err(|_| cache_error())?;
                if let Some(token) = cache.valid.get(&id).filter(|token| {
                    token.expires_ms.saturating_sub((self.0.clock_ms)()) >= REFRESH_MS
                }) {
                    return Ok(token.value.clone());
                }
                if let Some(pending) = cache
                    .pending
                    .get(&id)
                    .filter(|pending| pending.has_changed().is_ok())
                {
                    pending.clone()
                } else {
                    let (sender, receiver) = watch::channel(None);
                    cache.pending.insert(id, receiver.clone());
                    let app = self.clone();
                    tokio::spawn(async move {
                        let result = app.mint(id).await;
                        if let Ok(mut cache) = app.0.tokens.lock() {
                            if let Ok(token) = &result {
                                cache.valid.insert(id, token.clone());
                            }
                            cache.pending.remove(&id);
                            sender.send_replace(Some(result));
                        }
                    });
                    receiver
                }
            };
        let result = receiver
            .wait_for(Option::is_some)
            .await
            .map_err(|_| GhError::Failed("GitHub App token mint interrupted"))?;
        match result.as_ref().expect("mint result") {
            Ok(token) => Ok(token.value.clone()),
            Err(error) => Err(error.clone()),
        }
    }

    async fn mint(&self, id: u64) -> Result<Token, GhError> {
        let value = self
            .app_request(
                Method::POST,
                &format!("/app/installations/{id}/access_tokens"),
            )
            .await?;
        let token = text(&value, "token")
            .filter(|value| !value.is_empty() && value.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or(GhError::Failed("GitHub App token response missing token"))?;
        let expires_ms = value["expires_at"]
            .as_str()
            .and_then(|text| DateTime::parse_from_rfc3339(text).ok())
            .ok_or(GhError::Failed(
                "GitHub App token response has invalid expiry",
            ))?
            .timestamp_millis();
        if expires_ms.saturating_sub((self.0.clock_ms)()) < REFRESH_MS {
            return Err(GhError::Failed("GitHub App token expires too soon"));
        }
        Ok(Token {
            value: token,
            expires_ms,
        })
    }

    async fn app_request(&self, method: Method, path: &str) -> Result<Value, GhError> {
        let key_path = self.0.private_key.clone();
        let app_id = self.0.app_id;
        let now = (self.0.clock_ms)();
        let jwt = tokio::task::spawn_blocking(move || {
            use std::{io::Read, os::unix::fs::OpenOptionsExt};
            let file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(key_path)
                .map_err(|_| GhError::Failed("could not read GitHub App private key"))?;
            if !file.metadata().is_ok_and(|meta| meta.is_file()) {
                return Err(GhError::Invalid("GitHub App private key file"));
            }
            let mut key = Vec::new();
            file.take(64 * 1024 + 1)
                .read_to_end(&mut key)
                .map_err(|_| GhError::Failed("could not read GitHub App private key"))?;
            if key.len() > 64 * 1024 {
                return Err(GhError::Invalid("GitHub App private key file"));
            }
            sign_app_jwt(app_id, &key, now)
        })
        .await
        .map_err(|_| GhError::Failed("GitHub App signing interrupted"))??;
        self.request(method, path, &jwt).await
    }

    async fn request(&self, method: Method, path: &str, token: &str) -> Result<Value, GhError> {
        let verb = if method == Method::POST {
            "POST"
        } else {
            "GET"
        };
        let url = self
            .0
            .origin
            .join(path)
            .map_err(|_| GhError::Invalid("GitHub App request path"))?;
        let response = self
            .0
            .client
            .request(method, url)
            .bearer_auth(token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2026-03-10")
            .send()
            .await
            .map_err(http_error)?;
        let status = response.status();
        if !status.is_success() {
            return Err(GhError::AppHttp {
                method: verb,
                path: path.to_owned(),
                status: status.as_u16(),
            });
        }
        let value: Value = response.json().await.map_err(|error| {
            if error.is_timeout() {
                http_error(error)
            } else {
                GhError::Malformed("GitHub App JSON")
            }
        })?;
        if !value.is_object() {
            return Err(GhError::Malformed("GitHub App JSON"));
        }
        Ok(value)
    }
}

impl TokenSource for AppAuth {
    fn token<'a>(&'a self, repo: &'a str) -> Operation<'a, String> {
        Box::pin(async {
            self.token_for_repo(repo)
                .await
                .map_err(|error| GhError::AppToken(AppTokenError(Box::new(error))))
        })
    }
    fn login(&self) -> Operation<'_, String> {
        Box::pin(async { Ok(format!("{}[bot]", self.identity().await?.slug)) })
    }
}

pub fn sign_app_jwt(id: u64, key: &[u8], epoch_ms: i64) -> Result<String, GhError> {
    if id == 0 || id > 9_007_199_254_740_991 {
        return Err(GhError::Invalid("GitHub App ID"));
    }
    #[derive(Serialize)]
    struct Claims {
        iss: u64,
        iat: i64,
        exp: i64,
    }
    let now = epoch_ms.div_euclid(1000);
    let key =
        EncodingKey::from_rsa_pem(key).map_err(|_| GhError::Invalid("GitHub App private key"))?;
    // TypeScript writes `alg` before `typ`; JWT header field order is part of the parity vector.
    let failed = |_| GhError::Failed("failed to sign GitHub App JWT");
    let message = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#),
        URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&Claims {
                iss: id,
                iat: now - 60,
                exp: now + 540
            })
            .map_err(failed)?
        )
    );
    let signature = sign(message.as_bytes(), &key, Algorithm::RS256)
        .map_err(|_| GhError::Failed("failed to sign GitHub App JWT"))?;
    Ok(format!("{message}.{signature}"))
}

fn installation_id(id: &Value) -> Result<u64, GhError> {
    id.as_u64()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id))
        .ok_or(GhError::Invalid("GitHub App installation ID"))
}
fn text(value: &Value, key: &str) -> Option<String> {
    value[key].as_str().map(str::to_owned)
}
fn cache_error() -> GhError {
    GhError::Failed("GitHub App installation cache unavailable")
}
fn http_error(error: reqwest::Error) -> GhError {
    GhError::Failed(if error.is_timeout() {
        "GitHub App HTTP request timed out"
    } else if error.is_dns() {
        "GitHub App DNS lookup failed"
    } else if error.is_connect() {
        "GitHub App connection or TLS handshake failed"
    } else if error.is_builder() {
        "GitHub App HTTP request construction failed"
    } else {
        "GitHub App HTTP request failed"
    })
}
