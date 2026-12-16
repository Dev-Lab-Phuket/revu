//! Pull request review orchestration shared by PR callers.

mod publication;

use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::Path,
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use revu_core::{
    config::{Config, resolve_repo_runtime_config},
    cost::{Prices, UsageCostTotals, aggregate_run_costs, real_spend_cost},
    cost_guard::{CostGuardInput, select_cost_guard},
    model_overrides::{model_for_reviewer, resolve_effective_models},
    output::wire::OutputFormat,
    path::parse_github_origin,
    profile::{ResolveProfileInput, ReviewScope, resolve_profile},
    runner::RunUsage,
    types::{
        EffectiveProfile, Finding, ModelStage, ModelStats, ReviewInput, Reviewer, ReviewerSamples,
        ReviewerSkippedStats, TaskCounts,
    },
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::{
        local_cache::{
            CachedReviewError, PersistLocalCache, PrepareLocalCache, build_cache_for_runner,
            merge_findings, persist_cache_for_runner, prepare_cache_for_runner, run_cached_reviews,
            verify_cached_reviews,
        },
        local_cache_fresh::BuildFreshCacheGroups,
        local_repo::local_review_root,
        pull_input::PullInput,
    },
    input::{
        chunk::{ChunkLimits, ChunkOptions, chunk_review_input},
        git::{
            Git, GitOptions,
            local::{PrepareContext, required},
        },
        pack::InputPackContext,
        pr::{PrRequest, PrScope, PreparePrOptions, PreparedPrInput},
        selection::{SelectionOptions, TrivialReason, detect_trivial_change, select_review_input},
    },
    output::{
        approval::{
            ApprovalDecision, ApprovalMode, ApprovalReason, ApprovalResult, ApprovalRunStatus,
            decide_approval,
        },
        debug_artifacts::{ApplicationPrompt, DebugArtifactSink},
        documentation::documentation_output,
        fix_prompt::{FixPromptInput, render_fix_prompt},
        protocol::{
            CompletionStatus, FinalJsonOutput, JsonEventSink, OutputPlan, OutputProfile, OutputRun,
            OutputRunMode, write_final_json,
        },
        report::render_verifier_uncertainty,
        summary::{
            PrSummaryInput, ProfileOptions, RecallSummary, ScopeOptions, SinceLastReview,
            StageFailure, StaticContext,
        },
    },
    providers::build_github_vcs_provider,
    rules::coderabbit::{MatchRulesOptions, match_rules_with_diagnostics},
    runner::{
        admission::AdmissionGuards, contracts::Runner, decision::DecisionCancellation,
        direct::create_runner,
    },
    stages::{
        accounting::StageAccounting,
        equivalence::EquivalenceRunOptions,
        filter::{FilterInput, location_key},
        finding_equivalence::{
            Contributor, EquivalenceExecution, coordinate_finding_equivalence,
            fresh_equivalence_eligibility,
        },
        fixcheck::{self, FixCheckInput, Status as FixStatus},
        review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, plan_review_tasks,
        },
        risk::run_risk_stage,
        r#static::{
            StaticStageOptions, StaticToolConfig, has_failed_builtin, project_static_checks,
            run_static_stage,
        },
        verify::{VerifyMemoContext, VerifyOptions},
        walkthrough::run_comparison_walkthrough,
    },
    state::{
        StateDb,
        db::transactions::{FinishRun, RunMetrics, RunStatus, StartRun},
    },
    tools::policy::{ToolPolicy, Worktree},
    vcs::{Gh, PrRef},
};

const TIMEOUT: Duration = Duration::from_secs(300);
const ABORTED: &str = "aborted";
type Error = Box<dyn std::error::Error>;
type Result<T> = std::result::Result<T, Error>;
type Events<'a> = JsonEventSink<'a, Box<dyn Write + 'a>, fn() -> String, Box<dyn FnMut(&str) + 'a>>;

pub struct PrOptions<'a> {
    pub config: &'a Config,
    pub root: &'a Path,
    pub state_path: &'a Path,
    pub tmp: &'a Path,
    pub number: u64,
    pub profile: Option<&'a str>,
    pub prompt: Option<&'a str>,
    pub overrides: &'a ModelStats,
    pub format: OutputFormat,
    pub dry_run: bool,
    pub post: bool,
    pub full: bool,
    pub fresh: bool,
    pub no_cache: bool,
    pub force: bool,
    pub quiet: bool,
    pub fix_prompt: bool,
    pub debug_artifacts: bool,
    pub cancel: &'a CancellationToken,
    pub abort_reason: Option<&'a std::sync::OnceLock<&'static str>>,
}

pub struct PrOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: u8,
}

pub async fn run_pr(options: PrOptions<'_>) -> Result<PrOutput> {
    let mut stream = Vec::new();
    let mut result = run_pr_with_events(options, &mut stream).await?;
    if !stream.is_empty() {
        result.stdout = String::from_utf8(stream)?;
    }
    Ok(result)
}

pub async fn run_pr_with_events(options: PrOptions<'_>, stream: impl Write) -> Result<PrOutput> {
    let number = i64::try_from(options.number)
        .ok()
        .filter(|pr| *pr > 0)
        .ok_or("PR number must be a positive integer")?;
    if options.fix_prompt && !options.dry_run {
        return Err("pr --fix-prompt requires --dry-run".into());
    }
    let env = std::env::vars_os().collect();
    let git = Git::new(&env);
    let cancelled = || options.cancel.is_cancelled();
    let git_options = GitOptions {
        cancelled: Some(&cancelled),
        timeout: Some(Duration::from_secs(30)),
        ..Default::default()
    };
    let origin = required(git.text(
        options.root,
        &["config", "--get", "remote.origin.url"],
        git_options,
    )?)?;
    let repo = parse_github_origin(origin.trim_end())?;
    let reference = PrRef {
        repo,
        number: options.number,
    };
    let root = local_review_root(&git, options.root, git_options)?;
    let configured = options.config["repos"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| {
            entry["path"]
                .as_str()
                .is_some_and(|path| Path::new(path) == options.root)
        });
    let (repository, diagnostics) =
        resolve_repo_runtime_config(options.config, configured, options.root)?;
    let output = RefCell::new(String::new());
    let warn = |message: &str| {
        let mut output = output.borrow_mut();
        output.push_str(message);
        output.push('\n');
    };
    if options.format == OutputFormat::Text {
        for diagnostic in diagnostics {
            warn(&diagnostic);
        }
    }
    let mut state = StateDb::open(options.state_path)?;
    let events_state = StateDb::open(options.state_path)?;
    let id = uuid::Uuid::new_v4().to_string();
    state.start_run(StartRun {
        id: &id,
        repo: &reference.repo,
        pr: Some(number),
        mode: "pr",
        started_at: None,
        pid: Some(i64::from(std::process::id())),
        metrics: Default::default(),
    })?;
    let mut events: Events<'_> = JsonEventSink::for_format(
        options.format,
        &id,
        now as fn() -> String,
        Box::new(stream),
        Box::new(warn),
    );
    events.attach_state(&events_state);
    let mut started = false;
    let mut measured = Accounting::default();
    let mut stdout = Vec::new();
    let result = async {
        let app_state = if options.config["github"]["auth"] == "app" {
            Some(std::sync::Arc::new(std::sync::Mutex::new(StateDb::open(
                options.state_path,
            )?)))
        } else {
            None
        };
        let provider = build_github_vcs_provider(
            options.config,
            "gh",
            &env,
            &root,
            Some(&reference.repo),
            app_state,
        )?;
        let prior = state.get_pr_state(&reference.repo, number)?;
        let profile = profile_for(&options, repository.as_ref(), None)?;
        let review_ignore = strings(&options.config["review"]["ignore"]);
        let repo_ignore = strings(&repository.as_ref().unwrap_or(&Value::Null)["ignore"]);
        let full_hunks = strings(&repository.as_ref().unwrap_or(&Value::Null)["full_hunks"]);
        let selection = || SelectionOptions {
            review_ignore: options.config["review"]["ignore"]
                .is_array()
                .then_some(review_ignore.as_slice()),
            repo_ignore: &repo_ignore,
            full_hunks: &full_hunks,
        };
        let context = PrepareContext {
            git: &git,
            tmp: options.tmp,
            options: git_options,
            diagnostic: &warn,
        };
        let prepare = PreparePrOptions {
            full: options.full,
            fresh: options.fresh,
            requested_profile: Some(&profile.name),
            selection_options: selection(),
            ..Default::default()
        };
        let input = if let Some(prior) = &prior {
            PullInput::new(&provider).prepare_review(context, &root, &reference, prepare, prior)?
        } else {
            PullInput::new(&provider).prepare(
                context,
                &root,
                PrRequest::Ref(&reference),
                &prepare,
            )?
        };
        let selected = select_review_input(&git, &input.prepared.input, selection());
        let result = review_pinned(
            &options,
            &id,
            &git,
            &provider,
            &mut state,
            &input,
            selected,
            repository.as_ref(),
            prior.as_ref(),
            &mut events,
            &mut started,
            &mut measured,
            &mut stdout,
            &warn,
        )
        .await;
        if let Err(error) = input.prepared.cleanup(&git) {
            warn(&format!("Worktree cleanup failed: {error}"));
        }
        result
    }
    .await;
    let code = match result {
        Ok(code) => code,
        Err(error) => {
            let aborted = cancelled();
            let message = if aborted {
                options
                    .abort_reason
                    .and_then(std::sync::OnceLock::get)
                    .copied()
                    .unwrap_or(ABORTED)
                    .to_owned()
            } else {
                error.to_string()
            };
            if !started && !aborted {
                started = events.emit(&json!({"type":"run.started","mode":"pr","repo":reference.repo,"profile":"unknown","reason":"unavailable","plan":empty_plan()})).is_ok();
            }
            if started {
                let mut stats = measured.stats(0);
                record_approval(
                    &mut stats,
                    approval_for(
                        &options,
                        if aborted {
                            ApprovalRunStatus::Aborted
                        } else {
                            ApprovalRunStatus::Failed
                        },
                        &[],
                    )
                    .as_ref(),
                );
                let mut failed = json!({"type":"run.failed","error":message,"stats":stats});
                if aborted {
                    failed["status"] = json!("aborted");
                }
                if let Err(error) = events.emit(&failed) {
                    warn(&format!("Failed to emit terminal event: {error}"));
                }
            }
            let finish = FinishRun {
                status: if aborted {
                    RunStatus::Aborted
                } else {
                    RunStatus::Failed
                },
                metrics: measured.metrics(0, None),
                ..Default::default()
            };
            let result = state.get_run(&id).and_then(|run| {
                if !run.is_some_and(|run| run.status == "running") {
                    return Ok(());
                }
                if aborted {
                    state.abort_run(&id, finish)
                } else {
                    state.finish_run(&id, finish)
                }
            });
            if let Err(error) = result {
                warn(&format!("Failed to finish run: {error}"));
            }
            warn(if aborted { ABORTED } else { &message });
            1
        }
    };
    drop(events);
    Ok(PrOutput {
        stdout: String::from_utf8(stdout)?,
        stderr: output.into_inner(),
        code,
    })
}

#[allow(clippy::too_many_arguments)]
async fn review_pinned(
    options: &PrOptions<'_>,
    id: &str,
    git: &Git,
    provider: &Gh,
    state: &mut StateDb,
    pinned: &PreparedPrInput,
    selected: crate::input::selection::SelectionResult,
    repository: Option<&Value>,
    prior: Option<&crate::state::db::transactions::PrState>,
    events: &mut Events<'_>,
    started: &mut bool,
    measured: &mut Accounting,
    stdout: &mut Vec<u8>,
    warn: &dyn Fn(&str),
) -> Result<u8> {
    let repo = &pinned.reference.repo;
    let input = &selected.input;
    let raw = &pinned.prepared.input;
    let no_op = pinned.scope == PrScope::Incremental && input.hunks.is_empty();
    let profile = profile_for(options, repository, (!no_op).then_some((raw, input)))?;
    if no_op {
        let plan = empty_plan();
        start(events, started, pinned, &profile, &plan)?;
        let reason = if pinned.scope_reason == "unchanged rewrite"
            || prior.and_then(|p| p.last_reviewed_sha.as_deref()) == Some(&input.head_sha)
        {
            "nothing reviewed: head unchanged since last review; use --full to review again"
        } else {
            "nothing reviewed: no reviewable changes in scope; use --full to review again"
        };
        state.finish_run(
            id,
            FinishRun {
                status: RunStatus::Completed,
                metrics: measured.metrics(0, Some(&profile.name)),
                ..Default::default()
            },
        )?;
        let mut stats = measured.stats(0);
        stats["skipped_reason"] = json!(reason);
        stats["chunks_reused"] = json!(0);
        record_approval(
            &mut stats,
            approval_for(options, ApprovalRunStatus::Completed, &[]).as_ref(),
        );
        if options.format == OutputFormat::Text {
            warn(reason);
        }
        final_json(
            options,
            stdout,
            id,
            pinned,
            &profile,
            plan,
            Vec::new(),
            &stats,
            0,
            true,
            false,
        )?;
        events.emit(&json!({"type":"run.skipped","reason":reason}))?;
        events.emit(&json!({"type":"run.completed","stats":stats,"exit_code":0,"reviewed_files":0,"nothing_reviewed":true}))?;
        return Ok(0);
    }
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    let trivial = detect_trivial_change(git, raw, None);
    let skipped = trivial
        .reason
        .filter(|_| !options.force)
        .map(|reason| match reason {
            TrivialReason::WhitespaceOnly => "whitespace-only",
            TrivialReason::DependencyVersionOnly => "dependency-version-only",
        });
    let review_cfg = &options.config["review"];
    let repo_cfg = repository.unwrap_or(&Value::Null);
    let rules = match_rules_with_diagnostics(
        git,
        pinned.prepared.cwd(),
        &input.changed_files,
        review_cfg["doc_inline_tokens"].as_u64().unwrap_or(4_000) as usize,
        MatchRulesOptions {
            base_sha: Some(&input.base_sha),
            agents_md_rules: review_cfg["agents_md_rules"].as_bool(),
        },
    )?;
    let risk = trivial.reason.is_none().then(|| {
        run_risk_stage(
            input,
            &crate::context::GitContextProvider::default(),
            Some(&selected.classifications),
        )
    });
    let recall = if options.config["hindsight"]["enabled"]
        .as_bool()
        .unwrap_or(true)
    {
        let queries = crate::stages::recall::build_recall_queries(
            input,
            rules
                .rules
                .values()
                .flatten()
                .map(|rule| rule.rule_id.as_str()),
        );
        let mut recall = match crate::providers::hindsight_client(options.config, repo, None, None)
        {
            Ok((_, _)) if queries.is_empty() => crate::memory::provider::unavailable_recall(),
            Ok((client, dev_unavailable)) => {
                let mut result = tokio::select! {
                    biased;
                    _ = options.cancel.cancelled() => return Err(ABORTED.into()),
                    result = client.recall(&queries, 5) => result,
                };
                if dev_unavailable {
                    result
                        .notes
                        .insert(0, "dev recall unavailable: no authoritative bank id".into());
                }
                result
            }
            Err(error) => crate::memory::hindsight::RecallResult {
                status: crate::memory::hindsight::HindsightStatus::Unavailable,
                hits: vec![],
                notes: vec![format!("memory unavailable: {error}")],
            },
        };
        recall.hits = crate::providers::build_tui_hit_filter(Some(state))(repo, recall.hits);
        Some(recall)
    } else {
        None
    };
    let classifications: BTreeMap<_, _> = selected
        .classifications
        .iter()
        .map(|(file, kind)| {
            (
                file.clone(),
                serde_json::to_value(kind)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_owned(),
            )
        })
        .collect();
    let mut chunks = chunk_review_input(
        input,
        &rules.rules,
        ChunkLimits {
            max_files: profile.chunk_max_files as usize,
            max_diff_lines: profile.chunk_max_lines as usize,
        },
        ChunkOptions {
            target_base_sha: Some(&pinned.target_base_sha),
            ..Default::default()
        },
    );
    if skipped.is_some() {
        chunks.clear();
    }
    let models = resolve_effective_models(options.config, options.overrides)?;
    let prices: Prices =
        serde_json::from_value(options.config["prices"].clone()).unwrap_or_default();
    let reviewers: Vec<_> = profile
        .reviewers
        .iter()
        .filter_map(|&reviewer| {
            let stage = match reviewer {
                Reviewer::Correctness => ModelStage::Correctness,
                Reviewer::Guidelines => ModelStage::Guidelines,
                Reviewer::Security => ModelStage::Security,
                Reviewer::Maintainability => ModelStage::Maintainability,
            };
            Some(ReviewConfig {
                reviewer,
                model: model_for_reviewer(
                    stage,
                    &models,
                    Some(profile.correctness_model),
                    options.overrides,
                )?,
                effort: serde_json::from_value(
                    review_cfg["reviewer_effort"][enum_label(reviewer)].clone(),
                )
                .ok(),
                required: reviewer == Reviewer::Correctness,
                timeout: None,
                max_turns: profile
                    .max_turns
                    .as_ref()
                    .and_then(|turns| turns.get(&reviewer))
                    .map(|&n| n as usize),
            })
        })
        .collect();
    let routing = ReviewRouting {
        rules: rules.rules.clone(),
        ..Default::default()
    };
    let cancellation = DecisionCancellation::default();
    let planned = plan_review_tasks(&ReviewPlanInput {
        chunks: &chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: profile
            .review_tests
            .unwrap_or(revu_core::types::ReviewTestsPolicy::Cheap),
        correctness_tests_model: &models[&ModelStage::CorrectnessTests],
        security_lens: review_cfg["security_mode"] == "lens",
        learnings: &[],
        documentation: None,
        docs_contract: None,
        custom_agents: &[],
        custom_reviewer: None,
        decisions: None,
        cancellation: &cancellation,
    })
    .await;
    let verifier = &models[&ModelStage::Verifier];
    let runnable: Vec<_> = planned
        .tasks
        .iter()
        .filter(|task| task.skip_reason.is_none())
        .collect();
    // Static evidence participates in the cache key and the reviewer pack.
    // A PR checkout is untrusted, even for same-repository branches and dry runs.
    // Local runners can execute project scripts/config indirectly via a trusted binary.
    let static_tools = serde_json::from_value::<Vec<StaticToolConfig>>(repo_cfg["static"].clone())
        .unwrap_or_default();
    let (static_tools, local_tools): (Vec<_>, Vec<_>) = static_tools
        .into_iter()
        .partition(|tool| tool.runner == crate::stages::r#static::StaticRunnerKind::Ci);
    let checks = &options.config["checks"];
    let packages = strings(&checks["osv_packages"]);
    let mut static_results = run_static_stage(
        &static_tools,
        input,
        StaticStageOptions {
            builtin_input: Some(raw),
            config_syntax: checks["config_syntax"].as_bool(),
            secrets: checks["secrets"].as_bool(),
            osv_packages: &packages,
            vcs: Some(provider),
            repo_slug: Some(repo),
            temp_root: Some(options.tmp),
            cancel: Some(options.cancel),
            ..Default::default()
        },
    )
    .await?;
    static_results.extend(
        local_tools
            .into_iter()
            .map(|tool| revu_core::types::StaticResult {
                tool: tool.name,
                builtin: false,
                status: revu_core::types::StaticStatus::Skipped,
                detail: Some(
                    "local execution disabled for untrusted PR checkouts; use CI evidence".into(),
                ),
                findings: Vec::new(),
            }),
    );
    let static_checks = project_static_checks(&static_results);
    measured.static_checks.clone_from(&static_checks);
    let static_pending = static_results.iter().any(|result| {
        result.status == revu_core::types::StaticStatus::Pending
            && static_tools.iter().any(|tool| {
                tool.runner == crate::stages::r#static::StaticRunnerKind::Ci
                    && tool.name == result.tool
            })
    });
    let pack = InputPackContext {
        classifications: Some(&classifications),
        full_hunks: Some(&selected.full_hunks),
        author_instructions: options.prompt,
        static_results: Some(&static_results),
        risk: risk.as_ref().map(|risk| &risk.report),
        recall: recall.as_ref(),
        ..Default::default()
    };
    let walkthrough_enabled =
        skipped.is_none() && review_cfg["walkthrough"].as_bool().unwrap_or(false);
    let task_timeout = options.config["engine"]["task_timeout_ms"]
        .as_u64()
        .map_or(TIMEOUT, Duration::from_millis);
    let mut plan = OutputPlan {
        chunks: chunks.len() as u64,
        reviewers: profile.reviewers.clone(),
        samples: profile.samples.clone(),
        review_runs: runnable.len() as u64,
    };
    if skipped.is_some() {
        plan = empty_plan();
    }

    let policy =
        ToolPolicy::from_review_sources(options.config, &strings(&repo_cfg["ignore"]), None);
    let mut routes: Vec<_> = runnable.iter().map(|task| task.config.model).collect();
    let history_eligible = profile.verify && prior.is_some_and(|p| p.last_reviewed_sha.is_some());
    if (profile.verify && !runnable.is_empty()) || history_eligible || walkthrough_enabled {
        routes.push(verifier);
    }
    routes.sort_unstable();
    routes.dedup();
    let mut direct = create_runner(
        options.config,
        Worktree::bind(pinned.prepared.cwd())?,
        policy,
        None,
        Box::new(|key| std::env::var(key).ok()),
    )?;
    let trusted = crate::runner::routing::TrustedRoutes::from_config(options.config);
    if routes.iter().any(|model| trusted.targets_codex(model)) {
        let home = std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .filter(|home| home.is_absolute())
            .ok_or("Codex owner-local home unavailable")?
            .canonicalize()?;
        let host = crate::runner::codex_route::CodexHost::new(
            options.config,
            home,
            Some(options.root),
            crate::runner::codex_credentials::CodexExecutionContext::OwnerLocal,
        );
        direct = direct.with_codex(
            host,
            std::sync::Arc::new(crate::runner::http::HttpClient::new()?),
        );
    }
    let mut runner = direct.with_admission(AdmissionGuards::default());
    runner.freeze_routes(&routes)?;
    let cache_read = CacheReads { state, warn };
    let cache = prepare_cache_for_runner(
        &planned,
        &PrepareLocalCache {
            input,
            repo,
            reviewers: &reviewers,
            rules: &rules.rules,
            context: pack,
            profile: &profile,
            verifier_model: verifier,
            verifier_effort: None,
            graph_context_identity: None,
            state: Some(&cache_read),
            no_cache: options.no_cache,
            fresh: options.fresh,
            signature_for: None,
            now: chrono::DateTime::<Utc>::from(std::time::SystemTime::now()),
            cancel: options.cancel,
        },
        &runner,
        warn,
    )?;
    plan.review_runs = runnable.len().saturating_sub(cache.reused_tasks.len()) as u64;
    start(events, started, pinned, &profile, &plan)?;
    measured.cache(&cache.accounting);
    let documentation = documentation_output(
        options.config["documentation"]["enabled"]
            .as_bool()
            .unwrap_or(false),
        &[],
    );
    events.emit(&json!({"type":"documentation.updated","documentation":documentation}))?;
    for stage in ["static", "risk", "recall"] {
        events.emit(&json!({"type":"stage.completed","stage":stage}))?;
    }
    if options.format == OutputFormat::Text {
        let cap = crate::cli::plan_cap::plan_cap_text(input, &chunks, &profile, &classifications);
        let mut task_counts = Vec::<(Reviewer, usize)>::new();
        for task in &runnable {
            if let Some((_, count)) = task_counts
                .iter_mut()
                .find(|(reviewer, _)| *reviewer == task.config.reviewer)
            {
                *count += 1;
            } else {
                task_counts.push((task.config.reviewer, 1));
            }
        }
        let tasks = task_counts
            .into_iter()
            .map(|(reviewer, count)| format!("{} {count}", enum_label(reviewer)))
            .collect::<Vec<_>>()
            .join(", ");
        let cap = if task_timeout != TIMEOUT {
            cap.replace("300 s", &format!("{} s", task_timeout.as_secs_f64()))
        } else {
            cap
        };
        warn(&format!(
            "Plan: profile {} ({}), scope {} ({}): {} of {} files, {} chunks, {} reviewers, routed tasks: {}, {} → {} review runs{}",
            profile.name,
            profile.reason,
            scope_name(pinned.scope),
            pinned.scope_reason,
            input
                .hunks
                .iter()
                .map(|hunk| &hunk.file)
                .collect::<std::collections::BTreeSet<_>>()
                .len(),
            input.changed_files.len(),
            plan.chunks,
            plan.reviewers.len(),
            if tasks.is_empty() { "none" } else { &tasks },
            cap,
            plan.review_runs,
            if profile.verify { " + verify" } else { "" }
        ));
    }
    let max_runs = review_cfg["max_planned_runs"].as_u64().unwrap_or(40) as usize;
    let max_cost = review_cfg["max_cost_usd"].as_f64();
    let estimated_cost = max_cost.and_then(|_| {
        let mut estimates = BTreeMap::new();
        for task in runnable
            .iter()
            .filter(|task| !cache.reused_tasks.contains(&task.task_id))
        {
            if runner.billing_for_model(task.config.model)
                != Some(revu_core::types::Billing::Subscription)
            {
                *estimates
                    .entry((enum_label(task.config.reviewer), task.config.model))
                    .or_insert(0_u64) += 1;
            }
        }
        estimates
            .into_iter()
            .try_fold(0.0, |total, ((reviewer, model), instances)| {
                Some(
                    total
                        + median_task_cost(state, repo, &reviewer, model, &prices)?
                            * instances as f64,
                )
            })
    });
    let guard_input = CostGuardInput {
        estimated_cost,
        force: options.force,
        planned: revu_core::plan_guard::planned_run_count(
            0,
            revu_core::plan_guard::PostReviewPlan {
                verify: profile.verify,
                fresh_review_runs: plan.review_runs as usize,
                walkthrough: walkthrough_enabled,
                ..Default::default()
            },
        ),
        max_planned_runs: max_runs,
        max_cost,
        ..Default::default()
    };
    if let Some(guard) = select_cost_guard(guard_input) {
        return finish_refusal(
            options,
            stdout,
            id,
            pinned,
            &profile,
            plan,
            measured,
            events,
            state,
            guard,
            guard_input,
            warn,
        );
    }
    let should_post =
        !options.dry_run && (options.post || repo_cfg["post"].as_bool().unwrap_or(false));
    let mut fix = fixcheck::FixCheckResult::default();
    let mut fix_accounting = StageAccounting::default();
    let mut failed_fix_effect = false;
    let number = options.number as i64;
    let open = if let Some(old) = prior
        .and_then(|p| p.last_reviewed_sha.as_deref())
        .filter(|_| profile.verify)
    {
        let open = state.list_open_findings(repo, number)?;
        if !open.is_empty() {
            let expected_bot = provider.current_user().await.ok();
            let context = FixCheckInput {
                provider,
                reference: &pinned.reference,
                git,
                checkout: pinned.prepared.cwd(),
                old,
                head: &input.head_sha,
                head_blobs: pinned.prepared.head_blobs.as_ref(),
                fresh: options.fresh,
                expected_bot: expected_bot.as_deref(),
                cancel: options.cancel,
            };
            let prepared = fixcheck::prepare(&context, open).await?;
            let guard_with_fix = CostGuardInput {
                planned: guard_input.planned + prepared.planned(),
                ..guard_input
            };
            if let Some(guard) = select_cost_guard(guard_with_fix) {
                return finish_refusal(
                    options,
                    stdout,
                    id,
                    pinned,
                    &profile,
                    plan,
                    measured,
                    events,
                    state,
                    guard,
                    guard_with_fix,
                    warn,
                );
            }
            let mut fix_runner = runner.fork()?;
            events.emit(&json!({"type":"stage.started","stage":"fix-check"}))?;
            fix = fixcheck::execute(&context, prepared, &mut fix_runner, verifier).await;
            measured.fix(&fix);
            for attempt in &fix.attempts {
                fix_accounting.record(attempt, false);
            }
            measured.cost = Some(aggregate_run_costs(
                &[],
                &models,
                &prices,
                &[fix_accounting.cost_input("fix-check", verifier)],
            ));
            if let Some(error) = fix.stopped.take() {
                return Err(error.into());
            }
            if should_post
                && let Err(error) =
                    fixcheck::apply_effects(&context, state, options.state_path, id, &mut fix).await
            {
                if options.cancel.is_cancelled() {
                    return Err(error);
                }
                failed_fix_effect = true;
                if options.format == OutputFormat::Text {
                    warn(&format!("Fix-check failed: {error}"));
                }
            }
            if options.format == OutputFormat::Text {
                for diagnostic in &fix.diagnostics {
                    warn(diagnostic);
                }
            }
            if let Some(guard) = measured.guard(guard_with_fix) {
                return finish_refusal(
                    options,
                    stdout,
                    id,
                    pinned,
                    &profile,
                    plan,
                    measured,
                    events,
                    state,
                    guard,
                    guard_with_fix,
                    warn,
                );
            }
            events.emit(&json!({"type":"stage.completed","stage":"fix-check","counts":{"checked":fix.completed}}))?;
        }
        state.list_open_findings(repo, number)?
    } else {
        Vec::new()
    };
    let open_posted = open
        .iter()
        .map(|finding| finding.fingerprint.clone())
        .collect();
    let open_locations: BTreeMap<_, _> = fix
        .decisions
        .iter()
        .filter(|decision| {
            matches!(
                decision.status,
                FixStatus::Moved | FixStatus::Unchanged | FixStatus::StillPresent
            )
        })
        .filter_map(|decision| {
            let (path, line) = decision.file.as_deref().zip(decision.line)?;
            let finding = open
                .iter()
                .find(|finding| finding.fingerprint == decision.fingerprint)?;
            Some((
                location_key(path, line, finding.rule_id.as_deref()),
                decision.fingerprint.clone(),
            ))
        })
        .collect();
    let artifacts = options.debug_artifacts.then(|| {
        let sink = DebugArtifactSink::new(options.state_path, id, Some(pinned.prepared.cwd()));
        warn(&format!(
            "Private debug artifacts (sensitive; capture may be unavailable): {}",
            sink.path().display()
        ));
        RefCell::new(sink)
    });
    let render = |task: &crate::stages::review::PlannedReviewTask<'_>,
                  context: &InputPackContext<'_>| {
        let prompt = crate::input::pack::assemble_input_pack(input, &rules.rules, context);
        if let Some(artifacts) = &artifacts {
            use crate::stages::prompts;
            let role = enum_label(task.config.reviewer);
            let instructions = match task.config.reviewer {
                Reviewer::Correctness => prompts::CORRECTNESS,
                Reviewer::Guidelines => prompts::GUIDELINES,
                Reviewer::Security => prompts::SECURITY,
                Reviewer::Maintainability => prompts::MAINTAINABILITY,
            };
            let mut application = format!(
                "{prompt}\n\n## Role instructions: {role}\n{}",
                instructions.trim()
            );
            if task.security_lens {
                application.push_str(&format!(
                    "\n\n## Security lens\n{}",
                    prompts::SECURITY_LENS.trim()
                ));
            }
            artifacts.borrow_mut().capture(
                ApplicationPrompt {
                    task_id: &task.task_id,
                    attempt: 1,
                    prompt: &application,
                },
                warn,
            );
        }
        Ok(prompt)
    };
    events.emit(&json!({"type":"stage.started","stage":"review"}))?;
    let mut completed = 0;
    for task in runnable
        .iter()
        .filter(|task| cache.reused_tasks.contains(&task.task_id))
    {
        completed += 1;
        events.emit(&json!({"type":"task.completed","stage":"review","reviewer":task.config.reviewer,
            "chunk":task.chunk_index+1,"sample":task.sample_index+1,"chunk_id":task.chunk.chunk.wire.id,
            "task_id":task.task_id,"duration_ms":0,"findings_n":0,"tokens_est":0,"remaining_est_ms":0,
            "completed":completed,"total":runnable.len(),"usage":RunUsage::default(),"cost_usd":0,"cached_input_tokens":0,"reused":true}))?;
    }
    let review = run_cached_reviews(
        &cache,
        &runner,
        &ReviewRunOptions {
            input,
            rules: &rules.rules,
            profile: &profile,
            pack,
            run_id: Some(id),
            cancel: options.cancel,
            timeout: task_timeout,
            max_parallel: None,
            reused: None,
            build_pack: options.debug_artifacts.then_some(&render),
        },
    )
    .await;
    let review = match review {
        Ok(review) => review,
        Err(CachedReviewError::Stopped(error)) => {
            if error.error.is_none() {
                *error.partial
            } else {
                measured.review(&error.partial);
                return Err(error.into());
            }
        }
        Err(error) => return Err(error.into()),
    };
    measured.review(&review);
    for observation in review
        .observations
        .iter()
        .filter(|observation| observation.attempted)
    {
        completed += 1;
        let instance = review
            .reviewer_instances
            .iter()
            .find(|instance| instance.task_id.as_deref() == Some(&observation.task_id));
        let mut event = json!({"type":"task.completed","stage":"review","reviewer":observation.reviewer,
            "chunk":observation.chunk,"sample":observation.sample,"task_id":observation.task_id,"model":observation.model,
            "duration_ms":0,"findings_n":observation.raw_findings.len(),"tokens_est":instance.map_or(0, |instance| instance.tokens_est),
            "remaining_est_ms":0,"completed":completed,"total":runnable.len(),"failed":!observation.successful});
        if let Some(instance) = instance {
            if let Some(id) = &instance.chunk_id {
                event["chunk_id"] = json!(id);
            }
            if let Some(usage) = &instance.usage {
                event["usage"] = json!(usage);
            }
            if let Some(cost) = &instance.cost_reported {
                event["cost_usd"] = json!(cost);
            }
            if let Some(complete) = instance.usage_detail_complete {
                event["usage_detail_complete"] = json!(complete);
            }
        }
        events.emit(&event)?;
    }
    measured.cost = Some(aggregate_run_costs(
        &review.reviewer_instances,
        &models,
        &prices,
        &[fix_accounting.cost_input("fix-check", verifier)],
    ));
    events.emit(&json!({"type":"stage.completed","stage":"review","counts":{"findings":review.findings.len()}}))?;
    // Reserve an upper bound before dispatch. Memo hits and invalid locations may
    // reduce the actual verifier plan, but cannot add batches.
    let mut guard_input = CostGuardInput {
        planned: plan.review_runs as usize
            + fix.planned
            + usize::from(walkthrough_enabled)
            + if profile.verify {
                review
                    .findings
                    .len()
                    .div_ceil(crate::stages::verify::VERIFY_BATCH_SIZE)
            } else {
                0
            },
        ..guard_input
    };
    if let Some(guard) = measured.guard(guard_input) {
        return finish_refusal(
            options,
            stdout,
            id,
            pinned,
            &profile,
            plan,
            measured,
            events,
            state,
            guard,
            guard_input,
            warn,
        );
    }
    let posted = state.posted_fingerprints(repo, options.number as i64)?;
    let signature = runner.signature(verifier, "verifier");
    events.emit(&json!({"type":"stage.started","stage":"verify"}))?;
    let verified = verify_cached_reviews(
        input,
        &review,
        &runner,
        &VerifyOptions {
            model: verifier,
            enabled: profile.verify,
            timeout: task_timeout,
            max_parallel: None,
            cancel: options.cancel,
            learnings: &[],
            tool_hints: None,
            documentation: None,
            memo: signature.as_deref().map(|model| VerifyMemoContext {
                store: state,
                repo,
                model,
            }),
            decision: None,
            open_posted_fingerprints: Some(&open_posted),
        },
    )
    .await;
    let verified = match verified {
        Ok(verified) => verified,
        Err(CachedReviewError::Verification(error)) => {
            measured.verify(&error.partial);
            return Err(error.into());
        }
        Err(error) => return Err(error.into()),
    };
    measured.verify(&verified);
    guard_input.planned = plan.review_runs as usize
        + fix.planned
        + verified.task_counts.planned as usize
        + usize::from(walkthrough_enabled);
    let base_verify_cost = StageAccounting::from_verified(&verified);
    measured.cost = Some(aggregate_run_costs(
        &review.reviewer_instances,
        &models,
        &prices,
        &[
            fix_accounting.cost_input("fix-check", verifier),
            base_verify_cost.cost_input("verifier", verifier),
        ],
    ));
    if options.format == OutputFormat::Text {
        for warning in &verified.warnings {
            warn(warning);
        }
    }
    events.emit(&json!({"type":"stage.completed","stage":"verify","counts":{"findings":verified.findings.len()}}))?;
    if let Some(guard) = measured.guard(guard_input) {
        return finish_refusal(
            options,
            stdout,
            id,
            pinned,
            &profile,
            plan,
            measured,
            events,
            state,
            guard,
            guard_input,
            warn,
        );
    }
    let stamp = now();
    let cache_groups = build_cache_for_runner(
        &cache,
        &BuildFreshCacheGroups {
            repo,
            run_id: id,
            created_at: &stamp,
            review: &review,
            verify: &verified,
            execution_signature: None,
            cancel: options.cancel,
        },
        &runner,
    )?;
    let accounting = persist_cache_for_runner(
        &cache,
        &PersistLocalCache {
            repo,
            run_id: id,
            created_at: &stamp,
            completion: &cache_groups,
            state,
            configured_signature: None,
            execution_signature: None,
            cancel: options.cancel,
        },
        &runner,
        warn,
    )?;
    measured.cache(&accounting);
    let provenance = review
        .contributors
        .iter()
        .map(|(id, contributors)| {
            let contributors = contributors
                .iter()
                .map(|contributor| Contributor {
                    identity: contributor.task_id.clone(),
                    custom_agent_name: None,
                })
                .collect();
            (id.clone(), contributors)
        })
        .collect();
    let complete = if review.complete {
        review.contributors.keys().cloned().collect()
    } else {
        Default::default()
    };
    let eligibility = fresh_equivalence_eligibility(&verified, &provenance, &complete);
    let merged = merge_findings(&cache, &review, &verified, eligibility);
    let failed_ids: std::collections::BTreeSet<_> = verified
        .failures
        .iter()
        .flat_map(|failure| &failure.ids)
        .collect();
    let mut findings: Vec<_> = merged
        .findings
        .into_iter()
        .filter(|finding| !failed_ids.contains(&finding.id))
        .collect();
    findings.extend(
        static_results
            .iter()
            .flat_map(|result| result.findings.iter().cloned()),
    );
    findings.extend(
        risk.iter()
            .flat_map(|result| result.findings.iter().cloned()),
    );
    events.emit(&json!({"type":"stage.started","stage":"filter"}))?;
    let in_diff = |f: &Finding| {
        pinned
            .full_added_lines
            .get(&f.file)
            .is_some_and(|lines| lines.binary_search(&f.line).is_ok())
    };
    let mut rejected_query = state.connection().prepare_cached(
        "SELECT DISTINCT fingerprint FROM findings WHERE repo = ?1 AND outcome = 'rejected'",
    )?;
    let rejected = rejected_query
        .query_map([repo], |row| row.get(0))?
        .collect::<std::result::Result<BTreeSet<String>, _>>()?;
    drop(rejected_query);
    let filter = FilterInput {
        repo_key: repo,
        cwd: pinned.prepared.cwd(),
        findings: &findings,
        posted: &posted,
        open_by_location: Some(&open_locations),
        rejected: Some(&rejected),
        max_inline: review_cfg["max_inline"].as_u64().map(|n| n as usize),
        inline_min_severity: serde_json::from_value(review_cfg["inline_min_severity"].clone()).ok(),
        nitpicks: repo_cfg["nitpicks"]
            .as_bool()
            .or_else(|| review_cfg["nitpicks"].as_bool()),
        risk: risk.as_ref().map(|risk| &risk.report),
        learnings: &[],
        in_diff: Some(&in_diff),
    };
    let baseline = base_verify_cost;
    let mut verifier_accounting = baseline.clone();
    let mut verifier_tasks = verified.task_counts.clone();
    let mut all_tasks = measured.counts.clone();
    let observe = |usage: &StageAccounting| {
        aggregate_run_costs(
            &review.reviewer_instances,
            &models,
            &prices,
            &[
                fix_accounting.cost_input("fix-check", verifier),
                usage.cost_input("verifier", verifier),
            ],
        )
        .totals
    };
    let mut event_error = None;
    let result = coordinate_finding_equivalence(
        filter,
        profile.verify,
        &merged.equivalence,
        &ToolPolicy::from_config(options.config),
        &mut runner.fork()?,
        &EquivalenceRunOptions {
            model: verifier,
            timeout: task_timeout,
            variant: None,
            telemetry: None,
            cancel: options.cancel,
        },
        &mut EquivalenceExecution {
            verifier: &mut verifier_accounting,
            verifier_tasks: &mut verifier_tasks,
            task_counts: &mut all_tasks,
            base_planned: guard_input.planned,
            max_planned_runs: if options.force { usize::MAX } else { max_runs },
            max_cost,
            walkthrough: walkthrough_enabled,
            models: &models,
            prices: &prices,
            observed: &observe,
            estimate: &|_| None,
            plan_changed: &mut |_| {},
            emit: &mut |event| {
                if event_error.is_none() {
                    event_error = events.emit(&event).err();
                }
            },
        },
    )
    .await;
    let extra = &verifier_accounting.attempt_costs[baseline.attempt_costs.len()..];
    for attempt in extra {
        let reported = attempt.cost_reported;
        measured.add(&attempt.usage, &zero_counts(), reported, reported, 1);
    }
    measured.counts = all_tasks;
    measured.cost = Some(aggregate_run_costs(
        &review.reviewer_instances,
        &models,
        &prices,
        &[
            fix_accounting.cost_input("fix-check", verifier),
            verifier_accounting.cost_input("verifier", verifier),
        ],
    ));
    if let Some(error) = event_error {
        return Err(error.into());
    }
    let duplicate = result?;
    let filtered = duplicate.filtered;
    let incomplete_equivalence = duplicate.status == "incomplete";
    let duplicate = json!({"enabled":profile.verify,"status":duplicate.status,"reasons":duplicate.reasons,
        "candidate_pairs":duplicate.selected_pairs + duplicate.omitted_pairs,"selected_pairs":duplicate.selected_pairs,
        "omitted_pairs":duplicate.omitted_pairs,"requests":duplicate.requests,"same":duplicate.same,"different":duplicate.different,
        "unsure":duplicate.unsure,"merged":filtered.merged_duplicates});
    events.emit(&json!({"type":"stage.completed","stage":"filter","counts":{"findings":filtered.findings.len()}}))?;
    events.emit(&json!({"type":"documentation.updated","documentation":documentation}))?;
    if options.format == OutputFormat::Text {
        warn(&format!(
            "Duplicate checking: {}; {} request(s), {} omitted pair(s).",
            duplicate["status"].as_str().unwrap_or_default(),
            duplicate["requests"],
            duplicate["omitted_pairs"]
        ));
    }
    if let Some(guard) = measured.guard(guard_input) {
        return finish_refusal(
            options,
            stdout,
            id,
            pinned,
            &profile,
            plan,
            measured,
            events,
            state,
            guard,
            guard_input,
            warn,
        );
    }
    let walkthrough = if walkthrough_enabled {
        events.emit(&json!({"type":"stage.started","stage":"walkthrough"}))?;
        let mut session = runner.fork()?;
        match run_comparison_walkthrough(
            input,
            &mut session,
            verifier,
            task_timeout,
            options.cancel,
        )
        .await
        {
            Ok(walkthrough) => {
                let failed = u64::from(walkthrough.note.is_some());
                measured.stage(
                    &walkthrough.accounting,
                    &TaskCounts {
                        planned: 1,
                        completed: 1,
                        successful: 1 - failed,
                        failed,
                    },
                );
                measured.cost = Some(aggregate_run_costs(
                    &review.reviewer_instances,
                    &models,
                    &prices,
                    &[
                        fix_accounting.cost_input("fix-check", verifier),
                        verifier_accounting.cost_input("verifier", verifier),
                        walkthrough.accounting.cost_input("walkthrough", verifier),
                    ],
                ));
                events.emit(&json!({"type":"stage.completed","stage":"walkthrough","counts":{"rows":walkthrough.rows.as_ref().map_or(0, Vec::len),"success":1-failed,"failure":failed}}))?;
                if let Some(note) = &walkthrough.note
                    && options.format == OutputFormat::Text
                {
                    warn(note);
                }
                walkthrough.rows
            }
            Err(error) => {
                let mut accounting = StageAccounting::default();
                accounting.record(&error.meta, true);
                measured.stage(
                    &accounting,
                    &TaskCounts {
                        planned: 1,
                        completed: 0,
                        successful: 0,
                        failed: 0,
                    },
                );
                events.emit(&json!({"type":"stage.completed","stage":"walkthrough","counts":{"rows":0,"success":0,"failure":1}}))?;
                return Err(error.into());
            }
        }
    } else {
        None
    };
    if let Some(guard) = measured.guard(guard_input) {
        return finish_refusal(
            options,
            stdout,
            id,
            pinned,
            &profile,
            plan,
            measured,
            events,
            state,
            guard,
            guard_input,
            warn,
        );
    }
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    let partial = !review.complete
        || !verified.complete
        || !verified.failures.is_empty()
        || fix.incomplete_threads
        || failed_fix_effect
        || fix.completed != fix.successful
        || has_failed_builtin(&static_results)
        || incomplete_equivalence;
    let code = if partial { 2 } else { 0 };
    let approval = approval_for(
        options,
        if partial {
            ApprovalRunStatus::Partial
        } else {
            ApprovalRunStatus::Completed
        },
        &filtered.findings,
    );
    let prefix = measured.prefix.filter(|&(_, measured)| measured != 0);
    let mut stats = measured.stats(filtered.findings.len());
    record_approval(&mut stats, approval.as_ref());
    if let Some(reason) = skipped {
        stats["skipped_reason"] = json!(reason);
        events.emit(&json!({"type":"run.skipped","reason":reason}))?;
    }
    stats["dropped_low"] = json!(filtered.dropped_low);
    stats["inline_overflow"] = json!(filtered.inline_overflow.len());
    stats["verifier_reused"] = json!(verified.reused);
    stats["instances"] = json!(review.reviewer_instances);
    stats["attempts"] = json!(measured.attempts);
    stats["steps"] = json!(measured.usage.turns);
    stats["models"] = json!(models);
    stats["excluded"] = json!(selected.excluded);
    stats["selection_diagnostics"] = json!(selected.diagnostics);
    stats["fix_checks"] = json!(fix.completed);
    stats["timed_out"] = json!(
        review
            .reviewer_instances
            .iter()
            .filter(|instance| instance.timed_out == Some(true))
            .count()
    );
    stats["finalized_after_cap"] = json!(
        review
            .reviewer_instances
            .iter()
            .filter(|instance| instance.finalized_after_cap == Some(true))
            .count()
    );
    let failures = review
        .observations
        .iter()
        .filter_map(|observation| {
            observation.diagnostic.as_ref().map(|message| StageFailure {
                stage: format!("review:{}", enum_label(observation.reviewer)),
                message: message.clone(),
            })
        })
        .chain(verified.failures.iter().map(|failure| StageFailure {
            stage: "verify".into(),
            message: failure.message.clone(),
        }))
        .collect::<Vec<_>>();
    stats["failures"] = json!(
        failures
            .iter()
            .map(|failure| json!({"stage":failure.stage,"message":failure.message}))
            .collect::<Vec<_>>()
    );
    stats["duplicate_check"] = duplicate.clone();
    let mut metrics = measured.metrics(filtered.findings.len(), Some(&profile.name));
    metrics.fix_checks = Some(fix.completed as i64);
    metrics.verifier_reused = Some(verified.reused as i64);
    metrics.dropped_low = Some(filtered.dropped_low as i64);
    metrics.inline_overflow = Some(filtered.inline_overflow.len() as i64);
    let finish = FinishRun {
        status: if partial {
            RunStatus::Partial
        } else {
            RunStatus::Completed
        },
        metrics,
        ..Default::default()
    };
    events.emit(&json!({"type":"stage.started","stage":"post"}))?;
    let posted_count = if should_post {
        let scope = ScopeOptions {
            kind: scope_name(pinned.scope).into(),
            reason: Some(pinned.scope_reason.clone()),
            scoped_files: input
                .hunks
                .iter()
                .map(|hunk| &hunk.file)
                .collect::<std::collections::BTreeSet<_>>()
                .len() as u64,
            total_files: input.changed_files.len() as u64,
        };
        let mut diagnostics = selected.diagnostics.clone();
        diagnostics.extend(rules.diagnostics.iter().cloned());
        diagnostics.extend(fix.diagnostics.iter().cloned());
        diagnostics.push(format!(
            "Duplicate checking: {}; {} request(s), {} selected pair(s), {} omitted, {} merged. ",
            duplicate["status"].as_str().unwrap_or_default(),
            duplicate["requests"],
            duplicate["selected_pairs"],
            duplicate["omitted_pairs"],
            duplicate["merged"]
        ));
        let since = SinceLastReview {
            fixed: fix
                .decisions
                .iter()
                .filter(|decision| decision.status == FixStatus::Fixed)
                .count(),
            still_open: fix
                .decisions
                .iter()
                .filter(|decision| {
                    matches!(
                        decision.status,
                        FixStatus::Moved
                            | FixStatus::Unchanged
                            | FixStatus::StillPresent
                            | FixStatus::Skipped
                    )
                })
                .count(),
            unsure: fix
                .decisions
                .iter()
                .filter(|decision| decision.status == FixStatus::Unsure)
                .count(),
            new: filtered.findings.len(),
            needs_a_look: Vec::new(),
        };
        let static_tools = summary_static(&static_results);
        let recall = recall.as_ref().map(|result| RecallSummary {
            status: enum_label(result.status),
            hits: result.hits.len(),
            notes: result.notes.clone(),
        });
        let is_unverified = |f: &Finding| {
            f.verdict == revu_core::types::Verdict::NA
                && !matches!(
                    f.source,
                    revu_core::types::FindingSource::Static | revu_core::types::FindingSource::Risk
                )
        };
        let routed = |findings: &[Finding]| {
            findings
                .iter()
                .filter(|f| !is_unverified(f))
                .cloned()
                .collect::<Vec<_>>()
        };
        let unverified = filtered
            .findings
            .iter()
            .filter(|f| is_unverified(f))
            .cloned()
            .collect::<Vec<_>>();
        let human = |message: &str| {
            if options.format == OutputFormat::Text {
                warn(message);
            }
        };
        publication::publish(
            publication::Publication {
                options,
                pinned,
                provider,
                prior,
                run_id: id,
                profile: &profile.name,
                partial,
                static_pending,
                overflow: &routed(&filtered.overflow),
                event_findings: &routed(&filtered.findings),
                finish,
                skipped_reason: skipped,
                git,
                summary: PrSummaryInput {
                    findings: &filtered.findings,
                    inline: &routed(&filtered.inline),
                    nitpicks: &routed(&filtered.nitpicks),
                    outside_diff: &routed(&filtered.outside_diff),
                    inline_overflow: &routed(&filtered.inline_overflow),
                    unverified: &unverified,
                    approval: approval.as_ref(),
                    diagnostics: &diagnostics,
                    since_last_review: (!fix.decisions.is_empty()).then_some(&since),
                    static_tools: Some(&static_tools),
                    static_checks: &static_checks,
                    risk: risk.as_ref().map(|risk| &risk.report),
                    recall: recall.as_ref(),
                    failures: &failures,
                    outcome_suppressed: filtered.suppressed_by_outcome.len() as u64,
                    documentation: Some(&documentation),
                    walkthrough: walkthrough.as_deref().unwrap_or_default(),
                    profile: ProfileOptions {
                        profile: Some(&profile),
                        chunks: Some(plan.chunks),
                        scope: Some(&scope),
                        instances: Some(&review.reviewer_instances),
                        models: Some(&models),
                        accounting: measured.cost.as_ref(),
                        prefix_cache_hits: prefix.map(|(hits, _)| hits),
                        prefix_cache_measured: prefix.map(|(_, measured)| measured),
                        cache: Some(&accounting.cache),
                        tasks_reused: Some(accounting.tasks_reused),
                        tasks_total: Some(accounting.tasks_total),
                        samples: Some(accounting.tasks_total),
                        chunks_reused: Some(accounting.cache.reused),
                        unverified: !profile.verify,
                        ..Default::default()
                    },
                    ..Default::default()
                },
            },
            state,
            &human,
        )
        .await?
    } else {
        state.finish_run(id, finish)?;
        0
    };
    if !should_post && options.format == OutputFormat::Text {
        if let Some(reason) = skipped {
            stdout.extend_from_slice(format!("Skipped review: {reason}\n\n").as_bytes());
        }
        let mut text = dry_run_text(
            &filtered.findings,
            filtered.inline.len(),
            filtered.overflow.len(),
            profile.verify,
        );
        if verified.reused > 0 {
            text.push_str(&format!("\n\nVerifier memo reused: {}", verified.reused));
        }
        if options.fix_prompt {
            let prompt = render_fix_prompt(&FixPromptInput {
                repo,
                base: &input.base_sha,
                head: &input.head_sha,
                findings: &filtered.findings,
                outcomes: None,
            });
            if !prompt.is_empty() {
                text.push_str("\n\n");
                text.push_str(&prompt);
            }
        }
        stdout.extend_from_slice(text.as_bytes());
        stdout.push(b'\n');
    }
    final_json(
        options,
        stdout,
        id,
        pinned,
        &profile,
        plan,
        filtered.findings.clone(),
        &stats,
        code,
        false,
        partial,
    )?;
    for finding in &filtered.findings {
        events.emit(&json!({"type":"finding.added","finding":finding}))?;
    }
    events
        .emit(&json!({"type":"stage.completed","stage":"post","counts":{"posted":posted_count}}))?;
    let mut terminal = json!({"type":"run.completed","stats":stats,"exit_code":code});
    if partial {
        terminal["status"] = json!("partial");
    }
    events.emit(&terminal)?;
    Ok(code)
}

#[allow(clippy::too_many_arguments)]
fn finish_refusal(
    options: &PrOptions<'_>,
    stdout: &mut Vec<u8>,
    id: &str,
    pinned: &PreparedPrInput,
    profile: &EffectiveProfile,
    plan: OutputPlan,
    measured: &Accounting,
    events: &mut Events<'_>,
    state: &mut StateDb,
    guard: revu_core::cost_guard::CostGuardDecision,
    guard_input: CostGuardInput,
    warn: &dyn Fn(&str),
) -> Result<u8> {
    let mut stats = measured.stats(0);
    record_approval(
        &mut stats,
        approval_for(options, ApprovalRunStatus::Refused, &[]).as_ref(),
    );
    stats["refusal"] = json!({"planned":guard_input.planned,"max":guard_input.max_planned_runs,"reason":guard.reason});
    if options.format == OutputFormat::Text {
        warn(&guard.text);
    }
    state.finish_run(
        id,
        FinishRun {
            status: RunStatus::Refused,
            metrics: measured.metrics(0, Some(&profile.name)),
            ..Default::default()
        },
    )?;
    final_json(
        options,
        stdout,
        id,
        pinned,
        profile,
        plan,
        Vec::new(),
        &stats,
        2,
        false,
        false,
    )?;
    events.emit(&json!({"type":"run.completed","stats":stats,"exit_code":2}))?;
    Ok(2)
}

fn profile_for(
    options: &PrOptions<'_>,
    repository: Option<&Value>,
    inputs: Option<(&ReviewInput, &ReviewInput)>,
) -> Result<EffectiveProfile> {
    let explicit: Vec<_> = options.config["review_explicit_overrides"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    Ok(resolve_profile(ResolveProfileInput {
        repo: repository,
        cli_profile: options.profile,
        ladder: true,
        explicit_review_overrides: inputs.map(|_| explicit.as_slice()),
        input: inputs.map(|(raw, _)| ReviewScope {
            changed_files: &raw.changed_files,
            hunks: &raw.hunks,
        }),
        security_files: inputs.map_or(&[], |(_, selected)| selected.changed_files.as_slice()),
        ..ResolveProfileInput::new(options.config)
    })?)
}

fn start(
    events: &mut Events<'_>,
    started: &mut bool,
    pinned: &PreparedPrInput,
    profile: &EffectiveProfile,
    plan: &OutputPlan,
) -> Result<()> {
    let input = &pinned.prepared.input;
    events.emit(&json!({"type":"run.started","mode":"pr","repo":pinned.reference.repo,"profile":profile.name,"reason":profile.reason,
        "plan":plan,"base_sha":input.base_sha,"head_sha":input.head_sha,
        "scope":match pinned.scope {PrScope::Full=>"full",PrScope::Incremental=>"incremental"},"scope_reason":pinned.scope_reason}))?;
    *started = true;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn final_json(
    options: &PrOptions<'_>,
    stdout: &mut Vec<u8>,
    id: &str,
    pinned: &PreparedPrInput,
    profile: &EffectiveProfile,
    plan: OutputPlan,
    findings: Vec<Finding>,
    stats: &Value,
    code: u8,
    no_op: bool,
    partial: bool,
) -> Result<()> {
    if options.format == OutputFormat::Json {
        let input = &pinned.prepared.input;
        let documentation = (!no_op)
            .then(|| {
                serde_json::to_value(documentation_output(
                    options.config["documentation"]["enabled"]
                        .as_bool()
                        .unwrap_or(false),
                    &[],
                ))
            })
            .transpose()?;
        write_final_json(
            stdout,
            &FinalJsonOutput::<_, Value> {
                run: OutputRun {
                    id: id.into(),
                    mode: OutputRunMode::Pr,
                    repo: pinned.reference.repo.clone(),
                    pr: Some(options.number),
                    base_sha: Some(input.base_sha.clone()),
                    head_sha: Some(input.head_sha.clone()),
                },
                profile: OutputProfile {
                    name: profile.name.clone(),
                    reason: profile.reason.clone(),
                },
                plan,
                findings,
                skipped: ReviewerSkippedStats::default(),
                stats,
                exit_code: i32::from(code),
                reviewed_files: no_op.then_some(0),
                nothing_reviewed: no_op.then_some(true),
                status: partial.then_some(CompletionStatus::Partial),
                documentation,
            },
        )?;
    }
    Ok(())
}

fn approval_for(
    options: &PrOptions<'_>,
    status: ApprovalRunStatus,
    findings: &[Finding],
) -> Option<ApprovalResult> {
    let mode = match options.config["github"]["approve"].as_str() {
        Some("shadow") => ApprovalMode::Shadow,
        Some("live") => ApprovalMode::Live,
        _ => return None,
    };
    decide_approval(Some(mode), status, findings)
}

fn record_approval(stats: &mut Value, approval: Option<&ApprovalResult>) {
    if let Some(approval) = approval {
        stats["approval"] = json!({
            "mode": match approval.mode { ApprovalMode::Shadow => "shadow", ApprovalMode::Live => "live" },
            "decision": match approval.decision {
                ApprovalDecision::WouldApprove => "would_approve",
                ApprovalDecision::NotEligible => "not_eligible",
                ApprovalDecision::LiveBlocked => "live_blocked",
            },
            "reason": match approval.reason {
                ApprovalReason::NoBlockingFindings => "no_blocking_findings",
                ApprovalReason::BlockingFindings => "blocking_findings",
                ApprovalReason::RunPartial => "run_partial",
                ApprovalReason::RunRefused => "run_refused",
                ApprovalReason::RunAborted => "run_aborted",
                ApprovalReason::RunFailed => "run_failed",
                ApprovalReason::LiveUnsupported => "live_unsupported",
            },
            "blocking": approval.blocking,
        });
    }
}

fn summary_static(results: &[revu_core::types::StaticResult]) -> Vec<StaticContext> {
    results
        .iter()
        .map(|result| StaticContext {
            tool: result.tool.clone(),
            status: result.status,
            detail: result.detail.clone(),
            findings: result.findings.clone(),
        })
        .collect()
}

fn zero_counts() -> TaskCounts {
    TaskCounts {
        planned: 0,
        completed: 0,
        successful: 0,
        failed: 0,
    }
}

fn empty_plan() -> OutputPlan {
    OutputPlan {
        chunks: 0,
        reviewers: Vec::new(),
        samples: ReviewerSamples {
            correctness: 0,
            guidelines: 0,
            security: 0,
            maintainability: None,
        },
        review_runs: 0,
    }
}

fn median_task_cost(
    state: &StateDb,
    repo: &str,
    reviewer: &str,
    model: &str,
    prices: &Prices,
) -> Option<f64> {
    // Bound JSON expansion even when no recent run used the requested model.
    let mut query = state.connection().prepare_cached(
        "WITH recent AS MATERIALIZED (
            SELECT repo, status, instance_stats_json FROM runs INDEXED BY runs_started_at_idx
            ORDER BY started_at DESC LIMIT 100
         )
         SELECT item.value FROM recent, json_each(CASE WHEN json_valid(instance_stats_json) THEN instance_stats_json ELSE '[]' END) AS item
         WHERE repo=?1 AND status='completed' AND json_extract(item.value,'$.reviewer')=?2
         AND json_extract(item.value,'$.model')=?3 LIMIT 20"
    ).ok()?;
    let mut costs = query
        .query_map([repo, reviewer, model], |row| row.get::<_, String>(0))
        .ok()?
        .filter_map(std::result::Result::ok)
        .filter_map(|row| {
            serde_json::from_str::<revu_core::types::ReviewerInstanceStats>(&row).ok()
        })
        .filter(|instance| {
            instance.usage_complete == Some(true)
                && instance.billing != Some(revu_core::types::Billing::Subscription)
        })
        .filter_map(|instance| {
            let price =
                revu_core::cost::calculate_cost(Some(model), instance.usage.as_ref()?, prices);
            (price.priced && price.cost_usd.is_finite()).then_some(price.cost_usd)
        })
        .collect::<Vec<_>>();
    costs.sort_by(f64::total_cmp);
    costs.get(costs.len() / 2).copied()
}

/// One failed lookup must not discard independently valid hits.
struct CacheReads<'a> {
    state: &'a StateDb,
    warn: &'a dyn Fn(&str),
}

impl crate::state::db::chunk_cache::CacheState for CacheReads<'_> {
    fn get_chunk_result(
        &self,
        repo: &str,
        key: &str,
        now: chrono::DateTime<Utc>,
    ) -> std::result::Result<
        Option<crate::state::db::chunk_cache::ChunkResult>,
        crate::state::db::chunk_cache::ChunkCacheError,
    > {
        match self.state.get_chunk_result(repo, key, now) {
            Ok(row) => Ok(row),
            Err(_) => {
                (self.warn)("Chunk cache lookup failed; reviewing affected chunk.");
                Ok(None)
            }
        }
    }

    fn latest_key_components_by_bucket(
        &self,
        repo: &str,
        now: chrono::DateTime<Utc>,
    ) -> std::result::Result<
        BTreeMap<String, crate::input::chunk_cache::ChunkCacheKeyComponents>,
        crate::state::db::chunk_cache::ChunkCacheError,
    > {
        Ok(self
            .state
            .latest_key_components_by_bucket(repo, now)
            .unwrap_or_default())
    }

    fn put_verified_chunk_result(
        &self,
        input: &crate::state::db::chunk_cache::ChunkResult,
    ) -> std::result::Result<(), crate::state::db::chunk_cache::ChunkCacheError> {
        self.state.put_verified_chunk_result(input)
    }
}

fn scope_name(scope: PrScope) -> &'static str {
    match scope {
        PrScope::Full => "full",
        PrScope::Incremental => "incremental",
    }
}

fn enum_label(value: impl serde::Serialize) -> String {
    serde_json::to_value(value)
        .expect("enum serializes")
        .as_str()
        .expect("enum label")
        .to_owned()
}

fn now() -> String {
    chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn dry_run_text(findings: &[Finding], inline: usize, overflow: usize, verify: bool) -> String {
    let mut lines = vec![format!(
        "Dry run: {} findings ({inline} inline, {overflow} summary).",
        findings.len()
    )];
    if !verify {
        lines.push("Review findings are unverified because verifier is disabled.".into());
    }
    lines.extend(findings.iter().map(|finding| {
        format!(
            "{} {}:{} {}{}",
            enum_label(finding.severity),
            finding.file,
            finding.line,
            finding.title,
            render_verifier_uncertainty(finding)
        )
    }));
    lines.join("\n")
}

struct Accounting {
    usage: RunUsage,
    counts: TaskCounts,
    known_cost: f64,
    incomplete_cost: bool,
    cost: Option<UsageCostTotals>,
    attempts: usize,
    cache: Option<revu_core::types::CacheAccounting>,
    prefix: Option<(u64, u64)>,
    static_checks: Vec<revu_core::types::StaticCheckStat>,
}

impl Default for Accounting {
    fn default() -> Self {
        Self {
            usage: RunUsage::default(),
            counts: TaskCounts {
                planned: 0,
                completed: 0,
                successful: 0,
                failed: 0,
            },
            known_cost: 0.0,
            incomplete_cost: false,
            cost: None,
            attempts: 0,
            cache: None,
            prefix: None,
            static_checks: Vec::new(),
        }
    }
}

impl Accounting {
    fn stage(&mut self, accounting: &StageAccounting, counts: &TaskCounts) {
        let reported = accounting.cost_reported();
        self.add(
            &accounting.usage,
            counts,
            reported,
            reported,
            accounting.attempt_costs.len(),
        );
    }
    fn cache(&mut self, cache: &revu_core::types::CacheAccounting) {
        self.cache = Some(cache.clone());
    }
    fn fix(&mut self, stage: &fixcheck::FixCheckResult) {
        self.counts.planned += stage.planned as u64;
        self.counts.completed += stage.completed as u64;
        self.counts.successful += stage.successful as u64;
        self.counts.failed += stage.completed.saturating_sub(stage.successful) as u64;
        for attempt in &stage.attempts {
            let cost = if attempt.billing == Some(revu_core::types::Billing::Subscription) {
                Some(0.0)
            } else {
                attempt.cost_reported
            };
            self.add(
                &attempt.usage,
                &TaskCounts {
                    planned: 0,
                    completed: 0,
                    successful: 0,
                    failed: 0,
                },
                cost,
                cost,
                1,
            );
        }
    }
    fn review(&mut self, stage: &crate::stages::review::ReviewStageResult) {
        let measured: BTreeMap<_, _> = stage
            .reviewer_instances
            .iter()
            .filter_map(|instance| {
                let value = instance.usage.as_ref()?.first_turn_cache_read?;
                Some((
                    (
                        instance.reviewer,
                        instance.model.as_deref(),
                        instance.chunk,
                        instance.sample,
                    ),
                    value,
                ))
            })
            .collect();
        self.prefix = Some((
            measured.values().filter(|&&read| read > 0).count() as u64,
            measured.len() as u64,
        ));
        self.add(
            &stage.usage,
            &stage.task_counts,
            stage.known_cost,
            stage.cost_reported,
            stage.attempts,
        );
    }
    fn verify(&mut self, stage: &crate::stages::verify::VerifyStageResult) {
        self.add(
            &stage.usage,
            &stage.task_counts,
            stage.known_cost,
            stage.cost_reported,
            stage.attempts.len(),
        );
    }
    fn add(
        &mut self,
        usage: &RunUsage,
        counts: &TaskCounts,
        known: Option<f64>,
        reported: Option<f64>,
        attempts: usize,
    ) {
        self.usage.input += usage.input;
        self.usage.output += usage.output;
        self.usage.cache_read += usage.cache_read;
        self.usage.cache_write += usage.cache_write;
        self.usage.reasoning += usage.reasoning;
        self.usage.turns += usage.turns;
        self.counts.planned += counts.planned;
        self.counts.completed += counts.completed;
        self.counts.successful += counts.successful;
        self.counts.failed += counts.failed;
        self.known_cost += known.unwrap_or_default();
        self.incomplete_cost |= attempts != 0 && reported.is_none();
        self.attempts += attempts;
    }
    fn guard(&self, input: CostGuardInput) -> Option<revu_core::cost_guard::CostGuardDecision> {
        let (cost, complete) =
            self.cost
                .as_ref()
                .map_or((self.known_cost, !self.incomplete_cost), |accounting| {
                    let spend = real_spend_cost(
                        accounting.totals.cost,
                        accounting.totals.cost_components.as_ref(),
                    );
                    (spend.cost_usd, spend.cost_complete)
                });
        select_cost_guard(CostGuardInput {
            measured_cost: Some(cost),
            measured_cost_complete: Some(complete),
            ..input
        })
    }
    fn stats(&self, findings: usize) -> Value {
        let total_tokens = self.usage.input
            + self.usage.cache_read
            + self.usage.cache_write
            + self.usage.output
            + self.usage.reasoning;
        let mut stats = json!({"findings_n":findings,"tokens_est":total_tokens,"task_counts":self.counts,
            "tokens_input":self.usage.input,"tokens_cache_read":self.usage.cache_read,"tokens_cache_write":self.usage.cache_write,
            "tokens_output":self.usage.output,"tokens_reasoning":self.usage.reasoning,
            "cost_usd":self.known_cost,"cost_complete":!self.incomplete_cost,"cost_components":{}});
        if let Some(cost) = &self.cost {
            let total = &cost.totals;
            stats["cost_usd"] = json!(total.cost.cost_usd);
            stats["cost_complete"] = json!(total.cost.cost_complete);
            stats["unpriced_models"] = json!(total.unpriced_models);
            if let Some(components) = &total.cost_components {
                stats["cost_components"] = json!(components);
            }
            if let Some(attempts) = &cost.stage_attempts {
                stats["stage_attempts"] = json!(attempts);
            }
        }
        if let Some((hits, measured)) = self.prefix.filter(|&(_, measured)| measured != 0) {
            stats["prefix_cache_hits"] = json!(hits);
            stats["prefix_cache_measured"] = json!(measured);
        }
        if !self.static_checks.is_empty() {
            stats["static_checks"] = json!(self.static_checks);
        }
        if let Some(cache) = &self.cache {
            stats["cache"] = json!(cache.cache);
            stats["chunks_reused"] = json!(cache.cache.reused);
            stats["tasks_reused"] = json!(cache.tasks_reused);
            stats["tasks_total"] = json!(cache.tasks_total);
        }
        stats
    }
    fn metrics(&self, findings: usize, profile: Option<&str>) -> RunMetrics {
        let mut metrics = RunMetrics {
            findings_n: Some(findings as i64),
            profile: profile.map(str::to_owned),
            planned: Some(self.counts.planned as i64),
            completed: Some(self.counts.completed as i64),
            successful: Some(self.counts.successful as i64),
            failed: Some(self.counts.failed as i64),
            tokens_input: Some(self.usage.input as i64),
            tokens_output: Some(self.usage.output as i64),
            tokens_cache_read: Some(self.usage.cache_read as i64),
            tokens_cache_write: Some(self.usage.cache_write as i64),
            tokens_reasoning: Some(self.usage.reasoning as i64),
            cost_usd: Some(self.known_cost),
            cost_complete: Some(!self.incomplete_cost),
            ..Default::default()
        };
        if let Some((hits, measured)) = self.prefix.filter(|&(_, measured)| measured != 0) {
            metrics.prefix_cache_hits = Some(hits as i64);
            metrics.prefix_cache_measured = Some(measured as i64);
        }
        metrics.tokens_est = Some(
            (self.usage.input
                + self.usage.cache_read
                + self.usage.cache_write
                + self.usage.output
                + self.usage.reasoning) as i64,
        );
        if let Some(accounting) = &self.cost {
            let total = &accounting.totals;
            metrics.cost_usd = total
                .cost
                .cost_usd
                .is_finite()
                .then_some(total.cost.cost_usd);
            metrics.cost_complete = Some(total.cost.cost_complete);
            metrics.cost_components_json = total
                .cost_components
                .as_ref()
                .and_then(|cost| serde_json::to_string(cost).ok());
            metrics.stage_attempts_json = accounting
                .stage_attempts
                .as_ref()
                .and_then(|attempts| serde_json::to_string(attempts).ok());
        }
        if let Some(cache) = &self.cache {
            let _ = metrics.set_cache_accounting(cache);
        }
        metrics
    }
}
