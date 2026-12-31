//! Poll-enabled repository inventory and durable command orchestration.

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    env,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use chrono::Utc;
use clap::ArgMatches;
use revu_core::{
    child_env::ChildEnv,
    config::resolve_repo_runtime_config,
    model_overrides::parse_model_overrides,
    path::{canonical_path, expand_path},
    profile::{ResolveProfileInput, resolve_profile},
    types::{ModelStage, ModelStats},
};
use revu_engine::{
    cli::{
        local_repo::safe_repo_key,
        local_review::new_run_id,
        poll::{
            COMMENT_LIMIT, Cursor, Diagnostic, canonical_id, compare_ids, repeat, scan_due,
            should_review, stamp,
        },
        static_resync::{StaticResync, resync_static_summary},
    },
    feedback::{
        command_host::{
            Admission, AutomatedFix, CommandGuards, CommandHost, CommandResult, preflight,
        },
        command_reactions::{DeliveryContext, ReplyHistory, deliver_command},
        commands::{RevuCommand, parse_command},
        review_commands::ReviewIntent,
        trust::{CommandActor, PermissionInput, is_revu_authored, normalize_login},
    },
    fix::publish::{GithubPublication, PublicationError, recover_fix_ref},
    input::git::{Git, GitOptions},
    output::github::GithubReviewPlan,
    runner::admission::{AdmissionError, daily_spend},
    stages::r#static::StaticToolConfig,
    state::{
        StateDb,
        db::{
            fixcheck::{LeaseKind, PullLease},
            service::{CommandKey, PollClaim},
            transactions::{FinishRun, RunMetrics, RunStatus, StartRun, SuccessfulPost},
        },
    },
    vcs::{
        Gh, PrRef, ProviderError, PullRequest, ReviewPost, WriteOptions,
        service::command_write_fence,
    },
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{
    Outcome,
    database_maintenance::{configured_state_path, start_database_maintenance},
    doctor::{Configured, configured},
    feedback::{SyncFeedback, provider, remote_repo, sync_feedback},
    flag, launchd, local, scan, value,
};
use revu_engine::cli::local_runtime::CallbackError;

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let overrides = match parse_model_overrides(value(args, "model").unwrap_or_default()) {
        Ok(models) => models,
        Err(error) => return Outcome::error(error),
    };
    let (once, install, uninstall) = (
        flag(args, "once"),
        flag(args, "install"),
        flag(args, "uninstall"),
    );
    if u8::from(once) + u8::from(install) + u8::from(uninstall) > 1 {
        return Outcome::error("choose only one poll mode");
    }
    if install || uninstall {
        let Some(home) = env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
        else {
            return Outcome::error("HOME unavailable");
        };
        let cwd = match env::current_dir() {
            Ok(cwd) => cwd,
            Err(error) => return Outcome::error(error),
        };
        let config = config_arg(args).map(|path| expanded_config(path, &home, &cwd));
        return if install {
            match launchd::install(&home, config.as_deref()) {
                Ok(path) => Outcome::stdout(format!("installed {}\n", path.display()), 0),
                Err(error) => Outcome::error(error),
            }
        } else {
            match launchd::uninstall(&home) {
                Ok(()) => Outcome::stdout("uninstalled launchd poller\n", 0),
                Err(error) => Outcome::error(error),
            }
        };
    }
    let settings = match configured(args) {
        Ok(settings) => settings,
        Err(error) => return Outcome::error(error),
    };
    let _maintenance = start_database_maintenance(args);
    let path = match configured_state_path(settings.home.as_deref()) {
        Ok(path) => path,
        Err(error) => return Outcome::error(error),
    };
    let environment = env::vars_os().collect();
    local::drive(args, async |cancel, stdout, diagnostic| {
        let state = StateDb::open(&path).map_err(callback_error)?;
        let repos = settings.config["repos"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let provider = repos
            .iter()
            .any(|repo| enabled(repo, "poll"))
            .then(|| provider(&settings.config, &environment, None, &path))
            .transpose()
            .map_err(callback_error)?;
        let poll = Poll {
            settings: &settings,
            path: &path,
            env: &environment,
            overrides: &overrides,
            git: Git::new(&environment),
            provider: provider.as_ref(),
            cancel,
            state: RefCell::new(state),
            warnings: RefCell::new(HashSet::new()),
        };
        if once {
            let (lines, diagnostics) = poll.pass(repos).await;
            for line in lines {
                writeln!(stdout, "{line}").map_err(callback_error)?;
            }
            let code = u8::from(
                diagnostics
                    .iter()
                    .any(|item| item.repo == "*" && item.number.is_none()),
            );
            for item in diagnostics {
                diagnostic(&item.to_string());
            }
            Ok(code)
        } else {
            repeat(cancel, async || {
                let (lines, diagnostics) = poll.pass(repos).await;
                for line in lines {
                    println!("{line}");
                }
                for item in diagnostics {
                    println!("{item}");
                }
            })
            .await;
            Ok(0)
        }
    })
}

fn config_arg(args: &ArgMatches) -> Option<&Path> {
    args.try_get_one::<OsString>("config")
        .ok()
        .flatten()
        .map(Path::new)
}
fn expanded_config(path: &Path, home: &Path, cwd: &Path) -> PathBuf {
    path.to_str()
        .map_or_else(|| cwd.join(path), |s| expand_path(s, Some(home), cwd))
}
fn callback_error(error: impl std::fmt::Display) -> CallbackError {
    CallbackError::Review(error.to_string())
}
fn enabled(repo: &Value, key: &str) -> bool {
    repo[key] == true
}
fn log(
    items: &mut Vec<Diagnostic>,
    repo: &str,
    number: Option<u64>,
    stage: &'static str,
    error: impl std::fmt::Display,
) {
    items.push(Diagnostic::new(repo, number, stage, error));
}

struct Poll<'a> {
    settings: &'a Configured,
    path: &'a Path,
    env: &'a ChildEnv,
    overrides: &'a ModelStats,
    git: Git,
    provider: Option<&'a Gh>,
    cancel: &'a CancellationToken,
    state: RefCell<StateDb>,
    warnings: RefCell<HashSet<(String, chrono::NaiveDate)>>,
}

impl Poll<'_> {
    async fn pass(&self, repos: &[Value]) -> (Vec<String>, Vec<Diagnostic>) {
        let (mut lines, mut diagnostics) = (Vec::new(), Vec::new());
        let author = match self
            .provider
            .filter(|_| self.settings.config["github"]["auth"] == "gh")
        {
            Some(provider) => match provider.current_user().await {
                Ok(login) => Some(Ok(login)),
                Err(error) => {
                    log(&mut diagnostics, "*", None, "list", error);
                    Some(Err(()))
                }
            },
            None => None,
        };
        let mut budget_warnings_checked = HashSet::new();
        for original in repos {
            if self.cancel.is_cancelled() {
                break;
            }
            let path = canonical_path(
                original["path"].as_str().unwrap_or_default(),
                self.settings.home.as_deref(),
                &self.settings.cwd,
            );
            let label = path.to_string_lossy();
            let repo =
                match resolve_repo_runtime_config(&self.settings.config, Some(original), &path) {
                    Ok((repo, messages)) => {
                        for message in messages {
                            log(&mut diagnostics, &label, None, "scan", message);
                        }
                        repo.unwrap_or_else(|| original.clone())
                    }
                    Err(error) => {
                        log(&mut diagnostics, &label, None, "scan", error);
                        original.clone()
                    }
                };
            if enabled(&repo, "scan")
                && !self.cancel.is_cancelled()
                && let Err(error) = self.scan(&repo, &path, &mut lines).await
            {
                log(&mut diagnostics, &label, None, "scan", error);
            }
            if !enabled(original, "poll") || self.cancel.is_cancelled() {
                continue;
            }
            let (Some(provider), Some(author)) = (
                self.provider,
                author.as_ref().map_or(Some(None), |author| {
                    author.as_ref().ok().map(|a| Some(a.as_str()))
                }),
            ) else {
                continue;
            };
            let prs = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => break,
                prs = async {
                    let repo = remote_repo(&self.git, &path)?;
                    Ok::<_, ProviderError>(provider.open_pull_requests(&repo, author).await?)
                } => prs,
            };
            let prs = match prs {
                Ok(prs) => prs,
                Err(error) => {
                    log(&mut diagnostics, &label, None, "list", error);
                    continue;
                }
            };
            let allowed: HashSet<_> = names(&repo, "authors");
            for pr in prs {
                if self.cancel.is_cancelled() {
                    break;
                }
                if !allowed.is_empty() && !allowed.contains(&normalize_login(&pr.author)) {
                    continue;
                }
                let repo_key = &pr.info.repo;
                if budget_warnings_checked.insert(repo_key.clone())
                    && let Err(reason) = self.budget(repo_key)
                    && self
                        .warnings
                        .borrow_mut()
                        .insert((repo_key.clone(), Utc::now().date_naive()))
                {
                    log(&mut diagnostics, &label, None, "review", reason);
                }
                self.pr(&repo, &path, provider, &pr, &mut lines, &mut diagnostics)
                    .await;
            }
        }
        (lines, diagnostics)
    }

    async fn scan(
        &self,
        repo: &Value,
        checkout: &Path,
        out: &mut Vec<String>,
    ) -> Result<(), ProviderError> {
        let options = GitOptions {
            timeout: Some(Duration::from_secs(10)),
            stdout_limit: Some(8192),
            ..GitOptions::default()
        };
        let repo_key = safe_repo_key(&self.git, checkout, options)?;
        let latest = self.state.borrow().connection().query_row(
            "SELECT MAX(started_at) FROM runs WHERE repo=?1 AND mode='scan'",
            [&repo_key],
            |row| row.get::<_, Option<String>>(0),
        )?;
        if !scan_due(
            latest.as_deref(),
            Utc::now(),
            repo["scan_interval_minutes"].as_i64().unwrap_or(60),
        )? {
            return Ok(());
        }
        if self.cancel.is_cancelled() {
            return Ok(());
        }
        let mut stdout = Vec::new();
        let diagnostics = RefCell::new(Vec::new());
        let code = scan::run_scheduled(
            self.settings,
            checkout,
            self.overrides,
            self.cancel,
            &mut stdout,
            &|message| diagnostics.borrow_mut().push(message.to_owned()),
        )
        .await?;
        out.extend(String::from_utf8_lossy(&stdout).lines().map(str::to_owned));
        let diagnostics = diagnostics.into_inner();
        if code != 0 && !self.cancel.is_cancelled() {
            return Err(if diagnostics.is_empty() {
                format!("scan exited {code}")
            } else {
                diagnostics.join("; ")
            }
            .into());
        }
        Ok(())
    }

    async fn pr(
        &self,
        repo: &Value,
        checkout: &Path,
        provider: &Gh,
        pr: &PullRequest,
        lines: &mut Vec<String>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        let number = pr.info.number;
        let repo_key = &pr.info.repo;
        let reference = PrRef {
            repo: repo_key.clone(),
            number,
        };
        let Ok(pr_number) = i64::try_from(number) else {
            return;
        };
        let prior = match self.state.borrow().get_pr_state(repo_key, pr_number) {
            Ok(prior) => prior,
            Err(error) => {
                log(diagnostics, repo_key, Some(number), "review", error);
                return;
            }
        };
        let post = enabled(repo, "post");
        let profile = match resolve_profile(ResolveProfileInput {
            repo: Some(repo),
            automatic: true,
            ladder: true,
            ..ResolveProfileInput::new(&self.settings.config)
        }) {
            Ok(profile) => profile.name,
            Err(error) => {
                log(diagnostics, repo_key, Some(number), "review", error);
                return;
            }
        };
        let mut handled = (None, false);
        if post && !self.cancel.is_cancelled() {
            match self
                .commands(repo, checkout, provider, pr, &reference, diagnostics)
                .await
            {
                Ok(result) => handled = result,
                Err(error) => log(diagnostics, repo_key, Some(number), "review", error),
            }
        }
        let mut reviewed = handled.1;
        if !self.cancel.is_cancelled()
            && !matches!(
                handled.0,
                Some(RevuCommand::Review | RevuCommand::Ultrareview | RevuCommand::Ignore)
            )
            && should_review(pr, prior.as_ref(), &profile, post)
        {
            match self
                .automatic_review(
                    repo,
                    checkout,
                    provider,
                    &reference,
                    &pr.info.head_sha,
                    &profile,
                    lines,
                )
                .await
            {
                Ok(changed) => reviewed = changed,
                Err(error) => log(diagnostics, repo_key, Some(number), "review", error),
            }
        }
        if post && !reviewed && !self.cancel.is_cancelled() {
            let static_result = async {
                let mut state = StateDb::open(self.path)?;
                let Some(latest) = state
                    .get_pr_state(repo_key, pr_number)?
                    .filter(|row| row.static_pending)
                else {
                    return Ok(());
                };
                let tools: Vec<StaticToolConfig> = serde_json::from_value(repo["static"].clone())?;
                resync_static_summary(StaticResync {
                    checkout,
                    pr: &pr.info,
                    provider,
                    state: &mut state,
                    tools: &tools,
                    prior: &latest,
                    tmp: &env::temp_dir(),
                    cancel: self.cancel,
                    now: Utc::now(),
                    diagnostic: &mut |message| {
                        log(diagnostics, repo_key, Some(number), "review", message)
                    },
                })
                .await
            }
            .await;
            if let Err(error) = static_result {
                log(diagnostics, repo_key, Some(number), "review", error);
            }
        }
        if self.cancel.is_cancelled() {
            return;
        }
        let feedback_overrides = self
            .overrides
            .iter()
            .filter(|(stage, _)| **stage == ModelStage::Classifier)
            .map(|(model, id)| (*model, id.clone()))
            .collect();
        let state = match StateDb::open(self.path) {
            Ok(state) => state,
            Err(error) => {
                log(diagnostics, repo_key, Some(number), "feedback", error);
                return;
            }
        };
        let result = sync_feedback(SyncFeedback {
            settings: self.settings,
            checkout,
            reference: &reference,
            state: &state,
            state_path: self.path,
            provider,
            overrides: &feedback_overrides,
            env: self.env,
            cancel: self.cancel,
            allow_models: &|| self.budget(repo_key).is_ok(),
        })
        .await;
        match result {
            Ok(Some(result)) => {
                let summary = result.summary();
                lines.extend(result.diagnostics);
                lines.push(summary);
            }
            Ok(None) => lines.push("Feedback partial: app identity lookup failed (Error)".into()),
            Err(error) => log(diagnostics, repo_key, Some(number), "feedback", error),
        }
    }

    fn budget(&self, repo: &str) -> Result<(), String> {
        let Some(limit) = self.settings.config["poll"]["max_daily_cost_usd"].as_f64() else {
            return Ok(());
        };
        let accounting = daily_spend(&self.state.borrow(), repo, Utc::now(), None)
            .map_err(|error| error.to_string())?;
        if !accounting.cost_complete {
            return Err(format!(
                "daily cost accounting incomplete: known lower bound ${:.2}; automatic spending deferred",
                accounting.cost_usd
            ));
        }
        if accounting.cost_usd >= limit {
            return Err(format!(
                "daily cost limit reached: ${:.2} >= ${limit:.2}",
                accounting.cost_usd
            ));
        }
        Ok(())
    }

    fn reserve_review(
        &self,
        reference: &PrRef,
        owner: &str,
    ) -> Result<Option<ReviewReservation>, ProviderError> {
        let repo = &reference.repo;
        let pr = i64::try_from(reference.number)?;
        let now = Utc::now();
        let state = StateDb::open(self.path)?;
        let lease = PullLease {
            repo,
            pr,
            owner,
            kind: LeaseKind::Review,
        };
        if !state.acquire_pull_lease(
            lease,
            Some(&stamp(now)),
            &stamp(now - chrono::Duration::minutes(10)),
        )? {
            return Ok(None);
        }
        // Reserve the poll dispatch separately; the PR entry point acquires its
        // own publication lease after validating the pinned review.
        let name = format!("poll-review:{repo}:{pr}");
        let claimed = state.acquire_service_lease(&name, owner, &stamp(now));
        state.release_pull_lease(lease)?;
        Ok(claimed?.then(|| ReviewReservation {
            state: Mutex::new(state),
            name,
            owner: owner.into(),
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn automatic_review(
        &self,
        repo: &Value,
        checkout: &Path,
        provider: &Gh,
        reference: &PrRef,
        head: &str,
        profile: &str,
        lines: &mut Vec<String>,
    ) -> Result<bool, ProviderError> {
        if self.cancel.is_cancelled() || self.budget(&reference.repo).is_err() {
            return Ok(false);
        }
        let owner = new_run_id();
        let Some(reservation) = self.reserve_review(reference, &owner)? else {
            return Err("review lease unavailable; automatic review deferred".into());
        };
        if self.cancel.is_cancelled() || self.budget(&reference.repo).is_err() {
            return Ok(false);
        }
        let owns = || !self.cancel.is_cancelled() && reservation.renew();
        let spend = |exclude: Option<&str>| {
            let state = reservation
                .state
                .lock()
                .map_err(|_| AdmissionError::Budget)?;
            daily_spend(&state, &reference.repo, Utc::now(), exclude)
        };
        let attempted = std::sync::atomic::AtomicBool::new(false);
        let dispatched = || attempted.load(std::sync::atomic::Ordering::Relaxed);
        let number = i64::try_from(reference.number)?;
        let dispatch = |head: Option<&str>| {
            let accepted = head.is_some_and(|head| {
                reservation.state.lock().is_ok_and(|db| {
                    db.claim_automatic_review_attempt(
                        (&reference.repo, number),
                        head,
                        &reservation.name,
                        &reservation.owner,
                        &stamp(Utc::now()),
                    )
                    .unwrap_or(false)
                })
            });
            if accepted {
                attempted.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            accepted
        };
        let output = self
            .host(repo, checkout, provider, &env::temp_dir(), self.cancel)
            .review(
                reference,
                ReviewIntent {
                    profile: if profile == "quick" { "quick" } else { "" },
                    full: false,
                    automatic: true,
                    reviewer_effort: None,
                    correctness_samples: None,
                },
                CommandGuards {
                    ownership: Some(&owns),
                    dispatch: Some(&dispatch),
                    runner_only_dispatch: true,
                    dispatched: Some(&dispatched),
                    spend: Some(&spend),
                    daily_limit: self.settings.config["poll"]["max_daily_cost_usd"].as_f64(),
                },
            )
            .await?;
        let data: Value = serde_json::from_str(&output.stdout).unwrap_or_default();
        let actual = data["run"]["head_sha"].as_str();
        let refusal = &data["stats"]["refusal"];
        let oversized = output.code == 2
            && refusal["reason"] != "cost"
            && refusal["planned"].is_i64()
            && refusal["max"].is_i64();
        let noop = data["nothing_reviewed"] == true;
        if !owns() || actual.is_some_and(|actual| !actual.eq_ignore_ascii_case(head)) {
            return Ok(false);
        }
        if oversized && enabled(repo, "post") {
            self.oversized(provider, reference, head, refusal, &owns)
                .await?;
        }
        if output.code == 0 || oversized {
            let mut state = self.state.borrow_mut();
            state.mark_polled(
                &reference.repo,
                i64::try_from(reference.number)?,
                head,
                noop,
            )?;
        }
        if !output.stderr.is_empty() {
            lines.extend(output.stderr.lines().map(str::to_owned));
        }
        Ok(output.code == 0 && !noop)
    }

    fn host<'a>(
        &'a self,
        repo: &'a Value,
        checkout: &'a Path,
        provider: &'a Gh,
        tmp: &'a Path,
        cancel: &'a CancellationToken,
    ) -> CommandHost<'a> {
        CommandHost {
            config: &self.settings.config,
            config_dir: &self.settings.config_dir,
            repo,
            checkout,
            state_path: self.path,
            tmp,
            home: self.settings.home.as_deref(),
            env: self.env,
            overrides: self.overrides,
            provider,
            cancel,
        }
    }

    async fn oversized(
        &self,
        provider: &Gh,
        reference: &PrRef,
        head: &str,
        refusal: &Value,
        owns: &(dyn Fn() -> bool + Sync),
    ) -> Result<(), ProviderError> {
        let number = i64::try_from(reference.number)?;
        let id = new_run_id();
        let plan = GithubReviewPlan {
            findings: vec![],
            inline: vec![],
            overflow: vec![],
            comments: vec![],
        };
        let planned = refusal["planned"].as_i64().unwrap_or_default();
        let max = refusal["max"].as_i64().unwrap_or_default();
        let summary = format!(
            "<!-- revu:summary -->\n\n## revu review not run\n\nPlanned reviewer runs: {planned}.\nConfigured max_planned_runs: {max}.\n\nThis PR is too large for automatic poll review. Narrow the diff, use `--profile standard` to avoid deep escalation, or rerun manually with `--force` if this size is intentional."
        );
        let prior = {
            let state = self.state.borrow();
            let prior = state.get_pr_state(&reference.repo, number)?;
            state.start_run(StartRun {
                id: &id,
                repo: &reference.repo,
                pr: Some(number),
                mode: "pr",
                started_at: None,
                pid: Some(i64::from(std::process::id())),
                metrics: RunMetrics {
                    planned: Some(planned),
                    completed: Some(0),
                    cost_usd: Some(0.0),
                    cost_complete: Some(true),
                    ..RunMetrics::default()
                },
            })?;
            prior
        };
        let fence = command_write_fence(owns);
        let result = async {
            let posted = provider
                .post_review(
                    reference,
                    ReviewPost {
                        commit_id: head,
                        event: "COMMENT",
                        summary: &summary,
                        existing_summary_id: prior
                            .as_ref()
                            .and_then(|row| row.summary_comment_id.as_deref()),
                        plan: &plan,
                        context: None,
                    },
                    WriteOptions {
                        cancellation: Some(self.cancel),
                        before_write: Some(&fence),
                    },
                )
                .await?;
            if !owns() {
                return Err("review lease lost".into());
            }
            self.state
                .borrow_mut()
                .record_successful_post(SuccessfulPost {
                    repo: &reference.repo,
                    pr: number,
                    head_sha: head,
                    summary_comment_id: &posted.summary_id,
                    run_id: &id,
                    findings: &[],
                    static_pending: false,
                    summary_markdown: Some(&summary),
                    continuity: Default::default(),
                    finish: FinishRun {
                        status: RunStatus::Refused,
                        ..FinishRun::default()
                    },
                })?;
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = self.state.borrow_mut().abort_run(
                &id,
                FinishRun {
                    status: RunStatus::Aborted,
                    ..FinishRun::default()
                },
            );
        }
        result
    }

    async fn commands(
        &self,
        repo: &Value,
        checkout: &Path,
        provider: &Gh,
        pr: &PullRequest,
        reference: &PrRef,
        diagnostics: &mut Vec<Diagnostic>,
    ) -> Result<(Option<RevuCommand>, bool), ProviderError> {
        let number = i64::try_from(reference.number)?;
        let login = provider.current_user().await?;
        let app = Some(login.as_str());
        let automated_fix = enabled(repo, "fix_agent") && enabled(repo, "post");
        self.recover_fixes(provider, reference).await?;
        self.reconcile_poll_claims(reference, number, Utc::now())?;
        if let Err(error) = self.recover_replies(provider, reference, &login).await {
            log(
                diagnostics,
                &reference.repo,
                Some(reference.number),
                "review",
                error,
            );
        }
        let prior = self.state.borrow().get_pr_state(&reference.repo, number)?;
        let since = prior.as_ref().and_then(|row| row.commands_since.as_deref());
        let after = prior
            .as_ref()
            .and_then(|row| row.commands_after_id.as_deref());
        let comments = provider
            .list_issue_comments(
                reference,
                since.filter(|_| after.is_some()),
                Some(self.cancel),
            )
            .await?;
        if self.cancel.is_cancelled() {
            return Ok((None, false));
        }
        let mut history = Vec::new();
        for comment in comments {
            let Some(cursor) = Cursor::parse(&comment.updated_at, &comment.id) else {
                log(
                    diagnostics,
                    &reference.repo,
                    Some(reference.number),
                    "review",
                    format!("invalid issue comment ID: {}", comment.id),
                );
                continue;
            };
            history.push((cursor, comment));
        }
        history.sort_by(|(a, _), (b, _)| a.cmp(b));
        let at = stamp(Utc::now());
        let (Some(since), Some(after)) = (since, after) else {
            let zero = Cursor {
                at: "1970-01-01T00:00:00.000Z".into(),
                id: "0".into(),
            };
            let newest = history.last().map_or(&zero, |(cursor, _)| cursor);
            let highest = history
                .iter()
                .map(|(cursor, _)| cursor.id.as_str())
                .max_by(|a, b| compare_ids(a, b))
                .unwrap_or("0");
            self.state.borrow().initialize_command_cutoff(
                &reference.repo,
                number,
                newest.db(),
                highest,
                &at,
            )?;
            return Ok((None, false));
        };
        let stored_id = prior
            .as_ref()
            .and_then(|row| row.commands_since_id.as_deref());
        let persisted =
            Cursor::parse(since, stored_id.unwrap_or("0")).ok_or("invalid poll command cursor")?;
        let after = canonical_id(after).ok_or("invalid poll command cutoff")?;
        if stored_id.is_none() {
            self.state.borrow().advance_command_cursor(
                &reference.repo,
                number,
                persisted.db(),
                None,
                &at,
            )?;
        }
        let mut safe = &persisted;
        let mut permissions = HashMap::new();
        let teachers = names(repo, "teachers");
        let mut handled = (None, false);
        for (cursor, comment) in history
            .iter()
            .filter(|(cursor, _)| cursor > &persisted)
            .take(COMMENT_LIMIT)
        {
            if self.cancel.is_cancelled() {
                break;
            }
            if !compare_ids(&cursor.id, after).is_gt()
                || is_revu_authored(&comment.body, &comment.author.login, app)
            {
                safe = cursor;
                continue;
            }
            let Some(parsed) = parse_command(&comment.body) else {
                safe = cursor;
                continue;
            };
            let key = CommandKey {
                repo: &reference.repo,
                pr: number,
                comment_id: &comment.id,
            };
            if let Some(receipt) = self.state.borrow().command_receipt(key)? {
                if terminal_command(&receipt.status) {
                    safe = cursor;
                    continue;
                }
                // An active owner isn't evidence that the command was handled.
                handled = (Some(parsed.command), false);
                break;
            }
            let mut failure = None;
            let decision = preflight(
                &parsed,
                PermissionInput {
                    author: &comment.author.login,
                    permissions: &mut permissions,
                    provider,
                    reference,
                    on_failure: Some(&mut |text| failure = Some(text)),
                },
                CommandActor {
                    command: parsed.command,
                    association: Some(&comment.author_association),
                    is_self: false,
                    author_is_bot: comment.author.kind.eq_ignore_ascii_case("bot"),
                    performed_via_github_app: comment.performed_via_github_app.is_some(),
                    pr_author: &pr.author,
                    teachers: &teachers,
                },
                || !self.cancel.is_cancelled(),
                // The actual frozen route and fresh ledger are checked at effect dispatch.
                || true,
                automated_fix,
            )
            .await;
            if let Some(failure) = failure {
                handled = (Some(parsed.command), false);
                log(
                    diagnostics,
                    &reference.repo,
                    Some(reference.number),
                    "review",
                    failure,
                );
                break;
            }
            match decision {
                Admission::Lost => break,
                Admission::Untrusted => {
                    safe = cursor;
                    continue;
                }
                _ => {}
            }
            let token = new_run_id();
            let reservation = if matches!(
                parsed.command,
                RevuCommand::Review | RevuCommand::Ultrareview | RevuCommand::Fix
            ) {
                match self.reserve_review(reference, &token)? {
                    Some(lease) => Some(lease),
                    None => {
                        log(
                            diagnostics,
                            &reference.repo,
                            Some(reference.number),
                            "review",
                            "review lease unavailable; command deferred",
                        );
                        break;
                    }
                }
            } else {
                None
            };
            let at = stamp(Utc::now());
            let claimed = self.state.borrow_mut().claim_poll_command(
                PollClaim {
                    key,
                    command: &parsed,
                    actor: &comment.author.login,
                    head: &pr.info.head_sha,
                    created_at: &comment.created_at,
                    token: &token,
                },
                &at,
            )?;
            if !claimed {
                if self.command_is_terminal(key)? {
                    safe = cursor;
                    continue;
                }
                handled = (Some(parsed.command), false);
                break;
            }
            let command_cancel = self.cancel.child_token();
            let db = std::sync::Arc::new(Mutex::new(StateDb::open(self.path)?));
            let reservation = reservation.map(std::sync::Arc::new);
            let owns = {
                let db = db.clone();
                let reservation = reservation.clone();
                let cancel = command_cancel.clone();
                let (repo, pr, id, token) = (
                    key.repo.to_owned(),
                    key.pr,
                    key.comment_id.to_owned(),
                    token.clone(),
                );
                move || {
                    let key = CommandKey {
                        repo: &repo,
                        pr,
                        comment_id: &id,
                    };
                    let owned = !cancel.is_cancelled()
                        && reservation.as_deref().is_none_or(ReviewReservation::renew)
                        && db.lock().is_ok_and(|db| {
                            db.renew_poll_command(key, &token, &stamp(Utc::now()))
                                .unwrap_or(false)
                        });
                    if !owned {
                        cancel.cancel();
                    }
                    owned
                }
            };
            let began = std::sync::atomic::AtomicBool::new(false);
            let dispatch = |head: Option<&str>| {
                let succeeded = db.lock().is_ok_and(|mut db| {
                    db.dispatch_poll_command(key, &token, &stamp(Utc::now()), head, true)
                        .unwrap_or(false)
                });
                if succeeded {
                    began.store(true, std::sync::atomic::Ordering::Relaxed);
                }
                succeeded
            };
            let dispatched = || began.load(std::sync::atomic::Ordering::Relaxed);
            let spend = |exclude: Option<&str>| {
                let state = db.lock().map_err(|_| AdmissionError::Budget)?;
                daily_spend(&state, key.repo, Utc::now(), exclude)
            };
            let guards = CommandGuards {
                ownership: Some(&owns),
                dispatch: Some(&dispatch),
                runner_only_dispatch: false,
                dispatched: Some(&dispatched),
                spend: Some(&spend),
                daily_limit: self.settings.config["poll"]["max_daily_cost_usd"].as_f64(),
            };
            let record = |receipt: &_| {
                owns()
                    && db.lock().is_ok_and(|db| {
                        db.record_command_fix(key, &token, receipt, &stamp(Utc::now()))
                            .unwrap_or(false)
                    })
            };
            let publication = GithubPublication {
                gh: provider,
                owns: &owns,
                record: &record,
            };
            let pending = || {
                db.lock().is_ok_and(|db| db.connection().query_row(
                "SELECT fix_commit IS NOT NULL FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3",
                (key.repo, key.pr, key.comment_id), |r| r.get::<_,bool>(0)).unwrap_or(false))
            };
            let record_cost = |cost| {
                if let Ok(db) = db.lock() {
                    let _ = db.record_command_fix_cost(key, cost, &stamp(Utc::now()));
                }
            };
            let auto = automated_fix.then_some(AutomatedFix {
                publication: &publication,
                owns_write: std::sync::Arc::new(owns.clone()),
                created_at: &comment.created_at,
                pending: &pending,
                record_cost: &record_cost,
            });
            let tmp = env::temp_dir();
            let host = self.host(repo, checkout, provider, &tmp, &command_cancel);
            let execution = async {
                let expired = chrono::DateTime::parse_from_rfc3339(&comment.created_at)?
                    <= Utc::now() - chrono::Duration::days(1);
                if expired && matches!(decision, Admission::Ready(_)) {
                    return Ok(Some(CommandResult::text(
                        revu_engine::state::db::service::TerminalCommandStatus::Refused,
                        "This command has expired.",
                    )));
                }
                host.execute(
                    decision,
                    pr,
                    key.comment_id,
                    guards,
                    |ignored| {
                        Ok(self.state.borrow().set_command_ignored(
                            key,
                            &token,
                            ignored,
                            &stamp(Utc::now()),
                        )?)
                    },
                    auto,
                )
                .await
            };
            tokio::pin!(execution);
            let execution = loop {
                tokio::select! {
                    biased;
                    result = &mut execution => break result,
                    _ = tokio::time::sleep(Duration::from_secs(60)) => {
                        // Long reviews must not look like abandoned receipts to another poll.
                        // Let the runner unwind normally if it has lost ownership.
                        if !owns() {
                            command_cancel.cancel();
                            break execution.await;
                        }
                    }
                }
            };
            if !matches!(&execution, Ok(Some(_))) {
                let released = self.release_undispatched(key, &token);
                if execution.is_ok() {
                    released?;
                }
            }
            let Some(CommandResult {
                status,
                reply,
                run_id,
                posted,
                review_ran,
                awaiting_fix_recovery,
            }) = execution?
            else {
                handled = (Some(parsed.command), false);
                break;
            };
            if awaiting_fix_recovery {
                return Ok((Some(parsed.command), false));
            }
            if !owns()
                || !self.state.borrow().finish_poll_command(
                    key,
                    &token,
                    status,
                    &reply,
                    run_id.as_deref(),
                    posted,
                    &stamp(Utc::now()),
                )?
            {
                self.release_undispatched(key, &token)?;
                handled = (Some(parsed.command), false);
                break;
            }
            safe = cursor;
            handled = (Some(parsed.command), review_ran);
            if (!reply.is_empty() || posted)
                && let Err(error) = self.deliver(provider, key, &login).await
            {
                log(
                    diagnostics,
                    &reference.repo,
                    Some(reference.number),
                    "review",
                    error,
                );
            }
            break;
        }
        if safe > &persisted
            && !self.state.borrow().advance_command_cursor(
                &reference.repo,
                number,
                safe.db(),
                Some(persisted.db()),
                &stamp(Utc::now()),
            )?
        {
            let current = self.state.borrow().get_pr_state(&reference.repo, number)?;
            if current
                .and_then(|row| {
                    Cursor::parse(
                        row.commands_since.as_deref()?,
                        row.commands_since_id.as_deref()?,
                    )
                })
                .is_none_or(|current| current < *safe)
            {
                return Err(
                    "Command cursor CAS rejected; retry from the persisted watermark".into(),
                );
            }
        }
        Ok(handled)
    }

    #[allow(clippy::too_many_arguments)]
    fn command_is_terminal(&self, key: CommandKey<'_>) -> Result<bool, ProviderError> {
        Ok(self
            .state
            .borrow()
            .command_receipt(key)?
            .is_some_and(|receipt| terminal_command(&receipt.status)))
    }

    async fn recover_fixes(&self, provider: &Gh, reference: &PrRef) -> Result<(), ProviderError> {
        let db = Mutex::new(StateDb::open(self.path)?);
        let number = i64::try_from(reference.number)?;
        let fixes = db
            .lock()
            .map_err(|_| "fix recovery state unavailable")?
            .stale_prepared_fixes(&reference.repo, number, &stamp(Utc::now()))?;
        for fix in fixes {
            if self.cancel.is_cancelled() {
                break;
            }
            let key = CommandKey {
                repo: &reference.repo,
                pr: number,
                comment_id: &fix.comment_id,
            };
            let owner = new_run_id();
            if !db
                .lock()
                .map_err(|_| "fix recovery state unavailable")?
                .claim_fix_recovery(key, &fix, &owner, &stamp(Utc::now()))?
            {
                continue;
            }
            let _lease = FixRecoveryLease {
                db: &db,
                key,
                owner: &owner,
            };
            let owns = || {
                !self.cancel.is_cancelled()
                    && db.lock().is_ok_and(|db| {
                        db.owns_fix_recovery(key, &fix, &owner, &stamp(Utc::now()))
                            .unwrap_or(false)
                    })
            };
            let prepared = db
                .lock()
                .map_err(|_| "fix recovery state unavailable")?
                .prepare_fix_recovery(key, &fix, &owner, &stamp(Utc::now()))?;
            let Some(prepared) = prepared else {
                continue;
            };
            use revu_engine::state::db::service::TerminalCommandStatus::{Completed, Failed};
            let (status, reply) = if !prepared {
                (Failed, "Fix publication could not be completed.".into())
            } else {
                let host = GithubPublication {
                    gh: provider,
                    owns: &owns,
                    record: &|_| false,
                };
                match recover_fix_ref(&host, key.repo, &fix.publication, self.cancel).await {
                    Ok(_) => (
                        Completed,
                        format!(
                            "Fix published on branch {} at commit {}.",
                            fix.publication.branch, fix.publication.commit_sha
                        ),
                    ),
                    Err(
                        PublicationError::Refused(_)
                        | PublicationError::Provider(revu_engine::vcs::GhError::Failed(
                            "branch ref conflict",
                        )),
                    ) => (Failed, "Fix publication ref conflict.".into()),
                    Err(_) => {
                        if owns() {
                            db.lock()
                                .map_err(|_| "fix recovery state unavailable")?
                                .defer_fix_recovery(key, &fix, &owner, &stamp(Utc::now()))?;
                        }
                        continue;
                    }
                }
            };
            if owns() {
                db.lock()
                    .map_err(|_| "fix recovery state unavailable")?
                    .finish_fix_recovery(key, &fix, &owner, status, &reply, &stamp(Utc::now()))?;
            }
        }
        Ok(())
    }

    fn reconcile_poll_claims(
        &self,
        reference: &PrRef,
        number: i64,
        now: chrono::DateTime<Utc>,
    ) -> Result<(), ProviderError> {
        let state = self.state.borrow();
        let at = stamp(now);
        let cutoff = stamp(now - chrono::Duration::minutes(10));
        // Dispatched work may have produced effects. Never run it again.
        state.connection().execute(
            "UPDATE pr_commands SET status='failed',
                 reply='Command execution was interrupted; check the PR before retrying.',
                 reply_kind='text', claim_token=NULL, claimed_at=NULL,
                 delivery_started_at=?4, updated_at=?4
             WHERE repo=?1 AND pr=?2 AND execution_lane='poll' AND status='claimed'
                 AND claimed_at<?3 AND dispatched_at IS NOT NULL
                 AND (command!='fix' OR fix_branch IS NULL OR fix_commit IS NULL)
                 AND webhook_delivery_id IS NULL AND retirement_reason IS NULL AND stuck_at IS NULL",
            (&reference.repo, number, &cutoff, &at),
        )?;
        // An undispatched command returns to normal live-comment authorization.
        state.connection().execute(
            "DELETE FROM pr_commands WHERE repo=?1 AND pr=?2
                 AND execution_lane='poll' AND status='claimed' AND claimed_at<?3
                 AND dispatched_at IS NULL AND webhook_delivery_id IS NULL
                 AND retirement_reason IS NULL AND stuck_at IS NULL",
            (&reference.repo, number, &cutoff),
        )?;
        Ok(())
    }

    fn release_undispatched(&self, key: CommandKey<'_>, token: &str) -> Result<(), ProviderError> {
        self.state.borrow().connection().execute(
            "DELETE FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND claim_token=?4
                 AND execution_lane='poll' AND status='claimed' AND dispatched_at IS NULL
                 AND webhook_delivery_id IS NULL AND retirement_reason IS NULL AND stuck_at IS NULL",
            (key.repo, key.pr, key.comment_id, token),
        )?;
        Ok(())
    }

    async fn recover_replies(
        &self,
        provider: &Gh,
        reference: &PrRef,
        login: &str,
    ) -> Result<(), ProviderError> {
        let number = i64::try_from(reference.number)?;
        let state = Mutex::new(StateDb::open(self.path)?);
        let keys = state
            .lock()
            .map_err(|_| "delivery state unavailable")?
            .due_terminal_commands(&reference.repo, number, &stamp(Utc::now()))?;
        let ctx = DeliveryContext {
            state: &state,
            cancel: self.cancel,
            ownership: None,
        };
        let since = keys
            .iter()
            .filter_map(|row| {
                let at = chrono::DateTime::parse_from_rfc3339(row.attempted_at.as_deref()?).ok()?;
                Some(at.with_timezone(&Utc) - chrono::Duration::minutes(2))
            })
            .min()
            .map(stamp);
        let comments = if let Some(at) = since.as_deref() {
            provider
                .list_issue_comments(reference, Some(at), Some(self.cancel))
                .await
                .ok()
        } else {
            None
        };
        for row in keys {
            if self.cancel.is_cancelled() {
                break;
            }
            deliver_command(
                provider,
                login,
                &ctx,
                CommandKey {
                    repo: &reference.repo,
                    pr: number,
                    comment_id: &row.id,
                },
                row.attempted_at.as_deref().map(|attempt| ReplyHistory {
                    attempt,
                    comments: comments.as_deref(),
                }),
            )
            .await?;
        }
        Ok(())
    }

    async fn deliver(
        &self,
        provider: &Gh,
        key: CommandKey<'_>,
        login: &str,
    ) -> Result<(), ProviderError> {
        let state = Mutex::new(StateDb::open(self.path)?);
        Ok(deliver_command(
            provider,
            login,
            &DeliveryContext {
                state: &state,
                cancel: self.cancel,
                ownership: None,
            },
            key,
            None,
        )
        .await?)
    }
}

struct FixRecoveryLease<'a> {
    db: &'a Mutex<StateDb>,
    key: CommandKey<'a>,
    owner: &'a str,
}
impl Drop for FixRecoveryLease<'_> {
    fn drop(&mut self) {
        if let Ok(state) = self.db.lock() {
            let _ = state.release_command_effects(self.key, self.owner);
        }
    }
}

struct ReviewReservation {
    state: Mutex<StateDb>,
    name: String,
    owner: String,
}
impl ReviewReservation {
    fn renew(&self) -> bool {
        let at = stamp(Utc::now());
        self.state.lock().is_ok_and(|db| {
            db.renew_service_lease(&self.name, &self.owner, &at)
                .unwrap_or(false)
        })
    }
}
impl Drop for ReviewReservation {
    fn drop(&mut self) {
        if let Ok(state) = self.state.get_mut() {
            let _ = state.release_service_lease(&self.name, &self.owner);
        }
    }
}

fn terminal_command(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "refused")
}

fn names(repo: &Value, key: &str) -> HashSet<String> {
    repo[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(normalize_login)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::test_support::shell_fixture;
    use revu_core::{config::load_config, test_support::TestContext};
    use revu_engine::feedback::command_delivery::marked_command_reply;
    use revu_engine::vcs::PrInfo;
    use std::fs;

    const REPO: &str = "owner/repo";
    const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[tokio::test]
    async fn disabled_post_keeps_pending_summary_and_skips_refresh() {
        let ctx = TestContext::new().unwrap();
        let config_path = ctx.repo.join("config.toml");
        // A failing App identity lookup ends ordinary feedback without invoking models.
        fs::write(&config_path, "[github]\nauth = 'app'\napp_id = 1\n").unwrap();
        let config = load_config(
            Some(&config_path),
            Some(&ctx.home),
            Some(&ctx.xdg_config),
            &ctx.repo,
        )
        .unwrap();
        let settings = Configured {
            config,
            home: Some(ctx.home.clone()),
            cwd: ctx.repo.clone(),
            config_dir: ctx.xdg_config.clone(),
        };
        let gh = ctx.repo.join("gh");
        shell_fixture(
            &gh,
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"${0%/*}/calls\"\nexit 42\n",
        )
        .unwrap();
        let env = ChildEnv::new();
        let provider = Gh::new(gh, &env);
        let db = StateDb::open(&ctx.state).unwrap();
        db.connection().execute(
            "INSERT INTO prs(repo,number,last_reviewed_sha,last_polled_sha,summary_comment_id,summary_markdown,static_pending,updated_at)
             VALUES (?1,1,?2,?2,'77','<!-- revu:summary -->',1,'2026-01-01T00:00:00.000Z')",
            (REPO, HEAD),
        ).unwrap();
        let poll = Poll {
            settings: &settings,
            path: &ctx.state,
            env: &env,
            overrides: &ModelStats::new(),
            git: Git::new(&env),
            provider: Some(&provider),
            cancel: &CancellationToken::new(),
            state: RefCell::new(db),
            warnings: RefCell::new(HashSet::new()),
        };
        let pr = PullRequest {
            info: PrInfo {
                repo: REPO.into(),
                number: 1,
                head_sha: HEAD.into(),
                base_sha: "b".repeat(40),
                base_ref: "main".into(),
            },
            head_repo: Some(REPO.into()),
            head_ref: "feature".into(),
            author: "alice".into(),
            is_cross_repository: Some(false),
            is_draft: Some(false),
            state: Some("OPEN".into()),
        };
        let repo = serde_json::json!({"post":false,"static":[{"name":"lint","runner":"ci","source":"annotations","check":"lint"}]});
        let (mut lines, mut diagnostics) = (Vec::new(), Vec::new());
        Box::pin(poll.pr(
            &repo,
            &ctx.repo,
            &provider,
            &pr,
            &mut lines,
            &mut diagnostics,
        ))
        .await;
        assert_eq!(
            fs::read_to_string(ctx.repo.join("calls")).unwrap(),
            "api user --jq .login\n"
        );
        assert!(diagnostics.is_empty());
        let row = poll.state.borrow().get_pr_state(REPO, 1).unwrap().unwrap();
        assert_eq!(
            row.summary_markdown.as_deref(),
            Some("<!-- revu:summary -->")
        );
        assert!(row.static_pending);
    }

    #[tokio::test]
    async fn oversized_refusal_records_the_live_head_without_advancing_reviewed_head() {
        let ctx = TestContext::new().unwrap();
        let config_path = ctx.repo.join("config.toml");
        fs::write(&config_path, "").unwrap();
        let settings = Configured {
            config: load_config(
                Some(&config_path),
                Some(&ctx.home),
                Some(&ctx.xdg_config),
                &ctx.repo,
            )
            .unwrap(),
            home: Some(ctx.home.clone()),
            cwd: ctx.repo.clone(),
            config_dir: ctx.xdg_config.clone(),
        };
        let gh = ctx.repo.join("gh");
        shell_fixture(
            &gh,
            r#"#!/bin/sh
case "$*" in
    'api user --jq .login') printf '%s\n' 'revu[bot]' ;;
    'api repos/owner/repo/issues/1/comments --paginate --slurp') printf '%s\n' '[[]]' ;;
    'api repos/owner/repo/issues/1/comments --method POST --input -')
        /bin/cat > "${0%/*}/posted.json"
        printf '%s\n' '{"id":77}' ;;
    *) exit 42 ;;
esac
"#,
        )
        .unwrap();
        let env = ChildEnv::new();
        let provider = Gh::new(gh, &env);
        let db = StateDb::open(&ctx.state).unwrap();
        let old_head = "b".repeat(40);
        db.connection()
            .execute(
                "INSERT INTO prs(repo,number,last_reviewed_sha,updated_at)
                 VALUES (?1,1,?2,'2026-01-01T00:00:00.000Z')",
                (REPO, &old_head),
            )
            .unwrap();
        let poll = Poll {
            settings: &settings,
            path: &ctx.state,
            env: &env,
            overrides: &ModelStats::new(),
            git: Git::new(&env),
            provider: Some(&provider),
            cancel: &CancellationToken::new(),
            state: RefCell::new(db),
            warnings: RefCell::new(HashSet::new()),
        };
        let reference = PrRef {
            repo: REPO.into(),
            number: 1,
        };
        let refusal = serde_json::json!({"planned": 2, "max": 1});
        poll.oversized(&provider, &reference, HEAD, &refusal, &|| true)
            .await
            .unwrap();

        let state = poll.state.borrow();
        let row = state.get_pr_state(REPO, 1).unwrap().unwrap();
        assert_eq!(row.last_reviewed_sha.as_deref(), Some(old_head.as_str()));
        assert_eq!(row.summary_head_sha.as_deref(), Some(HEAD));
        assert_eq!(row.summary_comment_id.as_deref(), Some("77"));
        let posted: Value =
            serde_json::from_slice(&fs::read(ctx.repo.join("posted.json")).unwrap()).unwrap();
        assert_eq!(posted["body"].as_str(), row.summary_markdown.as_deref());
        let run = state
            .get_run(row.summary_run_id.as_deref().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(run.status, "refused");
    }

    fn command_for_test(id: u64, body: &str, at: &str) -> Value {
        serde_json::json!({
            "id": id, "body": body, "user": {"login":"alice", "type":"User"},
            "author_association": "NONE", "created_at": at, "updated_at": at,
        })
    }

    #[test]
    fn authorization_failure_keeps_command_for_the_next_poll() {
        let ctx = TestContext::new().unwrap();
        let now = Utc::now();
        let cutoff = stamp(now - chrono::Duration::minutes(2));
        let at = stamp(now - chrono::Duration::minutes(1));
        // An old comment edited after the watermark reaches durable dispatch
        // admission but cannot invoke the PR runner, even when authorized.
        let mut command =
            command_for_test(12, "@revu review", &stamp(now - chrono::Duration::days(2)));
        command["updated_at"] = serde_json::json!(&at);
        let reply = serde_json::json!({
            "id": 13, "body": "test reply", "user": {"login":"revu[bot]", "type":"Bot"},
            "author_association": "NONE", "created_at": &at, "updated_at": &at,
        });
        fs::write(
            ctx.repo.join("comments"),
            serde_json::json!([[command]]).to_string(),
        )
        .unwrap();
        fs::write(ctx.repo.join("reply"), reply.to_string()).unwrap();
        let gh = ctx.repo.join("gh");
        shell_fixture(
            &gh,
            r#"#!/bin/sh
set -eu
base=${0%/*}
printf '%s\n' "$*" >> "$base/calls"
case "$*" in
    'api user --jq .login') printf '%s\n' 'revu[bot]' ;;
    'api repos/owner/repo/collaborators/alice/permission')
        if [ ! -f "$base/permission-ready" ]; then
            printf '%s\n' 'temporarily unavailable' >&2
            exit 1
        fi
        printf '%s\n' '{"permission":"write"}' ;;
    'api --method GET repos/owner/repo/issues/1/comments '*since=*) /bin/cat "$base/comments" ;;
    'api repos/owner/repo/issues/1/comments --method POST --input -')
        /bin/cat > "$base/posted"
        /bin/cat "$base/reply" ;;
    'api --method GET repos/owner/repo/issues/comments/'*' content=confused') printf '[]\n' ;;
    'api repos/owner/repo/issues/comments/'*'/reactions --method POST --input -')
        /bin/cat >/dev/null
        printf '{"id":32}\n' ;;
    *) exit 41 ;;
esac
"#,
        )
        .unwrap();
        let config_path = ctx.repo.join("config.toml");
        fs::write(&config_path, "").unwrap();
        let settings = Configured {
            config: load_config(
                Some(&config_path),
                Some(&ctx.home),
                Some(&ctx.xdg_config),
                &ctx.repo,
            )
            .unwrap(),
            home: Some(ctx.home.clone()),
            cwd: ctx.repo.clone(),
            config_dir: ctx.xdg_config.clone(),
        };
        let env = ChildEnv::new();
        let provider = Gh::new(gh, &env);
        let cancel = CancellationToken::new();
        let overrides = ModelStats::new();
        let db = StateDb::open(&ctx.state).unwrap();
        db.initialize_command_cutoff(
            REPO,
            1,
            Cursor::parse(&cutoff, "11").unwrap().db(),
            "11",
            &cutoff,
        )
        .unwrap();
        let poll = Poll {
            settings: &settings,
            path: &ctx.state,
            env: &env,
            overrides: &overrides,
            git: Git::new(&env),
            provider: Some(&provider),
            cancel: &cancel,
            state: RefCell::new(db),
            warnings: RefCell::new(HashSet::new()),
        };
        let reference = PrRef {
            repo: REPO.into(),
            number: 1,
        };
        let pr = PullRequest {
            info: PrInfo {
                repo: REPO.into(),
                number: 1,
                head_sha: HEAD.into(),
                base_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into(),
                base_ref: "main".into(),
            },
            head_repo: Some(REPO.into()),
            head_ref: "feature".into(),
            author: "bob".into(),
            is_cross_repository: Some(false),
            is_draft: Some(false),
            state: Some("OPEN".into()),
        };
        let key = CommandKey {
            repo: REPO,
            pr: 1,
            comment_id: "12",
        };
        let cursor = || {
            poll.state
                .borrow()
                .get_pr_state(REPO, 1)
                .unwrap()
                .unwrap()
                .commands_since_id
        };
        let runtime = crate::cli::doctor::runtime().unwrap();
        let mut diagnostics = vec![];
        let repo = serde_json::json!({"post": true});
        let first = runtime
            .block_on(poll.commands(
                &repo,
                &ctx.repo,
                &provider,
                &pr,
                &reference,
                &mut diagnostics,
            ))
            .unwrap();
        assert_eq!(first, (Some(RevuCommand::Review), false));
        assert_eq!(cursor().as_deref(), Some("11"));
        assert!(poll.state.borrow().command_receipt(key).unwrap().is_none());
        assert!(!ctx.repo.join("posted").exists());
        assert!(
            diagnostics
                .iter()
                .any(|line| line.message.contains("permission check failed"))
        );

        fs::write(ctx.repo.join("permission-ready"), "").unwrap();
        let second = runtime
            .block_on(poll.commands(
                &repo,
                &ctx.repo,
                &provider,
                &pr,
                &reference,
                &mut diagnostics,
            ))
            .unwrap();
        assert_eq!(second, (Some(RevuCommand::Review), false));
        assert_eq!(cursor().as_deref(), Some("12"));
        let receipt = poll.state.borrow().command_receipt(key).unwrap().unwrap();
        assert_eq!(receipt.status, "refused");
        assert!(receipt.dispatched_at.is_none());
        assert!(receipt.reply_posted_at.is_some());
        let posted = fs::read_to_string(ctx.repo.join("posted")).unwrap();
        assert!(posted.contains("This command has expired."));
        assert!(posted.contains("<!-- revu:command-reply:12 -->"));
        let calls = fs::read_to_string(ctx.repo.join("calls")).unwrap();
        assert_eq!(
            calls.lines().filter(|c| c.contains("/permission")).count(),
            2
        );
        assert_eq!(
            calls
                .lines()
                .filter(|c| c.starts_with("api --method GET repos/owner/repo/issues/1/comments "))
                .count(),
            2,
            "first deliveries must not fetch comment history"
        );
        assert!(calls.contains("content=confused"));

        // Crash before dispatch: the next authorized poll reclaims the comment.
        // Crash after dispatch: settle the receipt, but do not run it again.
        let old = stamp(now - chrono::Duration::minutes(11));
        let created = stamp(now - chrono::Duration::minutes(12));
        let review = parse_command("@revu review").unwrap();
        {
            let mut db = poll.state.borrow_mut();
            for (id, token, claimed_at) in [
                ("14", "old-claim", old.as_str()),
                ("15", "active-claim", at.as_str()),
                ("16", "old-dispatch", old.as_str()),
            ] {
                let key = CommandKey {
                    comment_id: id,
                    ..key
                };
                assert!(
                    db.claim_poll_command(
                        PollClaim {
                            key,
                            command: &review,
                            actor: "alice",
                            head: HEAD,
                            created_at: &created,
                            token
                        },
                        claimed_at
                    )
                    .unwrap()
                );
                if id == "16" {
                    assert!(
                        db.dispatch_poll_command(key, token, claimed_at, Some(HEAD), true)
                            .unwrap()
                    );
                }
            }
        }
        poll.reconcile_poll_claims(&reference, 1, now).unwrap();
        let receipt = |id| {
            poll.state
                .borrow()
                .command_receipt(CommandKey {
                    comment_id: id,
                    ..key
                })
                .unwrap()
        };
        assert!(receipt("14").is_none());
        assert_eq!(receipt("15").unwrap().status, "claimed");
        let interrupted = receipt("16").unwrap();
        assert_eq!(interrupted.status, "failed");
        assert!(interrupted.dispatched_at.is_some());
        assert!(interrupted.reply.unwrap().contains("interrupted"));

        // Simulate a batch of ambiguous POSTs whose markers already exist remotely.
        let marked = |id, command_id| {
            serde_json::json!({
                "id": id, "body": marked_command_reply("Already posted", command_id).unwrap(),
                "user": {"login":"revu[bot]", "type":"Bot"}, "author_association":"NONE",
                "created_at": &at, "updated_at": &at,
            })
        };
        for id in ["16", "15"] {
            poll.state
                .borrow()
                .connection()
                .execute(
                    "UPDATE pr_commands SET status='failed', claim_token=NULL, claimed_at=NULL,
                     reply='Test reply', reply_kind='text', reply_attempted_at=?4
                 WHERE repo=?1 AND pr=?2 AND comment_id=?3",
                    (REPO, 1, id, &at),
                )
                .unwrap();
        }
        fs::write(
            ctx.repo.join("comments"),
            serde_json::json!([[marked(21, "15"), marked(22, "16")]]).to_string(),
        )
        .unwrap();
        fs::write(ctx.repo.join("calls"), "").unwrap();
        runtime
            .block_on(poll.recover_replies(&provider, &reference, "revu[bot]"))
            .unwrap();
        let calls = fs::read_to_string(ctx.repo.join("calls")).unwrap();
        assert_eq!(
            calls
                .lines()
                .filter(|c| c.starts_with("api --method GET repos/owner/repo/issues/1/comments "))
                .count(),
            1,
            "retry receipts share one history request"
        );
        assert!(calls.contains("since="));
        for id in ["15", "16"] {
            assert!(receipt(id).unwrap().reply_posted_at.is_some());
        }
    }

    #[test]
    fn runner_exit_status_never_turns_refusal_or_partial_into_success() {
        use revu_engine::{
            cli::pr::PrOutput,
            feedback::{command_host::review_execution, review_commands::ReviewExecution},
        };

        for (code, json, expected) in [
            (
                2,
                r#"{"stats":{"refusal":{"planned":4,"max":1}}}"#,
                "refused",
            ),
            (2, r#"{"status":"partial"}"#, "failed"),
            (1, "{}", "failed"),
            (0, "invalid JSON", "failed"),
            (0, r#"{"nothing_reviewed":true}"#, "no-post"),
            (0, r#"{"run":{"id":"run-1"}}"#, "posted"),
        ] {
            let output = PrOutput {
                stdout: json.into(),
                stderr: String::new(),
                code,
                posted: expected == "posted",
                run_id: "run-1".into(),
            };
            let actual = match review_execution(&output) {
                ReviewExecution::Refused => "refused",
                ReviewExecution::Failed => "failed",
                ReviewExecution::Completed { posted: false, .. } => "no-post",
                ReviewExecution::Completed { posted: true, .. } => "posted",
            };
            assert_eq!(actual, expected, "code={code} payload={json}");
        }
    }
}
