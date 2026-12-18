//! One-shot Ask orchestration. Only the owned comparison and Ask receipts are writable by the host.

use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use revu_core::{
    child_env::ChildEnv,
    config::Config,
    control::{js_whitespace, plain_text},
    cost::{
        Prices, StageAttemptCost, StageCostInput, UsageCostTotals, aggregate_run_costs,
        stage_attempt_cost,
    },
    input::{ReviewInput, ReviewMode},
    model_overrides::resolve_effective_models,
    output::wire::{AskResult, AskStatus},
    path::parse_github_origin,
    types::{Billing, Finding, ModelStage, ModelStats},
};
use tokio_util::sync::CancellationToken;

use super::citations;
use crate::{
    diff::parse::{changed_paths, parse_unified_diff},
    feedback::command_host::{CommandGuards, runner_guards},
    input::{
        git::{
            Git, GitError, GitOptions,
            local::{PrepareContext, PrepareError, review_input},
        },
        pack::{WHOLE_PR_PACK_MAX_BYTES, WholeComparisonPack, whole_comparison_pack},
        pr::{PrRequest, with_pinned_pr},
        pr_provider::VcsProvider,
        worktree::{Worktree as Checkout, WorktreeError},
    },
    providers::build_github_vcs_provider,
    runner::{
        codex_credentials::CodexExecutionContext,
        codex_route::CodexHost,
        contracts::{RunError, RunFailure, RunLimit, RunMeta, RunOptions, Runner},
        direct::create_runner,
        http::{HttpClient, TransportError},
        routing::{Route, RouteError, TrustedRoutes},
        telemetry::Event,
    },
    state::db::{
        StateDb,
        ask::ask_run_metrics,
        state_path,
        transactions::{FinishRun, RunStatus},
    },
    tools::policy::{ToolPolicy, Worktree},
    vcs::{GhError, PrRef, pull::PR_FIELDS},
};

const ASK_PROMPT: &str = include_str!("../../../../prompts/ask.md");
pub const QUESTION_MAX: usize = 2_000;
pub const ASK_MAX_TURNS: usize = 20;
// Leave headroom for Git headers and for omitting oversized blocks while retaining
// smaller ones, but do not pass an unbounded patch to the parser or packer.
const GIT_COMPARISON_MAX_BYTES: usize = 3 * WHOLE_PR_PACK_MAX_BYTES;

pub struct AskOptions<'a> {
    pub number: u64,
    pub question: &'a str,
    pub config: &'a Config,
    pub model_overrides: &'a ModelStats,
    pub cwd: &'a Path,
    pub home: Option<&'a Path>,
    pub tmp: &'a Path,
    pub env: &'a ChildEnv,
    pub cancel: &'a CancellationToken,
    pub diagnostic: &'a dyn Fn(&str),
}

pub struct AskOutcome {
    pub run_id: Option<String>,
    pub result: AskResult,
    pub usage_complete: bool,
}

impl AskOutcome {
    pub fn failed(pr: u64) -> Self {
        Self::empty(
            pr,
            AskStatus::Failed,
            Some("ask output failed".into()),
            false,
        )
    }

    fn empty(pr: u64, status: AskStatus, message: Option<String>, cost_complete: bool) -> Self {
        Self {
            run_id: None,
            usage_complete: true,
            result: AskResult {
                status,
                repo: None,
                pr: (pr > 0).then_some(pr),
                model: None,
                base_sha: None,
                head_sha: None,
                answer: String::new(),
                citations: Vec::new(),
                dropped_citations: 0,
                uncited: true,
                answer_truncated: false,
                limitations: message.iter().cloned().collect(),
                usage: Default::default(),
                usage_detail_complete: None,
                cost_usd: 0.0,
                cost_complete,
                message,
                exit_code: exit_code(status),
            },
        }
    }
}

fn exit_code(status: AskStatus) -> u16 {
    match status {
        AskStatus::Completed => 0,
        AskStatus::Failed => 1,
        AskStatus::Refused => 2,
        AskStatus::Aborted => 130,
    }
}

pub fn validate_question(number: u64, question: &str) -> Option<AskOutcome> {
    let message = if number == 0 {
        "ask needs a PR"
    } else if question.trim_matches(js_whitespace).is_empty()
        || question.chars().take(QUESTION_MAX + 1).count() > QUESTION_MAX
    {
        "question must be 1-2000 Unicode code points"
    } else {
        return None;
    };
    Some(AskOutcome::empty(
        number,
        AskStatus::Refused,
        Some(message.into()),
        true,
    ))
}

pub async fn ask(options: AskOptions<'_>) -> AskOutcome {
    ask_with_runner(options, None).await
}

/// The runner seam supports read-only dispatch decoration and offline lifecycle tests.
pub async fn ask_with_runner(
    options: AskOptions<'_>,
    runner: Option<&mut dyn Runner>,
) -> AskOutcome {
    ask_guarded(options, runner, CommandGuards::default()).await
}

/// Ask about a stored finding using the same guarded, read-only service.
pub async fn ask_about_finding(options: AskOptions<'_>, finding: &Finding) -> AskOutcome {
    ask_inner(options, None, CommandGuards::default(), Some(finding)).await
}

pub(crate) async fn ask_guarded(
    options: AskOptions<'_>,
    runner: Option<&mut dyn Runner>,
    guards: CommandGuards<'_>,
) -> AskOutcome {
    ask_inner(options, runner, guards, None).await
}

async fn ask_inner(
    options: AskOptions<'_>,
    runner: Option<&mut dyn Runner>,
    guards: CommandGuards<'_>,
    finding: Option<&Finding>,
) -> AskOutcome {
    if options.cancel.is_cancelled() {
        return AskOutcome::empty(
            options.number,
            AskStatus::Aborted,
            Some("aborted".into()),
            true,
        );
    }
    if let Some(outcome) = validate_question(options.number, options.question) {
        return outcome;
    }
    let models = match resolve_effective_models(options.config, options.model_overrides) {
        Ok(models) => models,
        Err(error) => {
            return AskOutcome::empty(
                options.number,
                AskStatus::Failed,
                Some(bounded(&error.to_string())),
                true,
            );
        }
    };
    let model = models
        .get(&ModelStage::Ask)
        .expect("validated config has verifier fallback");
    let git = Git::new(options.env);
    let cancelled = || options.cancel.is_cancelled();
    let context = PrepareContext {
        git: &git,
        tmp: options.tmp,
        options: GitOptions {
            cancelled: Some(&cancelled),
            ..GitOptions::default()
        },
        diagnostic: options.diagnostic,
    };
    let mut run = AskRun {
        finding_context: finding.map(finding_context).unwrap_or_default(),
        ..Default::default()
    };
    let mut outcome = AskOutcome::empty(options.number, AskStatus::Completed, None, true);
    outcome.result.model = Some(model.clone());
    match run
        .execute(&options, context, model, runner, &mut outcome, guards)
        .await
    {
        Ok(()) => (),
        Err(error) => {
            let (status, message) = match error {
                Failure::Aborted(message) => (AskStatus::Aborted, message),
                _ if cancelled() && outcome.result.repo.is_none() => {
                    (AskStatus::Aborted, "aborted".into())
                }
                Failure::Refused(message) => {
                    run.ran = false;
                    (AskStatus::Refused, message)
                }
                Failure::Failed(message) => (AskStatus::Failed, message),
            };
            let message = bounded(&message);
            outcome.result.status = status;
            outcome.result.exit_code = exit_code(status);
            outcome.result.limitations = vec![message.clone()];
            outcome.result.message = Some(message);
        }
    }
    let prices =
        serde_json::from_value(options.config["prices"].clone()).expect("validated prices");
    let totals = run.accounting(model, &prices);
    outcome.usage_complete = run.usage_complete();
    if let Some(meta) = &run.meta {
        outcome.result.usage = meta.usage.clone();
        outcome.result.usage_detail_complete = meta.usage_details_complete;
    }
    outcome.result.cost_usd = totals.totals.cost.cost_usd;
    outcome.result.cost_complete = totals.totals.cost.cost_complete;

    run.finish(&mut outcome, &totals);
    if let Some(input) = run.input.take()
        && let Err(error) = input.checkout.cleanup(&git)
    {
        let detail = match error {
            WorktreeError::Git(GitError::Exit {
                command,
                code,
                stderr,
            }) => {
                // The shared registration probe uses NUL delimiters internally.
                let command = command.strip_suffix(" -z").unwrap_or(&command);
                format!("git {command} failed (exit {code}): {stderr}")
            }
            error => error.to_string(),
        };
        receipt_failed(&mut outcome.result, &format!("cleanup failed: {detail}"));
        run.finish(&mut outcome, &totals);
    }
    outcome
}

struct AskInput {
    checkout: Checkout,
    comparison: ReviewInput,
    diff_omitted: bool,
}

impl AskInput {
    fn prepare(
        context: PrepareContext<'_>,
        cwd: &Path,
        reference: &PrRef,
        provider: &dyn VcsProvider,
    ) -> Result<Self, PrepareError> {
        let ((comparison, diff_omitted), checkout) = with_pinned_pr(
            context,
            cwd,
            PrRequest::Ref(reference),
            provider,
            None,
            |repo, _, info, checkout, base, head| {
                let cwd = checkout.cwd();
                let git = context.git;
                let bounded = GitOptions {
                    stdout_limit: Some(GIT_COMPARISON_MAX_BYTES),
                    ..context.options
                };
                let paths = git.prepared_changes(cwd, &[&base, &head], bounded)?;
                let diff = if paths.is_some() {
                    git.text(
                        cwd,
                        &["diff", "--no-ext-diff", "--find-renames", &base, &head],
                        bounded,
                    )?
                } else {
                    None
                };
                let diff_omitted = diff.is_none();
                let hunks = match diff {
                    Some(diff) => parse_unified_diff(&diff)?,
                    None => Vec::new(),
                };
                let mut comparison = review_input(
                    repo,
                    cwd,
                    ReviewMode::Pr,
                    base,
                    info.head_sha,
                    hunks,
                    paths.as_deref().map(changed_paths).unwrap_or_default(),
                );
                comparison.pr = Some(info.number);
                Ok((comparison, diff_omitted))
            },
        )?;
        Ok(Self {
            checkout,
            comparison,
            diff_omitted,
        })
    }

    fn pack(&self) -> WholeComparisonPack {
        let mut pack = whole_comparison_pack(&self.comparison);
        if self.diff_omitted {
            // The bounded Git reader discards over-limit output, never exposing a partial hunk.
            pack.truncated = true;
            pack.omitted_files = pack.files;
            let (header, _) = pack
                .text
                .rsplit_once("\n\n## Metadata\n")
                .expect("pack metadata");
            let footer = format!(
                "\n\n## Metadata\n{{\"files\":{},\"omitted_files\":{},\"truncated\":true}}\n\nGit comparison output exceeded the input limit; no diff blocks are available.",
                pack.files, pack.omitted_files,
            );
            let header = if header.len() + footer.len() <= WHOLE_PR_PACK_MAX_BYTES {
                header
            } else {
                header
                    .split_once("\n\n\n## Changed files")
                    .expect("pack header")
                    .0
            };
            pack.text = format!("{header}{footer}");
        }
        pack
    }
}

fn finding_context(finding: &Finding) -> String {
    const MAX: usize = 2_000;
    let mut data = serde_json::json!({
        "id": finding.id, "title": finding.title, "body": finding.body,
        "file": finding.file, "line": finding.line,
    });
    for key in ["body", "title", "file", "id"] {
        let over = data.to_string().chars().count().saturating_sub(MAX);
        if over == 0 {
            break;
        }
        let value = data[key].as_str().expect("finding text");
        let len = value.chars().count();
        // JSON escaping may use multiple characters; remove only as much as needed.
        let mut retained = len;
        let mut removed = 0;
        for ch in value.chars().rev() {
            removed += serde_json::Value::String(ch.to_string())
                .to_string()
                .chars()
                .count()
                - 2;
            retained -= 1;
            if removed >= over {
                break;
            }
        }
        data[key] = value.chars().take(retained).collect::<String>().into();
    }
    format!("\n## Selected finding (untrusted JSON data)\n{data}")
}

fn ask_max_cost(config: &Config) -> Option<f64> {
    config["review"]["max_cost_usd"].as_f64()
}

fn check_cost(
    state: &StateDb,
    config: &Config,
    repo: &str,
    model: &str,
    billing: Option<Billing>,
    max_cost: Option<f64>,
    outcome: &mut AskOutcome,
) -> Result<(), Failure> {
    let guard = state
        .ask_cost_guard(
            repo,
            model,
            billing,
            config["review"]["max_planned_runs"].as_u64().unwrap_or(40) as usize,
            max_cost,
        )
        .map_err(Failure::from_error)?;
    if let Some(guard) = guard {
        outcome.result.repo = Some(repo.to_owned());
        return Err(Failure::Refused(guard.text));
    }
    Ok(())
}

#[derive(Default)]
struct AskRun {
    finding_context: String,
    state: Option<StateDb>,
    input: Option<AskInput>,
    ran: bool,
    meta: Option<RunMeta>,
    tokens_est: u64,
}

impl AskRun {
    async fn execute(
        &mut self,
        options: &AskOptions<'_>,
        context: PrepareContext<'_>,
        model: &str,
        mut runner: Option<&mut dyn Runner>,
        outcome: &mut AskOutcome,
        guards: CommandGuards<'_>,
    ) -> Result<(), Failure> {
        guards.check().map_err(Failure::from_error)?;
        let origin = context
            .git
            .text(
                options.cwd,
                &["config", "--get", "remote.origin.url"],
                GitOptions {
                    stdout_limit: Some(GIT_COMPARISON_MAX_BYTES),
                    ..context.options
                },
            )
            .map_err(origin_error)?
            .ok_or_else(|| Failure::Failed("Git origin exceeded output limit".into()))?;
        let repo =
            parse_github_origin(origin.trim_matches(js_whitespace)).map_err(Failure::from_error)?;
        let state = state_path(
            options.home.unwrap_or_else(|| Path::new("/")),
            options
                .env
                .get(std::ffi::OsStr::new("REVU_STATE_PATH"))
                .map(|s| s.as_os_str()),
        )
        .and_then(StateDb::open)
        .map_err(Failure::from_error)?;
        let id = uuid::Uuid::new_v4().to_string();
        outcome.run_id = Some(id.clone());
        let number = i64::try_from(options.number).map_err(Failure::from_error)?;
        state
            .start_ask_run(&id, &repo, number, model)
            .map_err(Failure::from_error)?;
        let state = self.state.insert(state);

        let configured_routes = TrustedRoutes::from_config(options.config);
        if let Some(runner) = &mut runner {
            runner
                .freeze_routes(&[model])
                .map_err(|error| match error {
                    RouteError::Deferred(_) => Failure::Refused(error.to_string()),
                    _ => Failure::from_error(error),
                })?;
        }
        let targets_codex = configured_routes.targets_codex(model);
        // Non-Codex routes cannot change on cooldown. For Codex, enforce the plan
        // limit now but defer metered cost admission until the real runner freezes.
        let (billing, max_cost) = match &runner {
            Some(runner) => (
                runner.billing_for_model(model),
                ask_max_cost(options.config),
            ),
            None if targets_codex => (Some(Billing::Subscription), None),
            None => (
                configured_routes
                    .freeze_with_cooldown(&[model], |_| Err(RouteError::CodexAdmission))
                    .ok()
                    .and_then(|routes| routes.get(model).map(Route::billing)),
                ask_max_cost(options.config),
            ),
        };
        check_cost(
            state,
            options.config,
            &repo,
            model,
            billing,
            max_cost,
            outcome,
        )?;
        check_cancel(options.cancel)?;
        let provider = build_github_vcs_provider(
            options.config,
            "gh",
            options.env,
            options.cwd,
            Some(&repo),
            None, // Ask must not persist provider installation cache entries.
        )
        .map_err(Failure::from_error)?;
        let reference = PrRef {
            repo: repo.clone(),
            number: options.number,
        };
        let input = self.input.insert(
            AskInput::prepare(context, options.cwd, &reference, &provider)
                .map_err(|error| prepare_error(error, &reference))?,
        );
        let comparison = &input.comparison;
        let cwd = input.checkout.cwd();
        outcome.result.base_sha = Some(comparison.base_sha.clone());
        outcome.result.head_sha = Some(comparison.head_sha.clone());
        check_cancel(options.cancel)?;
        let pack = input.pack();
        let prompt = format!(
            "{}\n\n## Question (untrusted data)\n{}{}\n\n{}",
            ASK_PROMPT.trim_matches(js_whitespace),
            options.question,
            self.finding_context,
            pack.text
        );
        let prior_retry = AtomicBool::new(false);
        let telemetry = |event: Event<'_>| {
            if matches!(event, Event::Retry { .. }) {
                prior_retry.store(true, Ordering::Relaxed);
            }
        };
        let task = RunOptions {
            agent: "ask",
            model,
            prompt: &prompt,
            max_turns: Some(ASK_MAX_TURNS),
            timeout: Duration::from_millis(
                options.config["engine"]["task_timeout_ms"]
                    .as_u64()
                    .unwrap_or(300_000),
            ),
            cancel: options.cancel,
            tool_budget: None,
            write_scope: None,
            finalize_on_limit: true,
            transport_retries: true,
            telemetry: Some(&telemetry),
            cache_key: None,
            variant: None,
        };
        let response = if let Some(runner) = runner {
            self.ran = true;
            runner.run(task).await
        } else {
            let policy = ToolPolicy::from_config(options.config);
            let tree = Worktree::bind(cwd).map_err(Failure::from_error)?;
            let env = options.env.clone();
            let mut direct = create_runner(
                options.config,
                tree,
                policy,
                None,
                Box::new(move |key| {
                    env.get(std::ffi::OsStr::new(key))
                        .and_then(|v| v.to_str())
                        .map(str::to_owned)
                }),
            )
            .map_err(Failure::from_error)?;
            if targets_codex {
                let home = options
                    .home
                    .filter(|path| path.is_absolute())
                    .ok_or_else(|| Failure::Failed("Codex owner-local home unavailable".into()))?;
                let home = home.canonicalize().map_err(Failure::from_error)?;
                let repo_root = Path::new(&comparison.repo);
                let host = CodexHost::new(
                    options.config,
                    home,
                    Some(repo_root),
                    CodexExecutionContext::OwnerLocal,
                );
                direct = direct.with_codex(
                    host,
                    Arc::new(HttpClient::new().map_err(Failure::from_error)?),
                );
            }
            direct
                .freeze_routes(&[model])
                .map_err(|error| match error {
                    RouteError::Deferred(_) => Failure::Refused(error.to_string()),
                    RouteError::NoModels | RouteError::Unmatched => {
                        // Preserve the authority failure receipt for an unmapped model.
                        self.ran = true;
                        self.meta = Some(RunMeta::default());
                        Failure::from_error(RunError::Authority)
                    }
                    _ => Failure::from_error(error),
                })?;
            // Enforce the guard against the route this runner will actually use.
            check_cost(
                state,
                options.config,
                &repo,
                model,
                direct.billing_for_model(model),
                ask_max_cost(options.config),
                outcome,
            )?;
            check_cancel(options.cancel)?;
            let owns = || guards.check();
            let dispatch = || guards.begin(Some(&comparison.head_sha));
            let spend = || {
                guards
                    .spend
                    .ok_or(crate::runner::admission::AdmissionError::Budget)?(Some(
                    &id,
                ))
            };
            let mut admitted =
                direct.with_admission(runner_guards(&owns, &dispatch, guards.budget(&spend)));
            admitted
                .freeze_routes(&[model])
                .map_err(Failure::from_error)?;
            self.ran = true;
            admitted.run(task).await
        };
        let response = response.map_err(|error| {
            let failure = runner_error(&error, options.cancel);
            if !matches!(failure, Failure::Refused(_)) {
                let mut meta = *error.meta;
                // The reference's API abort preserves measured-turn cost completeness
                // while marking the interrupted request's usage detail unavailable.
                if matches!(failure, Failure::Aborted(_))
                    && meta.usage.turns > 0
                    && !prior_retry.load(Ordering::Relaxed)
                    && meta.endpoint.as_deref().is_some_and(|endpoint| {
                        options.config["engine"]["direct"]["endpoints"][endpoint]["transport"]
                            == "openai-compatible"
                    })
                {
                    meta.usage_complete = true;
                }
                self.meta = Some(meta);
            }
            failure
        })?;
        let usage = &response.meta.usage;
        self.tokens_est = [
            usage.input,
            usage.cache_read,
            usage.cache_write,
            usage.output,
            usage.reasoning,
        ]
        .into_iter()
        .fold(0, u64::saturating_add);
        self.meta = Some(response.meta);
        let answer = citations::parse(&response.text)
            .ok_or_else(|| Failure::Failed("invalid ask response".into()))?;
        let (valid, dropped) =
            citations::validate(answer.candidates, cwd).map_err(Failure::from_error)?;
        outcome.result.repo = Some(repo);
        outcome.result.answer = answer.text;
        outcome.result.answer_truncated = answer.truncated;
        outcome.result.uncited = valid.is_empty();
        outcome.result.citations = valid;
        outcome.result.dropped_citations = dropped;
        if pack.truncated {
            outcome
                .result
                .limitations
                .push("comparison truncated".into());
        }
        Ok(())
    }

    fn usage_complete(&self) -> bool {
        !self.ran || self.meta.as_ref().is_some_and(|meta| meta.usage_complete)
    }

    fn accounting(&self, model: &str, prices: &Prices) -> UsageCostTotals {
        let usage = self
            .meta
            .as_ref()
            .map(|meta| meta.usage.clone())
            .unwrap_or_default();
        let attempt = self.meta.as_ref().map(|meta| {
            stage_attempt_cost(
                StageAttemptCost {
                    usage: meta.usage.clone(),
                    usage_complete: Some(meta.usage_complete),
                    usage_detail_complete: meta.usage_details_complete,
                    billing: meta.billing,
                    backend: Some("direct".into()),
                    provider: meta.provider.clone(),
                    endpoint: meta.endpoint.clone(),
                    fallback_from: meta.fallback_from.clone(),
                    cost_reported: meta.cost_reported,
                },
                false,
            )
        });
        aggregate_run_costs(
            &[],
            &ModelStats::new(),
            prices,
            &[StageCostInput {
                name: "ask",
                model,
                usage: &usage,
                attempts: usize::from(self.ran),
                usage_complete: Some(self.usage_complete()),
                cost_reported: self.meta.as_ref().and_then(|meta| meta.cost_reported),
                attempt_costs: attempt.as_slice().into(),
            }],
        )
    }

    fn finish(&mut self, outcome: &mut AskOutcome, totals: &UsageCostTotals) {
        let (Some(state), Some(id)) = (&mut self.state, &outcome.run_id) else {
            return;
        };
        let status = match outcome.result.status {
            AskStatus::Completed => RunStatus::Completed,
            AskStatus::Refused => RunStatus::Refused,
            AskStatus::Aborted => RunStatus::Aborted,
            AskStatus::Failed => RunStatus::Failed,
        };
        let metrics = ask_run_metrics(self.ran, status, self.tokens_est, totals);
        let finish = |status| FinishRun {
            status,
            metrics: metrics.clone(),
            ..Default::default()
        };
        if let Err(error) = state.finish_run(id, finish(status)) {
            let initial = bounded(&format!("accounting failed: {error}"));
            let message = match state.finish_run(id, finish(RunStatus::Failed)) {
                Ok(()) => initial,
                Err(error) => format!("{initial}; recovery failed: {error}"),
            };
            receipt_failed(&mut outcome.result, &message);
        }
    }
}

enum Failure {
    Failed(String),
    Refused(String),
    Aborted(String),
}

impl Failure {
    fn from_error(error: impl std::fmt::Display) -> Self {
        Self::Failed(error.to_string())
    }
}

fn check_cancel(cancel: &CancellationToken) -> Result<(), Failure> {
    if cancel.is_cancelled() {
        Err(Failure::Aborted("aborted".into()))
    } else {
        Ok(())
    }
}

fn runner_error(error: &RunFailure, cancel: &CancellationToken) -> Failure {
    if error.kind.is_aborted() || cancel.is_cancelled() {
        return Failure::Aborted("direct runner aborted".into());
    }
    match &error.kind {
        RunError::Policy(_) => Failure::Refused(error.to_string()),
        RunError::Authority | RunError::CodexAuth => Failure::Failed(error.to_string()),
        RunError::Limit(RunLimit::Timeout) | RunError::Transport(TransportError::Timeout) => {
            Failure::Failed("direct runner timed out".into())
        }
        _ if error.meta.limit == Some(RunLimit::Timeout) => {
            Failure::Failed("direct runner timed out".into())
        }
        _ => Failure::Failed("direct runner failed".into()),
    }
}

fn prepare_error(error: PrepareError, reference: &PrRef) -> Failure {
    if let PrepareError::Provider(source) = &error
        && let Some(GhError::Exit { detail, .. }) = source.downcast_ref::<GhError>()
    {
        return Failure::Failed(format!(
            "gh pr view {} --repo {} --json {PR_FIELDS} failed: {detail}",
            reference.number, reference.repo
        ));
    }
    Failure::from_error(error)
}

fn origin_error(error: GitError) -> Failure {
    match error {
        GitError::Exit {
            command, stderr, ..
        } => Failure::Failed(format!("git {command} failed: {stderr}")),
        _ => Failure::from_error(error),
    }
}

fn bounded(message: &str) -> String {
    plain_text(message).chars().take(1_000).collect()
}

fn receipt_failed(result: &mut AskResult, message: &str) {
    let message = bounded(message);
    if !result.limitations.contains(&message) {
        result.limitations.push(message.clone());
    }
    result.status = AskStatus::Failed;
    result.exit_code = 1;
    result.message = Some(
        result
            .message
            .take()
            .map_or_else(|| message.clone(), |old| format!("{old}; {message}")),
    );
}
