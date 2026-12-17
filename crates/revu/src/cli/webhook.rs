use std::{
    env,
    fmt::Write,
    sync::{Arc, Mutex},
    time::Duration,
};

use clap::ArgMatches;
use revu_core::{
    path::{canonical_path, expand_path, parse_github_origin},
    types::ModelStats,
};
use revu_engine::{
    cli::local_review::new_run_id,
    feedback::command_host::CommandHost,
    github_app::AppAuth,
    input::git::{Git, GitOptions},
    state::db::service::WEBHOOK_STATUSES,
    vcs::GhError,
    webhook::{
        HEARTBEAT, RepositoryIdentity, SERVICE_LEASE, WebhookHandler, WebhookMode, WebhookOptions,
        WorkerPolicy, load_webhook_secret, retire_unconfigured, run_command_worker, serve_listener,
    },
};
use tokio_util::sync::CancellationToken;

use super::{
    Outcome,
    database_maintenance::{configured_state_path, open_state},
    doctor::{Configured, configured},
    flag, utc_now, value, webhook_options as options, webhook_retry as retry,
};

pub(super) fn dispatch(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    match path {
        ["webhook", "status"] => Some(status(value(args, "output_format").unwrap_or("text"))),
        ["webhook", "retry"] => Some(retry::run(
            value(args, "repo").unwrap_or_default(),
            value(args, "pr").unwrap_or_default(),
            value(args, "comment_id").unwrap_or_default(),
        )),
        ["webhook", "serve"] => Some(serve(args)),
        _ => None,
    }
}

fn status(format: &str) -> Outcome {
    if !matches!(format, "text" | "json") {
        return Outcome::error("webhook status --output-format must be text or json");
    }
    let result = (|| {
        let state = open_state().map_err(|error| error.to_string())?;
        state.webhook_status().map_err(|error| error.to_string())
    })();
    let status = match result {
        Ok(status) => status,
        Err(error) => return Outcome::error(error),
    };
    if format == "json" {
        return match serde_json::to_string(&status) {
            Ok(text) => Outcome::stdout(format!("{text}\n"), 0),
            Err(error) => Outcome::error(error),
        };
    }
    let mut output = String::new();
    for key in WEBHOOK_STATUSES {
        let _ = writeln!(output, "{key}: {}", status.counts[key]);
    }
    for row in status.deferred {
        let _ = writeln!(
            output,
            "deferred {}#{} comment {} next={} reason={}",
            row.repo,
            row.pr,
            row.comment_id,
            row.next_attempt_at.as_deref().unwrap_or("-"),
            row.reason
        );
    }
    for row in status.stuck {
        let _ = writeln!(
            output,
            "stuck {}#{} comment {}: {}; {}",
            row.repo,
            row.pr,
            row.comment_id,
            row.reason.as_deref().unwrap_or("delivery unavailable"),
            row.fix
        );
    }
    for row in status.recent {
        let _ = writeln!(
            output,
            "{} {} {}#{} comment {} {} retirement={} attempts={} next={} created={} received={} updated={} event={}",
            row.delivery_id,
            row.status,
            row.repo,
            row.pr,
            row.comment_id,
            row.command,
            row.retirement_reason.as_deref().unwrap_or("-"),
            row.attempts,
            row.next_attempt_at.as_deref().unwrap_or("-"),
            row.created_at,
            row.received_at,
            row.updated_at,
            row.event
        );
    }
    Outcome::stdout(output, 0)
}

fn refusal(message: impl std::fmt::Display) -> Outcome {
    Outcome::stderr(format!("{message}\n"), 2)
}

fn serve(args: &ArgMatches) -> Outcome {
    let mode = match options::mode(flag(args, "ack_only"), flag(args, "execute")) {
        Ok(mode) => mode,
        Err(error) => return refusal(error),
    };
    let settings = match configured(args) {
        Ok(config) => config,
        Err(error) => return Outcome::error(error),
    };
    let hook = &settings.config["webhook"];
    let address = match options::address(hook["listen"].as_str().unwrap_or("127.0.0.1:8787")) {
        Ok(address) => address,
        Err(error) => return refusal(error),
    };
    let github = &settings.config["github"];
    if github["auth"] != "app" && mode != WebhookMode::ReceiveOnly {
        return refusal("--ack-only and --execute require [github] auth = \"app\"");
    }
    let secret_file = expand_path(
        hook["secret_file"].as_str().unwrap_or_default(),
        settings.home.as_deref(),
        &settings.cwd,
    );
    let secret = match load_webhook_secret(&secret_file) {
        Ok(secret) => secret,
        Err(error) => return refusal(error),
    };
    if github["auth"] != "app" || github["app_id"].is_null() {
        return refusal("webhook receive-only intake requires a configured GitHub App identity");
    }
    let state = match open_state() {
        Ok(state) => Arc::new(Mutex::new(state)),
        Err(error) => return Outcome::error(error),
    };
    let owner = new_run_id();
    match state.lock().expect("startup state").acquire_service_lease(
        SERVICE_LEASE,
        &owner,
        &utc_now(),
    ) {
        Ok(true) => {}
        Ok(false) => return refusal("webhook-worker lease is active"),
        Err(error) => return Outcome::error(error),
    }
    let intake = WebhookOptions {
        path: hook["path"].as_str().unwrap_or("/github/webhooks").into(),
        max_body_bytes: hook["max_body_bytes"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .unwrap_or(1_048_576),
        max_queue: hook["max_queue"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(100),
        max_queue_per_pr: hook["max_queue_per_pr"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(10),
        mode,
    };
    let result = (|| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        Ok::<_, std::io::Error>(runtime.block_on(run_service(
            &settings,
            state.clone(),
            &owner,
            address,
            intake,
            secret,
        )))
    })();
    if let Ok(state) = state.lock() {
        let _ = state.release_service_lease(SERVICE_LEASE, &owner);
    }
    result.unwrap_or_else(Outcome::error)
}

async fn run_service(
    settings: &Configured,
    state: Arc<Mutex<revu_engine::state::StateDb>>,
    owner: &str,
    address: std::net::SocketAddr,
    intake: WebhookOptions,
    secret: revu_engine::webhook::WebhookSecret,
) -> Outcome {
    let stop = CancellationToken::new();
    let signal = stop.clone();
    let signals = tokio::spawn(async move {
        #[cfg(unix)]
        if let Ok(mut term) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
            signal.cancel();
            return;
        }
        let _ = tokio::signal::ctrl_c().await;
        signal.cancel();
    });
    let result = async {
        let identities = tokio::select! {
            biased;
            () = stop.cancelled() => return Outcome::stdout("", 0),
            result = identities(settings, &state) => match result { Ok(ids) => ids, Err(message) => return refusal(message) },
        };
        {
            let mut state = state.lock().expect("startup state");
            match retire_unconfigured(&mut state, owner, &identities.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>(), &utc_now()) {
                Ok(true) => {},
                Ok(false) => return refusal("webhook-worker ownership lost during startup"),
                Err(error) => return Outcome::error(error),
            }
            if identities.is_empty() {
                return refusal("webhook: GitHub App is not installed on any configured repository");
            }
            if let Err(error) = state.prune_webhook_deliveries(&utc_now()) {
                return Outcome::error(error);
            }
            match state.renew_service_lease(SERVICE_LEASE, owner, &utc_now()) {
                Ok(true) => {},
                Ok(false) => return refusal("webhook-worker ownership lost during startup"),
                Err(error) => return Outcome::error(error),
            }
        }
        let mode = intake.mode;
        let (identities, worker_rows): (Vec<_>, Vec<_>) = identities.into_iter().unzip();
        let (policies, repositories): (Vec<_>,Vec<_>) = worker_rows.into_iter().unzip();
        let vcs = if mode != WebhookMode::ReceiveOnly {
            match revu_engine::vcs::github_provider(&settings.config, "gh", &env::vars_os().collect(), &settings.cwd, None, Some(state.clone())) {
                Ok(vcs) => Some(vcs), Err(_) => return refusal("webhook App identity unavailable"),
            }
        } else { None };
        let handler = match WebhookHandler::new(intake, secret, identities) {
            Ok(handler) => Arc::new(handler.with_owner(owner.into()).with_log(|line| println!("{line}"))),
            Err(error) => return Outcome::error(error),
        };
        let listener = match tokio::net::TcpListener::bind(address).await {
            Ok(listener) => listener, Err(error) => return Outcome::error(error),
        };
        let server = serve_listener(listener, handler.clone(), state.clone(), &stop);
        tokio::pin!(server);
        let mut failures = 0;
        let mut lost = false;
        let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
        let path = match configured_state_path(settings.home.as_deref()) {
            Ok(path) => path,
            Err(error) => return Outcome::error(error),
        };
        let worker = async {
            if let Some(vcs) = &vcs {
                let tmp = env::temp_dir();
                let env = env::vars_os().collect();
                let overrides = ModelStats::default();
                let host = |repo: &str| {
                    if mode != WebhookMode::Execute { return None; }
                    let index = policies.iter().position(|p|p.repo.eq_ignore_ascii_case(repo))?;
                    let (row,checkout) = &repositories[index];
                    Some(CommandHost { config:&settings.config,config_dir:&settings.config_dir,repo:row,checkout,state_path:&path,tmp:&tmp,
                        home:settings.home.as_deref(),env:&env,overrides:&overrides,provider:vcs,cancel:&stop })
                };
                run_command_worker(&handler, &state, vcs, owner, &policies, &stop, mode, &host).await
            } else {
                std::future::pending().await
            }
        };
        tokio::pin!(worker);
        let mut worker_done = false;
        let mut worker_failed = false;
        let result = loop {
            tokio::select! {
                biased;
                result = &mut worker, if !worker_done => {
                    worker_done = true;
                    worker_failed = result.is_err();
                    stop.cancel();
                }
                result = &mut server => break result,
                _ = heartbeat.tick(), if !stop.is_cancelled() => {
                    let renewed = state.lock().expect("service state").renew_service_lease(SERVICE_LEASE, owner, &utc_now());
                    match renewed {
                        Ok(true) => failures = 0,
                        Ok(false) => lost = true,
                        Err(_) => { failures += 1; lost = failures >= 3; }
                    }
                    if lost {
                        handler.drain();
                        println!("webhook ownership lost or uncertain; stopping intake");
                        stop.cancel();
                    }
                }
            }
        };
        stop.cancel();
        if !worker_done && vcs.is_some() {
            worker_failed = !matches!(tokio::time::timeout(Duration::from_secs(15), &mut worker).await, Ok(Ok(())));
        }
        match result { Ok(()) => Outcome::stdout("", u8::from(lost || worker_failed)), Err(error) => Outcome::error(error) }
    }.await;
    signals.abort();
    result
}

async fn identities(
    settings: &Configured,
    state: &Arc<Mutex<revu_engine::state::StateDb>>,
) -> Result<
    Vec<(
        RepositoryIdentity,
        (WorkerPolicy, (serde_json::Value, std::path::PathBuf)),
    )>,
    String,
> {
    let auth = AppAuth::from_config(
        &settings.config,
        settings.home.as_deref(),
        &settings.cwd,
        None,
    )
    .map_err(|_| "webhook App identity unavailable")?;
    let app = auth
        .identity()
        .await
        .map_err(|_| "webhook App identity unavailable")?;
    let mut identities = Vec::new();
    let git = Git::new(&env::vars_os().collect());
    for row in settings.config["repos"].as_array().into_iter().flatten() {
        let root = canonical_path(
            row["path"].as_str().unwrap_or_default(),
            settings.home.as_deref(),
            &settings.cwd,
        );
        let opts = GitOptions {
            timeout: Some(Duration::from_secs(15)),
            stdout_limit: Some(4096),
            ..GitOptions::default()
        };
        let remote = git
            .text(&root, &["config", "--get", "remote.origin.url"], opts)
            .ok()
            .flatten()
            .ok_or("webhook repository identity unavailable")?;
        let repo = parse_github_origin(remote.trim())
            .map_err(|_| "webhook repository identity unavailable")?;
        let id = match auth.resolve_installation(&repo).await {
            Ok(id) => id,
            Err(GhError::AppHttp {
                status: 404,
                method: "GET",
                path,
            }) if path == format!("/repos/{}/installation", repo.to_ascii_lowercase()) => {
                eprintln!("webhook: skipping {repo} (GitHub App not installed)");
                continue;
            }
            Err(_) => return Err(format!("webhook App installation unavailable for {repo}")),
        };
        state
            .lock()
            .expect("startup state")
            .set_repo_installation(&repo, id)
            .map_err(|error| error.to_string())?;
        let expected_bot_login = format!("{}[bot]", app.slug);
        let policy = WorkerPolicy {
            repo: repo.clone(),
            expected_bot_login: expected_bot_login.clone(),
            teachers: row["teachers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str())
                .map(str::to_lowercase)
                .collect(),
            max_age_hours: settings.config["webhook"]["max_command_age_hours"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .unwrap_or(24),
        };
        identities.push((
            RepositoryIdentity {
                repo,
                installation_id: id.to_string(),
                expected_bot_login,
            },
            (policy, (row.clone(), root)),
        ));
    }
    Ok(identities)
}
