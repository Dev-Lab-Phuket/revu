//! Owner-local Codex diagnostics; ordinary inspection never refreshes or sends a probe.

use std::{env, fmt::Write as _, path::Path, sync::Arc, time::Duration};

use super::{Outcome, codex_config, flag, value};
use clap::ArgMatches;

use revu_core::config::Config;
use revu_engine::runner::{
    codex_adapter::{Request, user_text},
    codex_auth::{CodexStatus, status},
    codex_credentials::{CodexExecutionContext, DEFAULT_AUTH_FILE},
    codex_lifecycle::{CodexTask, CodexTurn},
    codex_oauth::ROTATION_WARNING,
    codex_route::{CodexHost, visible_cooldown},
    contracts::{RunError, RunUsage},
    http::HttpClient,
    routing::TrustedRoutes,
    usage::UsageAccumulator,
};
use serde_json::{Value, json};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

pub const NATIVE_CHECK: &str = "native:openai-codex";
pub const NATIVE_DETAIL: &str = "native Codex OAuth and transport available; instructions=registry-exact v1; backend acceptance unverified; live §3 observations unknown";
const STORAGE: &str = "Codex auth storage unavailable or unsafe; verify ownership, a private directory (0700; chmod 700) and single-link regular file (0600; chmod 600); no symlinks or repository paths";
const MODEL_REFUSED: &str = "Subscription probe requires --deep, explicit --endpoint and REVU_LIVE_OPENAI_CODEX=1 outside CI; not dispatched";
const DEEP_REFUSED: &str = "Subscription probe not dispatched: requires non-CI owner-local context, REVU_LIVE_OPENAI_CODEX=1 and explicit --endpoint selection";

pub(super) fn evaluate(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    if path != ["doctor"] {
        return None;
    }
    let endpoints = args
        .get_many::<String>("endpoint")
        .into_iter()
        .flatten()
        .cloned()
        .collect::<Vec<_>>();
    let selection = ProbeSelection {
        deep: flag(args, "deep"),
        owner_opt_in: env::var_os("REVU_LIVE_OPENAI_CODEX").is_some_and(|v| v == "1"),
        ci: env::var_os("CI").is_some_and(|v| !v.is_empty()),
        endpoints: &endpoints,
        model: value(args, "model_probe"),
    };
    let Ok((config, home, cwd)) = codex_config(args) else {
        return Some(render([check(
            "config",
            "fail",
            "Unable to load trusted revu configuration",
        )]));
    };
    let repository = cwd.ancestors().find(|path| path.join(".git").exists());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    let Ok(runtime) = runtime else {
        return Some(render([check(
            "native:openai-codex",
            "fail",
            "Codex runtime unavailable",
        )]));
    };
    Some(runtime.block_on(async {
        let cancel = CancellationToken::new();
        let mut checks = offline(
            &config,
            &home,
            repository,
            revu_engine::state::subscription::unix_ms(),
            &cancel,
        )
        .await;
        let trusted = TrustedRoutes::from_config(&config);
        if let Some(refusal) = selection.refusal(&trusted) {
            checks.push(refusal);
        } else if selection.deep {
            use tokio::signal::unix::{SignalKind, signal};
            if let (Ok(http), Ok(mut interrupt), Ok(mut terminate)) = (
                HttpClient::new(),
                signal(SignalKind::interrupt()),
                signal(SignalKind::terminate()),
            ) {
                let host =
                    CodexHost::new(&config, home, repository, CodexExecutionContext::OwnerLocal);
                let work = probes(&config, &host, Arc::new(http), selection, &cancel);
                tokio::pin!(work);
                tokio::select! {
                    _ = interrupt.recv() => cancel.cancel(),
                    _ = terminate.recv() => cancel.cancel(),
                    result = &mut work => {
                        checks.extend(result);
                        return render(checks);
                    }
                }
                work.await;
                checks.push(check(
                    "codex-deep",
                    "fail",
                    "Subscription probe interrupted",
                ));
            } else {
                checks.push(check(
                    "codex-deep",
                    "fail",
                    "Codex probe runtime unavailable",
                ));
            }
        }
        render(checks)
    }))
}

fn render(checks: impl IntoIterator<Item = Check>) -> Outcome {
    let mut text = String::new();
    let mut failed = false;
    for Check {
        name,
        status,
        detail,
    } in checks
    {
        failed |= status == "fail";
        let _ = writeln!(text, "[{status}] {name}: {detail}");
    }
    Outcome::stdout(text, u8::from(failed))
}

pub struct Check {
    pub name: String,
    pub status: &'static str,
    pub detail: String,
}

fn check(name: impl Into<String>, status: &'static str, detail: impl Into<String>) -> Check {
    Check {
        name: name.into(),
        status,
        detail: detail.into(),
    }
}

fn state(status: CodexStatus, now_ms: i64) -> &'static str {
    if matches!(status, CodexStatus::LoggedIn { expires_ms } if expires_ms > now_ms as f64) {
        "pass"
    } else {
        "warn"
    }
}

pub async fn offline(
    config: &Config,
    home: &Path,
    repository: Option<&Path>,
    now_ms: i64,
    cancel: &CancellationToken,
) -> Vec<Check> {
    let host = CodexHost::new(
        config,
        home.into(),
        repository,
        CodexExecutionContext::OwnerLocal,
    );
    let local = host
        .store(&json!({"auth_file": home.join(DEFAULT_AUTH_FILE)}))
        .and_then(|store| status(&store));
    let mut checks = vec![
        local.map_or_else(
            |_| check("auth:openai-codex", "warn", STORAGE),
            |s| check("auth:openai-codex", state(s, now_ms), s.text(now_ms)),
        ),
        check(NATIVE_CHECK, "pass", NATIVE_DETAIL),
        check(
            "subscription-access",
            "warn",
            format!(
                "unofficial subscription access; may change or stop working; {ROTATION_WARNING}"
            ),
        ),
    ];
    for (name, endpoint) in config["engine"]["direct"]["endpoints"]
        .as_object()
        .into_iter()
        .flatten()
    {
        if endpoint["transport"] != "openai-codex" {
            continue;
        }
        let concurrency = endpoint["max_concurrency"].as_u64().unwrap_or(2);
        let inspected = async {
            let store = host.store(endpoint).ok()?;
            let state = status(&store).ok()?;
            let cooldown = if store.prepare(false).ok()? {
                let coordinator = host.coordinator(endpoint, &store).ok()?;
                visible_cooldown(&coordinator, cancel).await.ok()?
            } else { None };
            let cooldown = cooldown.and_then(|limit| {
                let date = chrono::DateTime::from_timestamp_millis(limit.resets_at)?;
                Some(format!("{} until {}", limit.classification.as_str(), date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)))
            }).unwrap_or_else(|| "none".into());
            Some(check(format!("codex:{name}"), self::state(state, now_ms), format!("{}; max_concurrency={concurrency}; instructions=registry-exact; backend acceptance unverified; cooldown={cooldown}", state.text(now_ms))))
        }.await;
        checks.push(inspected.unwrap_or_else(|| check(format!("codex:{name}"), "warn", format!("{STORAGE}; max_concurrency={concurrency}; cooldown=unavailable; backend acceptance unverified"))));
    }
    checks
}

pub struct ProbeSelection<'a> {
    pub deep: bool,
    pub owner_opt_in: bool,
    pub ci: bool,
    pub endpoints: &'a [String],
    pub model: Option<&'a str>,
}

impl ProbeSelection<'_> {
    pub fn refusal(&self, trusted: &TrustedRoutes) -> Option<Check> {
        if self.endpoints.is_empty() && self.model.is_some_and(|model| trusted.targets_codex(model))
        {
            return Some(check("model-probe", "fail", MODEL_REFUSED));
        }
        if !self.deep && !self.endpoints.is_empty() {
            return Some(check(
                "codex-deep",
                "warn",
                "Subscription probe not dispatched: explicit endpoints require --deep and owner live opt-in",
            ));
        }
        (self.deep && (self.ci || !self.owner_opt_in || self.endpoints.is_empty()))
            .then(|| check("codex-deep", "warn", DEEP_REFUSED))
    }
}

pub async fn probes(
    config: &Config,
    host: &CodexHost,
    http: Arc<HttpClient>,
    selection: ProbeSelection<'_>,
    cancel: &CancellationToken,
) -> Vec<Check> {
    let trusted = TrustedRoutes::from_config(config);
    if let Some(refusal) = selection.refusal(&trusted) {
        return vec![refusal];
    }
    if !selection.deep {
        return Vec::new();
    }
    let mut checks = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for name in selection.endpoints {
        if cancel.is_cancelled() {
            break;
        }
        if !seen.insert(name) {
            continue;
        }
        let started = Instant::now();
        let endpoint = &config["engine"]["direct"]["endpoints"][name];
        let timeout = 60_000_u64
            .min(
                config["engine"]["task_timeout_ms"]
                    .as_u64()
                    .unwrap_or(60_000),
            )
            .min(endpoint["request_timeout_ms"].as_u64().unwrap_or(60_000));
        let deadline = started + Duration::from_millis(timeout);
        let mut usage = UsageAccumulator::default();
        let result = async {
            let default = endpoint["model_map"]
                .as_object()
                .and_then(|m| m.keys().next())
                .map(String::as_str);
            let model = selection
                .model
                .or(default)
                .ok_or("configuration/auth unavailable")?;
            let route = trusted
                .explicit_codex(model, name)
                .map_err(|_| "configuration/auth unavailable")?;
            let mut task = CodexTask::new(host, &route, Arc::clone(&http))
                .map_err(|_| "configuration/auth unavailable")?;
            let body = Request {
                model: route.model(),
                instructions: "Reply briefly to the user.",
                history: &[user_text("Reply OK.")],
                tools: vec![],
                session: task.session(),
                effort: None,
                allow_calls: false,
            }
            .body();
            task.complete(
                CodexTurn {
                    route: &route,
                    body: &body,
                    deadline,
                    cancel,
                    retries: false,
                    on_retry: None,
                    on_protocol: None,
                },
                &mut usage,
            )
            .await
            .map_err(probe_error)
        }
        .await;
        if cancel.is_cancelled() {
            break;
        }
        let elapsed = started.elapsed().as_millis();
        let name = format!("codex-deep:{name}");
        checks.push(match result {
            Ok(response) => check(name, "pass", format!("latency_ms={elapsed}; usage={}; billing=subscription; no fallback; backend acceptance remains unverified", probe_usage(&response.usage, response.usage_complete))),
            Err(error) => {
                let usage = if usage.native_partial_measured() {
                    probe_usage(&usage.usage, false)
                } else {
                    Value::Null
                };
                check(name, "fail", format!("probe failed: {error}; latency_ms={elapsed}; usage={usage}; no retry or fallback"))
            }
        });
    }
    checks
}

fn probe_usage(usage: &RunUsage, complete: bool) -> Value {
    json!({"input":usage.input,"cache_read":usage.cache_read,"cache_write":usage.cache_write,"output":usage.output,"reasoning":usage.reasoning,"complete":complete})
}

fn probe_error(error: RunError) -> &'static str {
    use revu_engine::runner::http::TransportError;
    match error {
        RunError::Aborted => "abort",
        RunError::Limit(_) | RunError::Transport(TransportError::Timeout) => "timeout",
        RunError::Transport(TransportError::Network) => "network",
        RunError::Transport(TransportError::Redirect) => "redirect",
        RunError::Transport(TransportError::Http { .. }) => "http",
        RunError::Transport(TransportError::Protocol(message)) => match message {
            "ChatGPT login expired; run `revu auth login openai-codex`" => "auth",
            "Codex request rate_limit" => "rate_limit",
            "Codex request provider_transient" => "provider_transient",
            "Codex request policy" => "policy",
            "Codex request size" => "size",
            "Codex subscription exhausted or uncertain; no fallback after admission" => {
                "subscription unavailable"
            }
            _ => "protocol",
        },
        RunError::SubscriptionAdmission(_) => "subscription unavailable",
        _ => "configuration/auth unavailable",
    }
}
