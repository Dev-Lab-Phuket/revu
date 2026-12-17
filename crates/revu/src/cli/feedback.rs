//! One-shot feedback command and shared checkout setup for polling.

use std::{
    collections::HashSet,
    env,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use clap::ArgMatches;
use revu_core::{
    child_env::ChildEnv,
    config::Config,
    model_overrides::parse_model_overrides,
    path::{canonical_path, parse_github_origin},
    types::ModelStats,
};
use revu_engine::{
    feedback::{
        run::{FeedbackOptions, FeedbackResult, run_feedback},
        trust::normalize_login,
    },
    input::git::{Git, GitOptions},
    memory::{learning_context::LearningMode, learnings::LearningStore},
    providers::build_github_vcs_provider,
    state::StateDb,
    vcs::{Gh, PrRef, ProviderError},
};
use tokio_util::sync::CancellationToken;

use super::{
    Outcome,
    database_maintenance::configured_state_path,
    doctor::{Configured, configured},
    value,
};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let overrides = match parse_model_overrides(value(args, "model").unwrap_or_default()) {
        Ok(parsed) => parsed,
        Err(error) => return Outcome::error(error),
    };
    let settings = match configured(args) {
        Ok(settings) => settings,
        Err(error) => return Outcome::error(error),
    };
    let number = match value(args, "pr").filter(|s| !s.is_empty()) {
        Some(raw) if super::positive_decimal(raw) => match raw.parse::<u64>() {
            Ok(number) => Some(number),
            Err(_) => return Outcome::error("PR number must be a positive integer"),
        },
        Some(_) => return Outcome::error("PR number must be a positive integer"),
        None => None,
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => return Outcome::error(error),
    };
    match runtime.block_on(run_one(&settings, value(args, "repo"), number, &overrides)) {
        Ok(Some(result)) => {
            let mut stdout = String::new();
            for line in &result.diagnostics {
                stdout.push_str(line);
                stdout.push('\n');
            }
            stdout.push_str(&result.summary());
            stdout.push('\n');
            Outcome::stdout(stdout, u8::from(result.partial))
        }
        Ok(None) => Outcome::stdout("Feedback partial: app identity lookup failed (Error)\n", 1),
        Err(error) => Outcome::error(error),
    }
}

async fn run_one(
    settings: &Configured,
    checkout: Option<&str>,
    number: Option<u64>,
    overrides: &ModelStats,
) -> Result<Option<FeedbackResult>, ProviderError> {
    let checkout = canonical_path(
        checkout.unwrap_or(&settings.cwd.to_string_lossy()),
        settings.home.as_deref(),
        &settings.cwd,
    );
    let env = env::vars_os().collect();
    let repo = remote_repo(&Git::new(&env), &checkout)?;
    let path = configured_state_path(settings.home.as_deref())?;
    let state = StateDb::open(&path)?;
    let provider = provider(&settings.config, &env, &checkout, Some(&repo), &path)?;
    let number = match number {
        Some(number) => number,
        None => provider.current_pr_number(&checkout, Some(&repo)).await?,
    };
    let reference = PrRef { repo, number };
    sync_feedback(SyncFeedback {
        settings,
        checkout: &checkout,
        reference: &reference,
        state: &state,
        state_path: &path,
        provider: &provider,
        overrides,
        env: &env,
        cancel: &CancellationToken::new(),
        allow_models: &|| true,
    })
    .await
}

pub(super) fn remote_repo(git: &Git, checkout: &Path) -> Result<String, ProviderError> {
    let origin = git
        .text(
            checkout,
            &["config", "--get", "remote.origin.url"],
            GitOptions {
                timeout: Some(Duration::from_secs(10)),
                stdout_limit: Some(8192),
                ..GitOptions::default()
            },
        )
        .map_err(|error| {
            if let revu_engine::input::git::GitError::Exit { stderr, .. } = &error {
                if stderr.trim().is_empty() {
                    return "remote origin not found".into();
                }
                return stderr.trim().to_owned().into();
            }
            ProviderError::from(error)
        })?
        .ok_or("remote origin not found")?;
    Ok(parse_github_origin(origin.trim())?)
}

pub(super) fn provider(
    config: &Config,
    env: &ChildEnv,
    checkout: &Path,
    repo: Option<&str>,
    path: &Path,
) -> Result<Gh, ProviderError> {
    let state = if config["github"]["auth"] == "app" {
        Some(Arc::new(Mutex::new(StateDb::open(path)?)))
    } else {
        None
    };
    Ok(build_github_vcs_provider(
        config, "gh", env, checkout, repo, state,
    )?)
}

pub(super) struct SyncFeedback<'a> {
    pub settings: &'a Configured,
    pub checkout: &'a Path,
    pub reference: &'a PrRef,
    pub state: &'a StateDb,
    pub state_path: &'a Path,
    pub provider: &'a Gh,
    pub overrides: &'a ModelStats,
    pub allow_models: &'a dyn Fn() -> bool,
    pub env: &'a ChildEnv,
    pub cancel: &'a CancellationToken,
}

pub(super) async fn sync_feedback(
    options: SyncFeedback<'_>,
) -> Result<Option<FeedbackResult>, ProviderError> {
    let settings = options.settings;
    let repos = settings.config["repos"].as_array();
    let repo = repos.into_iter().flatten().find(|row| {
        row["path"].as_str().is_some_and(|p| {
            canonical_path(p, settings.home.as_deref(), &settings.cwd) == options.checkout
        })
    });
    let mode = if repo.is_some_and(|row| row["learnings"] == "repo") {
        LearningMode::Repo
    } else {
        LearningMode::User
    };
    let store = LearningStore::for_repo(
        mode,
        &options.reference.repo,
        options.checkout,
        &settings.config_dir,
    )?;
    let teachers: HashSet<_> = repo
        .and_then(|row| row["teachers"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.as_str())
        .map(normalize_login)
        .collect();
    let bot = if settings.config["github"]["auth"] == "app" {
        match options.provider.current_user().await {
            Ok(login) => Some(login),
            Err(_) => return Ok(None),
        }
    } else {
        None
    };
    Ok(Some(
        run_feedback(FeedbackOptions {
            checkout: options.checkout,
            tmp: &env::temp_dir(),
            home: settings.home.as_deref(),
            config_dir: &settings.config_dir,
            config: &settings.config,
            reference: options.reference,
            provider: options.provider,
            state: options.state,
            state_path: options.state_path,
            store: &store,
            teachers: &teachers,
            expected_bot: bot.as_deref(),
            overrides: options.overrides,
            allow_models: options.allow_models,
            env: options.env,
            cancel: options.cancel,
        })
        .await?,
    ))
}
