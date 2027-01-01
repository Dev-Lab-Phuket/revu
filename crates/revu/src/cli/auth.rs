//! Offline auth selection and owner-local CLI operations.
use std::{
    env,
    io::{self, IsTerminal},
    path::{Path, PathBuf},
};

use clap::ArgMatches;
use revu_core::config::Config;
use revu_engine::{
    runner::{
        codex_auth::{self, AuthError},
        codex_auth_lock::LockError,
        codex_credentials::{
            CodexCredentialStore, CodexExecutionContext, CredentialError, DEFAULT_AUTH_FILE,
        },
        codex_oauth::OAuthError,
    },
    state::subscription::unix_ms,
};

use super::{Outcome, value};

const PROVIDER: &str = "openai-codex";
const SELECT_UNKNOWN: &str =
    "Unknown openai-codex endpoint; select a trusted configured --endpoint";
const SELECT_AMBIGUOUS: &str =
    "Multiple Codex auth stores configured; select --endpoint for login/logout";
const RETRY_LOGIN: &str = "Retry revu auth login openai-codex in an interactive owner terminal";

pub(super) fn evaluate(path: &[&str], args: &ArgMatches, tty: bool) -> Option<Outcome> {
    let ["auth", command @ ("status" | "login" | "logout")] = path else {
        return None;
    };
    let provider = value(args, "provider");
    if provider.is_some_and(|provider| provider != PROVIDER) {
        return Some(finish(
            false,
            "Unknown auth provider; supported provider: openai-codex",
        ));
    }
    if *command != "status" && provider.is_none() {
        return Some(finish(
            false,
            "Auth login/logout requires provider openai-codex",
        ));
    }
    if *command == "login"
        && (!tty || !io::stdin().is_terminal() || env::var_os("CI").is_some_and(|v| !v.is_empty()))
    {
        return Some(finish(
            false,
            "Codex login requires an interactive owner terminal outside CI",
        ));
    }
    let endpoint = value(args, "endpoint");
    let configured = super::doctor::configured(args)
        .map_err(|_| CredentialError::Storage)
        .and_then(|loaded| loaded.codex_home().map(|home| (loaded, home)));
    let outcome = match configured {
        Ok((loaded, home)) => execute(
            command,
            endpoint,
            configured_stores(&loaded.config, &home, &loaded.cwd, endpoint),
        ),
        Err(_) if *command == "login" => {
            finish(false, format!("Codex login failed; {RETRY_LOGIN}"))
        }
        Err(_) => finish(false, CredentialError::Storage),
    };
    Some(outcome)
}

fn finish(ok: bool, text: impl std::fmt::Display) -> Outcome {
    Outcome::stdout(format!("{text}\n"), u8::from(!ok))
}

struct Store {
    names: Vec<String>,
    store: Result<CodexCredentialStore, CredentialError>,
    identity: Option<(u64, u64)>,
}

fn configured_stores(
    config: &Config,
    home: &Path,
    cwd: &Path,
    endpoint: Option<&str>,
) -> Vec<Store> {
    let mut roots: Vec<PathBuf> = config["repos"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|repo| repo["path"].as_str().map(PathBuf::from))
        .collect();
    if let Some(root) = cwd.ancestors().find(|path| path.join(".git").exists()) {
        roots.push(root.into());
    }
    let mut stores: Vec<Store> = Vec::new();
    for (name, entry) in config["engine"]["direct"]["endpoints"]
        .as_object()
        .into_iter()
        .flatten()
    {
        if entry["transport"].as_str() != Some(PROVIDER) || endpoint.is_some_and(|e| name != e) {
            continue;
        }
        let raw = entry["auth_file"]
            .as_str()
            .unwrap_or("~/.config/revu/auth/openai-codex.json");
        let (store, identity) = access(Path::new(raw), home, &roots);
        if let Ok(candidate) = &store
            && let Some(existing) = stores.iter_mut().find(|other| {
                other
                    .store
                    .as_ref()
                    .is_ok_and(|store| store.path() == candidate.path())
                    || identity.is_some_and(|id| other.identity == Some(id))
            })
        {
            existing.names.push(name.clone());
            continue;
        }
        stores.push(Store {
            names: vec![name.clone()],
            store,
            identity,
        });
    }
    if stores.is_empty() && endpoint.is_none() {
        let (store, identity) = access(&home.join(DEFAULT_AUTH_FILE), home, &roots);
        stores.push(Store {
            names: vec![],
            store,
            identity,
        });
    }
    stores
}

fn access(
    path: &Path,
    home: &Path,
    roots: &[PathBuf],
) -> (
    Result<CodexCredentialStore, CredentialError>,
    Option<(u64, u64)>,
) {
    match CodexCredentialStore::new(path, home, roots, CodexExecutionContext::OwnerLocal)
        .and_then(|store| store.identity().map(|id| (store, id)))
    {
        Ok((store, id)) => (Ok(store), id),
        Err(err) => (Err(err), None),
    }
}

fn execute(command: &str, endpoint: Option<&str>, stores: Vec<Store>) -> Outcome {
    if stores.is_empty() {
        return finish(false, SELECT_UNKNOWN);
    }
    if command == "status" {
        let mut ok = true;
        let now = unix_ms();
        let output = stores
            .into_iter()
            .map(|entry| {
                let listed = endpoint.is_none() && !entry.names.is_empty();
                let text = match entry.store.and_then(|store| codex_auth::status(&store)) {
                    Ok(status) => status.text(now),
                    Err(error) => {
                        ok = false;
                        if !listed
                            && matches!(error, CredentialError::Path | CredentialError::Reserved)
                        {
                            error.to_string()
                        } else {
                            CredentialError::Storage.to_string()
                        }
                    }
                };
                if listed {
                    format!("[{}] {text}", entry.names.join(", "))
                } else {
                    text
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        return finish(ok, output);
    }
    if stores.len() != 1 {
        return finish(false, SELECT_AMBIGUOUS);
    }
    let store = match stores.into_iter().next().expect("one selected store").store {
        Ok(store) => store,
        Err(error @ (CredentialError::Path | CredentialError::Reserved)) => {
            return finish(false, error);
        }
        Err(_) if command == "login" => {
            return finish(false, format!("Codex login failed; {RETRY_LOGIN}"));
        }
        Err(_) => return finish(false, CredentialError::Storage),
    };
    if command == "login" {
        return match codex_auth::owner_login(&store) {
            Ok(()) => finish(
                true,
                "openai-codex: login saved (owner-local subscription transport; entitlement/backend acceptance unverified)",
            ),
            Err(error) => finish(false, login_diagnostic(&error)),
        };
    }
    match codex_auth::owner_logout(&store) {
        Ok(()) => finish(
            true,
            "openai-codex: local credentials removed; upstream session not revoked",
        ),
        Err(AuthError::Storage(error @ CredentialError::Logout)) => finish(false, error),
        Err(_) => finish(
            false,
            "Codex authentication failed or cancelled; verify private storage permissions and retry revu auth logout openai-codex",
        ),
    }
}

fn login_diagnostic(error: &AuthError) -> String {
    match error {
        AuthError::Lock(LockError::Cancelled | LockError::Busy)
        | AuthError::OAuth(OAuthError::Cancelled) => {
            format!("Codex login interrupted (cancellation, deadline or lock wait); {RETRY_LOGIN}")
        }
        AuthError::Lock(_) => format!(
            "Codex login failed at store-lock operation; {}",
            CredentialError::Storage
        ),
        AuthError::Storage(_) => format!(
            "Codex login failed at storage-save; {}",
            CredentialError::Storage
        ),
        AuthError::OAuth(OAuthError::Timeout) => format!("Codex login timed out; {RETRY_LOGIN}"),
        AuthError::OAuth(error) => {
            let phase = match error {
                OAuthError::CallbackHost => "callback-host preflight",
                OAuthError::Browser => "browser-handoff",
                OAuthError::Input => "owner-input",
                _ => "oauth-completion",
            };
            format!("Codex login failed at {phase}; {RETRY_LOGIN}")
        }
    }
}
