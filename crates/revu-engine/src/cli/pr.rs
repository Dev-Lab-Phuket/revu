//! Pull request review orchestration shared by PR callers.

mod evidence;
mod publication;
mod rerun;

pub use rerun::run_pr_exact_chunk;

use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::Path,
    time::Duration,
};

use chrono::Utc;
use revu_core::{
    child_env::{ChildEnv, without_model_credentials},
    config::{Config, resolve_repo_runtime_config},
    cost::{Prices, UsageCostTotals, aggregate_run_costs},
    cost_guard::CostGuardInput,
    input::repo_contracts::{ChangeStatus, PreparedChange},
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
            CachedReviewError, PrepareLocalCache, prepare_cache_for_runner_with_evidence_policy,
            run_cached_reviews_with_qmd,
        },
        local_cache_fresh::BuildFreshCacheGroups,
        local_repo::local_review_root,
        poll,
        review_history::median_task_cost,
        run_completion::{recover_stalled_before_review, reviewer_skips, set_reviewer_metrics},
        strings,
    },
    context::snapshot::SnapshotPreparation,
    feedback::{
        command_host::{CommandGuards, runner_guards},
        review_commands::ReviewIntent,
    },
    input::{
        chunk::{ChunkLimits, ChunkOptions, chunk_review_input},
        git::{
            Git, GitOptions,
            local::{PrepareContext, required},
        },
        pack::InputPackContext,
        pr::{
            PrRequest, PrScope, PrSnapshotOptions, PreparePrOptions, PreparedPrInput,
            prepare_pr_input,
        },
        selection::{SelectionOptions, detect_trivial_change, select_review_input},
    },
    memory::hindsight_enabled,
    output::{
        approval::{
            ApprovalDecision, ApprovalMode, ApprovalReason, ApprovalResult, ApprovalRunStatus,
            decide_approval,
        },
        cost_cache::estimated_cost_line,
        debug_artifacts::{ApplicationPrompt, DebugArtifactSink},
        documentation::documentation_output,
        fix_prompt::{FixPromptInput, render_terminal_fix_prompt, terminal_line},
        protocol::{
            CompletionStatus, FinalJsonOutput, JsonEventSink, OutputPlan, OutputProfile, OutputRun,
            OutputRunMode, write_final_json,
        },
        report::render_verifier_uncertainty,
        summary::{
            PrSummaryInput, ProfileOptions, RecallSummary, ScopeOptions, SinceLastReview,
            StageFailure, StaticContext, enum_text,
        },
    },
    pipeline::{
        config_context,
        contracts::{Decisions, apply_second_samples, route_admitted_samples},
        decisions::{self, GateChunkTreatments},
        documentation as docs, equivalence,
        execute::{ReviewFollowups, ReviewPipeline, VerifyEvidence, write_review_cache},
        linked as linked_context,
        observed_cost::{self, GateCost},
        planned_cost::{ReviewPlan, estimated_followups},
        scope::trivial_skip,
        walkthrough as walkthrough_output,
    },
    providers::{build_github_vcs_provider, recall_review},
    rules::{
        coderabbit::{MatchRulesOptions, RuleSource, match_rules_with_diagnostics},
        config::{REPO_CONFIG_FILES, push_base_rule_diagnostic},
    },
    runner::{contracts::Runner, decision::DecisionCancellation, direct::create_runner},
    stages::{
        accounting::StageAccounting,
        filter::{FilterInput, location_key},
        finding_equivalence::EquivalenceExecution,
        fixcheck::{self, FixCheckInput, Status as FixStatus},
        recall::{build_incremental_recall_queries, build_scoped_recall_queries},
        review::{ReviewConfig, ReviewPlanInput, ReviewRunOptions},
        r#static::{
            StaticRunnerKind, StaticStageOptions, StaticToolConfig, has_failed_builtin,
            prioritize_pr_checks, project_static_checks, run_static_stage,
        },
    },
    state::{
        StateDb,
        db::transactions::{FinishRun, RunMetrics, RunStatus, StartRun, parse_reviewed_blobs},
        memory_diagnostics::{MemoryCheckpoint, RecallCounts},
    },
    tools::policy::{GitNexusBinding, ToolPolicy, Worktree},
    vcs::{Gh, PrRef},
};

const TIMEOUT: Duration = Duration::from_secs(300);
const ABORTED: &str = "aborted";
type Error = Box<dyn std::error::Error>;
type Result<T> = std::result::Result<T, Error>;
type Events<'a> = JsonEventSink<'a, Box<dyn Write + 'a>, fn() -> String, Box<dyn FnMut(&str) + 'a>>;

pub struct PrOptions<'a> {
    pub config: &'a Config,
    pub config_dir: &'a Path,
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
    pub posted: bool,
    pub run_id: String,
}

pub async fn run_pr_with_events(options: PrOptions<'_>, stream: impl Write) -> Result<PrOutput> {
    run_pr_guarded(options, stream, None, CommandGuards::default()).await
}

pub async fn run_pr_guarded(
    options: PrOptions<'_>,
    stream: impl Write,
    intent: Option<ReviewIntent>,
    guards: CommandGuards<'_>,
) -> Result<PrOutput> {
    run_pr_inner(options, stream, None, None, intent, guards).await
}

/// A viewer may reserve the run identity before starting a guarded dry run.
pub async fn run_pr_with_owned_events(
    options: PrOptions<'_>,
    stream: impl Write,
    run_id: Option<&str>,
) -> Result<PrOutput> {
    run_pr_inner(
        options,
        stream,
        run_id,
        None,
        None,
        CommandGuards::default(),
    )
    .await
}

async fn run_pr_inner(
    options: PrOptions<'_>,
    stream: impl Write,
    run_id: Option<&str>,
    exact: Option<crate::input::chunk::ReviewChunk>,
    intent: Option<ReviewIntent>,
    guards: CommandGuards<'_>,
) -> Result<PrOutput> {
    run_pr_with_identity(options, stream, run_id, exact, intent, guards, None).await
}

/// Service handoff for poll/webhook: pass the independently admitted GitHub
/// repository, not a slug inferred from the service checkout's origin.
pub async fn run_admitted_pr(
    options: PrOptions<'_>,
    stream: impl Write,
    intent: ReviewIntent,
    guards: CommandGuards<'_>,
    admitted_repo: &str,
) -> Result<PrOutput> {
    run_pr_with_identity(
        options,
        stream,
        None,
        None,
        Some(intent),
        guards,
        Some(admitted_repo),
    )
    .await
}

async fn run_pr_with_identity(
    options: PrOptions<'_>,
    stream: impl Write,
    run_id: Option<&str>,
    exact: Option<crate::input::chunk::ReviewChunk>,
    intent: Option<ReviewIntent>,
    guards: CommandGuards<'_>,
    admitted_repo: Option<&str>,
) -> Result<PrOutput> {
    if let Some(run_id) = run_id {
        if !options.dry_run || options.post {
            return Err("owned PR review requires a dry run without posting".into());
        }
        if options.cancel.is_cancelled() {
            return Ok(PrOutput {
                stdout: String::new(),
                stderr: String::new(),
                code: 130,
                posted: false,
                run_id: run_id.to_owned(),
            });
        }
    }
    let number = i64::try_from(options.number)
        .ok()
        .filter(|pr| *pr > 0)
        .ok_or("PR number must be a positive integer")?;
    if options.fix_prompt && !options.dry_run {
        return Err("pr --fix-prompt requires --dry-run".into());
    }
    let env = std::env::vars_os().collect();
    let git = Git::new(&without_model_credentials(&env, options.config)).for_pull_request();
    let cancelled = || options.cancel.is_cancelled();
    let git_options = GitOptions {
        cancelled: Some(&cancelled),
        timeout: Some(Duration::from_secs(30)),
        ..Default::default()
    };
    let root = local_review_root(&git, options.root, git_options)?;
    let repo = if let Some(repo) = admitted_repo {
        repo.to_owned()
    } else {
        let origin = required(git.text(
            &root,
            &["config", "--get", "remote.origin.url"],
            git_options,
        )?)?;
        parse_github_origin(origin.trim_end())?
    };
    let reference = PrRef {
        repo,
        number: options.number,
    };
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
    let id = run_id.map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned);
    recover_stalled_before_review(
        &mut state,
        options.config["retention"]["enabled"] != false,
        &warn,
    );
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
        poll::now as fn() -> String,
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
            Some(&reference.repo),
            app_state,
        )?;
        let prior = if exact.is_none() {
            state.get_pr_state(&reference.repo, number)?
        } else {
            None
        };
        let mut exact = exact;
        let profile = profile_for(&options, repository.as_ref(), None, None, intent)?;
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
        let prior = prior.as_ref();
        let blobs = prior
            .and_then(|p| p.reviewed_blobs_json.as_deref())
            .and_then(parse_reviewed_blobs);
        let prepare = PreparePrOptions {
            incremental_from: prior.and_then(|p| p.last_reviewed_sha.as_deref()),
            reviewed_base_sha: prior.and_then(|p| p.last_reviewed_base_sha.as_deref()),
            reviewed_tree_oid: prior.and_then(|p| p.last_reviewed_tree.as_deref()),
            reviewed_profile: prior.and_then(|p| p.last_reviewed_profile.as_deref()),
            reviewed_blobs: blobs.as_ref(),
            full: options.full,
            fresh: options.fresh,
            requested_profile: Some(&profile.name),
            selection_options: selection(),
            ..Default::default()
        };
        let mut input = if let Some(chunk) = exact.as_mut() {
            rerun::prepare(context, &root, &reference, chunk)?
        } else {
            prepare_pr_input(
                context,
                &root,
                PrRequest::Ref(&reference),
                &provider,
                &prepare,
            )?
        };
        if exact.is_none() {
            input.prepared.input.author_instructions = options.prompt.map(str::to_owned);
        }
        let mut selected =
            select_review_input(input.prepared.git(), &input.prepared.input, selection());
        if exact.is_some() {
            // Apply today's policy without ever substituting a different comparison.
            if selected.input.changed_files != input.prepared.input.changed_files
                || selected.input.hunks != input.prepared.input.hunks
            {
                if let Err(error) = input.prepared.cleanup(&git) {
                    warn(&format!("Worktree cleanup failed: {error}"));
                }
                return Err("recorded chunk is excluded by current review policy".into());
            }
            selected.input = input.prepared.input.clone();
        }
        let graph = std::sync::Arc::new(
            crate::context::gitnexus::diagnostics::GraphMeasurements::default(),
        );
        // Keep the pipeline future off the caller stack, including TUI action threads.
        let result = Box::pin(review_pinned(
            &options,
            &id,
            input.prepared.git(),
            &env,
            &provider,
            &mut state,
            &events_state,
            &input,
            selected,
            repository.as_ref(),
            &root,
            prior,
            &mut events,
            &mut started,
            &mut measured,
            &mut stdout,
            &warn,
            intent,
            guards,
            exact,
            &graph,
        ))
        .await;
        if let Some(graph) = graph.read()
            && events_state
                .record_gitnexus_diagnostics(&id, &graph)
                .is_err()
        {
            warn("Warning: GitNexus diagnostics not stored.");
        }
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
            // Recall can be interrupted before the run has any public event.
            measured.checkpoint_recall(&state, &id, &warn);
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
            if aborted { 130 } else { 1 }
        }
    };
    drop(events);
    Ok(PrOutput {
        stdout: String::from_utf8(stdout)?,
        stderr: output.into_inner(),
        code,
        posted: measured.posted,
        run_id: id,
    })
}

#[allow(clippy::too_many_arguments)]
async fn review_pinned(
    options: &PrOptions<'_>,
    id: &str,
    git: &Git,
    env: &ChildEnv,
    provider: &Gh,
    state: &mut StateDb,
    event_state: &StateDb,
    pinned: &PreparedPrInput,
    selected: crate::input::selection::SelectionResult,
    repository: Option<&Value>,
    root: &Path,
    prior: Option<&crate::state::db::transactions::PrState>,
    events: &mut Events<'_>,
    started: &mut bool,
    measured: &mut Accounting,
    stdout: &mut Vec<u8>,
    warn: &dyn Fn(&str),
    intent: Option<ReviewIntent>,
    guards: CommandGuards<'_>,
    exact: Option<crate::input::chunk::ReviewChunk>,
    graph: &std::sync::Arc<crate::context::gitnexus::diagnostics::GraphMeasurements>,
) -> Result<u8> {
    guards.check()?;
    let repo = &pinned.reference.repo;
    let input = &selected.input;
    let raw = &pinned.prepared.input;
    let rule_change_notice = pending_rule_notice(&pinned.prepared.prepared_changes);
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    let repo_cfg = repository.unwrap_or(&Value::Null);
    let should_post =
        !options.dry_run && (options.post || repo_cfg["post"].as_bool().unwrap_or(false));
    let evidence_policy = evidence::lookup(
        should_post,
        provider,
        &pinned.reference,
        &raw.head_sha,
        &pinned.target_base_sha,
        options.cancel,
    )
    .await;
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    let links = if evidence_policy.restricted() {
        warn(evidence::RESTRICTED_NOTE);
        None
    } else {
        Some(linked_context::resolve_paths(
            &options.config["repos"],
            root,
            git,
            options.cancel,
        ))
    };
    let qmd_enabled = !evidence_policy.restricted() && options.config["context"]["qmd"] == true;
    if qmd_enabled {
        events.enable_qmd_diagnostics();
    }
    let no_op = pinned.scope == PrScope::Incremental && input.hunks.is_empty();
    let mut diagnostics = Vec::new();
    for note in &selected.diagnostics {
        push_base_rule_diagnostic(&mut diagnostics, note);
    }
    let profile = profile_for(
        options,
        repository,
        (!no_op).then_some((raw, input)),
        None,
        intent,
    )?;
    if no_op {
        if options.config["context"]["provider"] == "gitnexus" {
            graph.snapshot(&SnapshotPreparation::NotApplicable("no reviewable changes"));
        }
        let plan = empty_plan();
        start(
            events,
            started,
            pinned,
            &profile,
            &plan,
            &json!({"chunks":[]}),
        )?;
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
        if !diagnostics.is_empty() {
            stats["selection_diagnostics"] = json!(diagnostics);
        }
        if let Some(notice) = &rule_change_notice {
            stats["rule_change_notice"] = json!(notice);
        }
        record_approval(
            &mut stats,
            approval_for(options, ApprovalRunStatus::Completed, &[]).as_ref(),
        );
        if options.format == OutputFormat::Text {
            warn(reason);
            for note in &diagnostics {
                warn(note);
            }
            if let Some(notice) = &rule_change_notice {
                warn(notice);
            }
            if let Some(links) = &links {
                warn(&links.render_status(None, linked_context::skip_reason(input, false)));
            }
        }
        final_json(
            options,
            stdout,
            id,
            pinned,
            &profile,
            plan,
            Vec::new(),
            &measured.skipped,
            &stats,
            0,
            true,
            false,
            None,
        )?;
        events.emit(&json!({"type":"run.skipped","reason":reason}))?;
        events.emit(&json!({"type":"run.completed","stats":stats,"exit_code":0,"reviewed_files":0,"nothing_reviewed":true}))?;
        return Ok(0);
    }
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    let trivial = detect_trivial_change(git, raw, None);
    let skipped = trivial_skip(trivial.reason, options.force);
    let review_cfg = &options.config["review"];
    let rules = match_rules_with_diagnostics(
        git,
        pinned.prepared.cwd(),
        &input.changed_files,
        review_cfg["doc_inline_tokens"].as_u64().unwrap_or(4_000) as usize,
        MatchRulesOptions {
            source: RuleSource::BaseCommit(&input.base_sha),
            base_sha: Some(&input.base_sha),
            agents_md_rules: review_cfg["agents_md_rules"].as_bool(),
        },
    )?;
    let max_runs = review_cfg["max_planned_runs"].as_u64().unwrap_or(40) as usize;
    let max_cost = review_cfg["max_cost_usd"].as_f64();
    let snapshot_options = PrSnapshotOptions {
        config: options.config,
        env,
        tmp: options.tmp,
        cancel: options.cancel,
        trivial: trivial.reason.is_some(),
        force: options.force,
        // A cache hit can make even a large plan admissible. Only skip
        // preparation on a bound that does not depend on graph or cache.
        admission_refused: trivial.reason.is_none()
            && !options.force
            && (options.fresh || options.no_cache)
            && review_cfg["gate"] == "off"
            && options.config["decisions"]["gate"]["mode"] == "off"
            && (options.profile.is_some() || !matches!(profile.name.as_str(), "quick" | "triage"))
            && profile.reviewers.contains(&Reviewer::Correctness)
            && profile.samples.correctness > 0
            && input.hunks.iter().any(|h| {
                selected.classifications.get(&h.file)
                    == Some(&crate::input::selection::FileClassification::Source)
            })
            && max_runs < 1 + usize::from(profile.verify),
    };
    let snapshot = pinned
        .prepare_context_snapshot(input, &snapshot_options)
        .await
        .inspect_err(|_| {
            if options.cancel.is_cancelled() && options.config["context"]["provider"] == "gitnexus"
            {
                graph.snapshot(&SnapshotPreparation::Unavailable(
                    "snapshot preparation cancelled",
                ));
            }
        })?;
    if let Some(SnapshotPreparation::Ready(binding)) = &snapshot {
        warn(&format!(
            "GitNexus snapshot preparation: {}",
            binding.preparation_diagnostics()
        ));
    }
    if let Some(snapshot) = &snapshot {
        graph.snapshot(snapshot);
    }
    let _snapshot_cleanup = crate::pipeline::pr_snapshot::SnapshotCleanup(snapshot.as_ref(), warn);
    let context = crate::providers::review_context_provider(
        options.config,
        env,
        snapshot.as_ref(),
        std::sync::Arc::clone(graph),
    );
    let caller_context = (review_cfg["caller_evidence"] == true).then_some(context.clone());
    let caller_input = pinned.context_input(input)?;
    let risk = if snapshot_options.trivial
        || snapshot_options.admission_refused
        || caller_input.changed_files.is_empty()
    {
        None
    } else {
        Some(
            config_context::risk(
                &caller_input,
                &context,
                &selected.classifications,
                options.cancel,
            )
            .await?,
        )
    };
    if let Some(SnapshotPreparation::Unavailable(reason)) = &snapshot {
        warn(&format!("GitNexus snapshot unavailable: {reason}"));
    }
    let linked = if let Some(links) = &links {
        let linked = pinned
            .collect_linked_context_with_outcomes(
                input,
                links.paths(),
                snapshot_options.trivial || snapshot_options.admission_refused,
                env,
                options.cancel,
            )
            .await?;
        if options.format == OutputFormat::Text
            && (!snapshot_options.admission_refused || input.hunks.is_empty())
        {
            let status = links
                .render_review_status(
                    input,
                    linked.as_ref(),
                    snapshot_options.trivial,
                    options.cancel,
                )
                .await?;
            warn(&status);
        }
        linked.map(|collection| collection.evidence)
    } else {
        None
    };
    let profile = profile_for(
        options,
        repository,
        Some((raw, input)),
        risk.as_ref().map(|r| &r.report),
        intent,
    )?;
    // The static stage permits only CI evidence and sandboxed Docker tools in PRs.
    let static_tools = serde_json::from_value::<Vec<StaticToolConfig>>(repo_cfg["static"].clone())
        .unwrap_or_default();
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
    for note in crate::stages::r#static::execution_notes(&static_tools, &static_results, input.mode)
    {
        warn(&note);
    }
    prioritize_pr_checks(&static_tools, &mut static_results);
    let ci_tools: Vec<_> = static_tools
        .iter()
        .filter(|tool| tool.runner == StaticRunnerKind::Ci)
        .map(|tool| tool.name.as_str())
        .collect();
    let static_checks = project_static_checks(&static_results, &ci_tools);
    measured.static_checks.clone_from(&static_checks);
    let static_pending = static_results.iter().any(|result| {
        result.status == revu_core::types::StaticStatus::Pending
            && static_tools.iter().any(|tool| tool.name == result.tool)
    });
    let recall = if !evidence_policy.restricted()
        && skipped.is_none()
        && !snapshot_options.admission_refused
        && hindsight_enabled(options.config)
    {
        let rule_ids = rules
            .rules
            .values()
            .flatten()
            .map(|rule| rule.rule_id.as_str());
        let queries = match pinned.delta_hunks.as_deref() {
            Some(delta) => build_incremental_recall_queries(input, rule_ids, delta),
            // File-wide graph symbols are not scoped to the recorded chunk.
            None if exact.is_some() => build_scoped_recall_queries(input, rule_ids, None),
            None => {
                build_scoped_recall_queries(input, rule_ids, risk.as_ref().map(|risk| &risk.report))
            }
        };
        let mut counts = RecallCounts::default();
        counts.selected_queries.add(queries.len());
        let result = tokio::select! {
            biased;
            _ = options.cancel.cancelled() => None,
            result = recall_review(options.config, Some(state), repo, &queries, hindsight_token(env), &mut counts) => result,
        };
        measured.recall = Some(counts);
        if options.cancel.is_cancelled() {
            return Err(ABORTED.into());
        }
        result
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
    let models = resolve_effective_models(options.config, options.overrides)?;
    let custom_agents = config_context::custom_agents(repo_cfg, pinned.prepared.cwd(), warn)?;
    let custom_reviewer = (!custom_agents.agents.is_empty()).then(|| ReviewConfig {
        reviewer: Reviewer::Guidelines,
        model: &models[&ModelStage::Guidelines],
        effort: intent
            .and_then(|intent| intent.reviewer_effort)
            .and_then(|effort| serde_json::from_value(json!(effort)).ok())
            .or_else(|| {
                serde_json::from_value(review_cfg["reviewer_effort"]["guidelines"].clone()).ok()
            }),
        required: false,
        timeout: None,
        max_turns: None,
    });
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
                effort: intent
                    .and_then(|intent| intent.reviewer_effort)
                    .and_then(|effort| serde_json::from_value(json!(effort)).ok())
                    .or_else(|| {
                        serde_json::from_value(
                            review_cfg["reviewer_effort"][enum_text(reviewer)].clone(),
                        )
                        .ok()
                    }),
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
    let scoped_paths = pinned
        .scoped_files
        .as_ref()
        .map(|paths| paths.iter().cloned().collect());
    let routing = decisions::routing(decisions::RoutingInput {
        comparison: input,
        classifications: &selected.classifications,
        scoped_paths: scoped_paths.as_ref(),
        profile: &profile,
        scan: false,
        risk_only: review_cfg["second_sample"] == "risk",
        risk: risk.as_ref().map(|r| &r.report),
        security_patterns: &strings(&repo_cfg["security_paths"]),
        rules: rules.rules.clone(),
    });
    let home = std::env::var_os("HOME");
    let decisions = skipped
        .is_none()
        .then(|| {
            Decisions::new(
                &options.config["decisions"],
                home.as_deref().map(Path::new),
                options.config_dir,
                options.root,
                std::sync::Arc::new(|message| eprintln!("Decision: {message}")),
            )
        })
        .flatten();
    let planning_decision = decisions
        .as_ref()
        .map(|d| d.coordinator(Some(event_state), repo, id));
    let cancellation = DecisionCancellation::default();
    let walkthrough_enabled =
        skipped.is_none() && review_cfg["walkthrough"].as_bool().unwrap_or(false);
    let task_timeout = options.config["engine"]["task_timeout_ms"]
        .as_u64()
        .map_or(TIMEOUT, Duration::from_millis);
    let verifier = &models[&ModelStage::Verifier];
    let gate_model = models
        .get(&ModelStage::Gate)
        .unwrap_or(&models[&ModelStage::Classifier]);
    let gate_mode = decisions::gate_mode(review_cfg["gate"].as_str());
    let host_binding = GitNexusBinding::from_trusted_repo(options.root);
    let pinned_tools = snapshot
        .as_ref()
        .zip(host_binding.as_ref())
        .and_then(|(snapshot, host)| {
            crate::pipeline::pr_snapshot::measured_reviewer_tools(
                raw,
                snapshot,
                host,
                std::sync::Arc::clone(graph),
            )
        });
    let host_binding = host_binding.filter(|_| pinned_tools.is_some());
    let graph_cache_authorized = || {
        host_binding
            .as_ref()
            .is_none_or(GitNexusBinding::cache_authorized)
    };
    let policy = ToolPolicy::from_review_sources(
        options.config,
        &strings(&repo_cfg["ignore"]),
        host_binding.clone(),
    );
    let mut routes = Vec::new();
    let number = options.number as i64;
    let open = if profile.verify && prior.is_some_and(|p| p.last_reviewed_sha.is_some()) {
        state.list_open_findings(repo, number)?
    } else {
        Vec::new()
    };
    let expected_bot = if open.is_empty() {
        None
    } else {
        tokio::select! {
            biased;
            _ = options.cancel.cancelled() => return Err(ABORTED.into()),
            identity = provider.current_user() => identity.ok(),
        }
    };
    let fix_context = prior
        .and_then(|p| p.last_reviewed_sha.as_deref())
        .filter(|_| !open.is_empty())
        .map(|old| FixCheckInput {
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
        });
    let open_finding_paths = open.iter().map(|finding| finding.file.clone()).collect();
    let planned_fix = match &fix_context {
        Some(context) => Some(fixcheck::prepare(context, open).await?),
        None => None,
    };
    let fix_contributors = planned_fix
        .as_ref()
        .map_or_else(Vec::new, fixcheck::PreparedFixCheck::contributors);
    let fix_inventory_runs =
        crate::stages::documentation::documentation_inventory_task_count(&fix_contributors);
    let fix_runs = fix_inventory_runs
        + planned_fix
            .as_ref()
            .map_or(0, fixcheck::PreparedFixCheck::planned);
    let delta =
        (pinned.scope == PrScope::Incremental && review_cfg["delta_classes"] == true).then(|| {
            crate::stages::delta::classify_scoped_delta_hunks(
                &input.hunks,
                pinned.delta_hunks.as_deref().unwrap_or(&input.hunks),
                &planned_fix
                    .as_ref()
                    .map_or_else(Vec::new, |fix| fix.locations()),
                pinned
                    .delta_unverifiable_files
                    .as_ref()
                    .unwrap_or(&BTreeSet::new()),
            )
        });
    let make_chunks = |treatment: &GateChunkTreatments| {
        if skipped.is_some() {
            return vec![];
        }
        if let Some(chunk) = &exact {
            return vec![chunk.clone()];
        }
        chunk_review_input(
            input,
            &rules.rules,
            ChunkLimits {
                max_files: profile.chunk_max_files as usize,
                max_diff_lines: profile.chunk_max_lines as usize,
            },
            treatment.apply(ChunkOptions {
                target_base_sha: Some(&pinned.target_base_sha),
                ..Default::default()
            }),
        )
    };
    let caller_risk = risk.as_ref().map(|risk| &risk.report);
    let mut baseline_chunks = make_chunks(&GateChunkTreatments::default());
    let caller_evidence = if exact.is_none() && !snapshot_options.admission_refused {
        config_context::callers(
            git,
            &pinned.prepared,
            &caller_input,
            &mut baseline_chunks,
            caller_context.as_ref(),
            caller_risk,
            options.cancel,
        )
        .await?
    } else {
        Default::default()
    };
    let baseline_docs = docs::chunks(
        profile.reviewers.contains(&Reviewer::Guidelines),
        git,
        &pinned.prepared,
        &baseline_chunks,
        options.cancel,
    )?;
    let baseline_input = ReviewPlanInput {
        chunks: &baseline_chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: profile
            .review_tests
            .unwrap_or(revu_core::types::ReviewTestsPolicy::Cheap),
        correctness_tests_model: &models[&ModelStage::CorrectnessTests],
        security_lens: review_cfg["security_mode"] == "lens",
        learnings: &[],
        documentation: baseline_docs.as_ref(),
        docs_contract: None,
        custom_agents: &custom_agents.agents,
        custom_reviewer,
        decisions: planning_decision.as_ref(),
        cancellation: &cancellation,
    };
    let baseline = decisions::baseline(&baseline_input).await;
    if skipped.is_none() {
        routes.extend(
            baseline
                .tasks
                .iter()
                .filter(|t| t.skip_reason.is_none())
                .map(|t| t.config.model),
        );
        routes.extend(
            ((gate_mode != Default::default()
                || delta.is_some()
                || options.config["decisions"]["gate"]["mode"] != "off")
                && profile.reviewers.contains(&Reviewer::Correctness))
            .then_some(models[&ModelStage::CorrectnessTests].as_str()),
        );
        routes.extend((profile.verify || walkthrough_enabled).then_some(verifier.as_str()));
        routes.extend((gate_mode != Default::default()).then_some(gate_model.as_str()));
    }
    if fix_runs > 0 {
        routes.push(verifier);
    }
    routes.sort_unstable();
    routes.dedup();
    let mut direct = create_runner(
        options.config,
        Worktree::bind_pr(
            pinned.prepared.cwd(),
            git,
            &raw.head_sha,
            &pinned.target_base_sha,
        )?,
        policy,
        pinned_tools,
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
    let owns = || guards.check();
    let dispatch = || guards.begin(Some(&input.head_sha));
    let spend = || {
        guards
            .spend
            .ok_or(crate::runner::admission::AdmissionError::Budget)?(Some(id))
    };
    let mut runner = direct.with_admission(runner_guards(&owns, &dispatch, guards.budget(&spend)));
    runner.freeze_routes(&routes)?;
    // Gather cancellable context before gate inference, so a QMD abort cannot
    // discard completed gate usage or task events.
    let qmd = if qmd_enabled && skipped.is_none() && !snapshot_options.admission_refused {
        let retrieval = config_context::qmd(
            &options.config["context"],
            (git, options.root, repo),
            &pinned.delta_context_input(input)?,
            env,
            options.cancel,
        )
        .await?;
        events.qmd_retrieved(retrieval.report.clone());
        Some(retrieval)
    } else {
        None
    };
    let gate_signature = runner.signature(gate_model, "gate");
    let mut gate_files =
        decisions::gate_files_input(input, &pinned.prepared, &selected.classifications, &routing);
    gate_files.open_finding_paths = open_finding_paths;
    let decisions::GateExecution {
        gate,
        stop: gate_stop,
        tokens: gate_tokens,
        refusal: gate_refusal,
    } = if skipped.is_none() && !snapshot_options.admission_refused {
        let gate_options = crate::stages::gate::GateOptions {
            mode: gate_mode,
            profile: &profile.name,
            force: options.force,
            repo,
            model: gate_model,
            signature: gate_signature.as_deref(),
            available: gate_signature.is_some(),
            decision: planning_decision.as_ref(),
            store: Some(event_state),
            cancellation: &cancellation,
        };
        let planned = if options.fresh || options.no_cache {
            let fresh = baseline
                .tasks
                .iter()
                .filter(|t| t.skip_reason.is_none())
                .count();
            ReviewPlan {
                fresh,
                fix_check: fix_runs,
                verify: profile.verify,
                walkthrough: walkthrough_enabled,
                ..Default::default()
            }
            .chargeable()
        } else {
            fix_runs
        };
        decisions::run_gate(
            &gate_files,
            &gate_options,
            &mut runner,
            task_timeout,
            options.cancel,
            CostGuardInput {
                force: options.force,
                planned,
                max_planned_runs: max_runs,
                max_cost,
                ..Default::default()
            },
        )
        .await?
    } else {
        Default::default()
    };
    if !options.cancel.is_cancelled() && !gate.verdicts.is_empty() {
        state.replace_gate_run_decisions(id, &gate.verdicts)?;
    }
    let gate_cost = GateCost::new(&gate);
    let gate_stages: Vec<_> = (gate.planned > 0)
        .then(|| gate_cost.input(gate_model))
        .into_iter()
        .collect();
    // Caller discovery for changed gate treatments is cancellable and runs
    // after inference. Preserve the completed gate accounting on that path.
    measured.gate(&gate);
    measured.cost = Some(aggregate_run_costs(&[], &models, &prices, &gate_stages));
    let treatment = GateChunkTreatments::new(input, &gate, gate_mode, delta.as_ref());
    let changed_roster = exact.is_none() && !treatment.is_empty();
    let mut treated_chunks = changed_roster.then(|| make_chunks(&treatment));
    let treated_evidence = if let Some(chunks) = &mut treated_chunks
        && !snapshot_options.admission_refused
    {
        Some(
            config_context::callers(
                git,
                &pinned.prepared,
                &caller_input,
                chunks,
                caller_context.as_ref(),
                caller_risk,
                options.cancel,
            )
            .await,
        )
    } else {
        None
    };
    let treated_evidence = match treated_evidence.transpose() {
        Ok(evidence) => evidence,
        Err(error) => {
            let plan = OutputPlan {
                chunks: baseline_chunks.len() as u64,
                reviewers: profile.reviewers.clone(),
                samples: profile.samples.clone(),
                review_runs: baseline
                    .tasks
                    .iter()
                    .filter(|task| task.skip_reason.is_none())
                    .count() as u64
                    + gate.planned as u64,
            };
            start(
                events,
                started,
                pinned,
                &profile,
                &plan,
                &json!({"chunks":[{"unavailable":"not-recorded"}]}),
            )?;
            for event in decisions::task_events(&gate, &gate_tokens, gate_model, &prices) {
                events.emit(&event)?;
            }
            return Err(error.into());
        }
    };
    let chunks = treated_chunks.as_ref().unwrap_or(&baseline_chunks);
    let treated_docs = if changed_roster {
        docs::chunks(
            profile.reviewers.contains(&Reviewer::Guidelines),
            git,
            &pinned.prepared,
            chunks,
            options.cancel,
        )?
    } else {
        None
    };
    let plan_input = ReviewPlanInput {
        chunks,
        documentation: if changed_roster {
            treated_docs.as_ref()
        } else {
            baseline_docs.as_ref()
        },
        ..baseline_input
    };
    let mut planned = if changed_roster {
        decisions::baseline(&plan_input).await
    } else {
        baseline
    };
    let runnable: Vec<_> = planned
        .tasks
        .iter()
        .filter(|task| task.skip_reason.is_none())
        .collect();
    use crate::context::{ContextProvider, GitContextProvider, LEAN_CTX_HINTS};
    let tool_hints = if options.config["context"]["provider"] == "gitnexus" {
        LEAN_CTX_HINTS
    } else {
        GitContextProvider::new(env).tool_hints()
    };
    let memory_submissions = std::sync::Mutex::new(Default::default());
    let qmd = qmd.map(|mut retrieval| {
        let evidence = retrieval.for_chunks(planned.tasks.iter().map(|task| task.chunk.as_ref()));
        events.qmd_retrieved(retrieval.report);
        evidence
    });
    let pack = InputPackContext {
        memory_submissions: Some(&memory_submissions),
        qmd_by_chunk: qmd.as_ref(),
        caller_evidence_by_chunk: caller_context
            .as_ref()
            .map(|_| treated_evidence.as_ref().unwrap_or(&caller_evidence)),
        evidence_read_budget: caller_context
            .as_ref()
            .and_then(|_| review_cfg["evidence_read_budget"].as_u64())
            .map(|n| n as usize),
        tool_hints: Some(tool_hints),
        classifications: Some(&classifications),
        full_hunks: Some(&selected.full_hunks),
        author_instructions: input.author_instructions.as_deref(),
        static_results: Some(&static_results),
        risk: risk.as_ref().map(|risk| &risk.report),
        recall: recall.as_ref(),
        linked: linked.as_ref(),
        ..Default::default()
    };
    let mut plan = OutputPlan {
        chunks: chunks.len() as u64,
        reviewers: profile.reviewers.clone(),
        samples: profile.samples.clone(),
        review_runs: runnable.len() as u64,
    };
    if skipped.is_some() {
        plan = empty_plan();
    }

    let check_graph_cache =
        snapshot.is_some() && !options.no_cache && profile.verify && skipped.is_none();
    let graph_context_identity = if check_graph_cache {
        let identity = crate::pipeline::pr_snapshot::cache_identity(
            &caller_input,
            snapshot.as_ref(),
            host_binding.as_ref(),
            options.cancel,
            graph,
        )
        .await;
        match identity {
            Ok(identity) => identity,
            Err(error) => {
                // Gate inference already ran, so report it before stopping.
                plan.review_runs += gate.planned as u64;
                start(
                    events,
                    started,
                    pinned,
                    &profile,
                    &plan,
                    &json!({"chunks":[{"unavailable":"not-recorded"}]}),
                )?;
                for event in decisions::task_events(&gate, &gate_tokens, gate_model, &prices) {
                    events.emit(&event)?;
                }
                return Err(error.into());
            }
        }
    } else {
        None
    };
    let graph_cache_invalid = check_graph_cache && graph_context_identity.is_none();
    let cache_args = PrepareLocalCache {
        input,
        repo,
        reviewers: &reviewers,
        rules: &rules.rules,
        context: pack,
        profile: &profile,
        verifier_model: verifier,
        verifier_effort: None,
        graph_context_identity: graph_context_identity.as_deref(),
        state: Some(state),
        no_cache: options.no_cache || graph_cache_invalid,
        fresh: options.fresh,
        signature_for: None,
        now: chrono::DateTime::<Utc>::from(std::time::SystemTime::now()),
        cancel: options.cancel,
    };
    let cache_args_for_lookup = || PrepareLocalCache {
        no_cache: cache_args.no_cache || !graph_cache_authorized(),
        ..cache_args
    };
    let cache = prepare_cache_for_runner_with_evidence_policy(
        &planned,
        &cache_args_for_lookup(),
        &runner,
        evidence_policy.restricted(),
        warn,
    )?;
    let routed = route_admitted_samples(
        &plan_input,
        &planned,
        &cache.reused_tasks,
        options.cancel,
        ReviewPlan {
            gate: gate.planned,
            fix_check: fix_runs,
            verify: profile.verify,
            walkthrough: walkthrough_enabled,
            ..Default::default()
        },
        CostGuardInput {
            force: options.force,
            max_planned_runs: max_runs,
            ..Default::default()
        },
    )
    .await?;
    // The graph grant may have been revoked while samples were routed.
    let mut cache = if routed.is_empty() && graph_cache_authorized() {
        cache
    } else {
        drop(cache);
        apply_second_samples(&mut planned, routed);
        prepare_cache_for_runner_with_evidence_policy(
            &planned,
            &cache_args_for_lookup(),
            &runner,
            evidence_policy.restricted(),
            warn,
        )?
    };
    if check_graph_cache && (graph_cache_invalid || !graph_cache_authorized()) {
        cache.accounting.cache.reason = Some("GitNexus graph unverified".into());
    }
    let runnable: Vec<_> = planned
        .tasks
        .iter()
        .filter(|task| task.skip_reason.is_none())
        .collect();
    plan.review_runs = runnable.len() as u64 + gate.planned as u64;
    let rerun = if skipped.is_some() || options.cancel.is_cancelled() {
        json!({"chunks":[{"unavailable":"not-recorded"}]})
    } else {
        rerun::record(state, id, repo, chunks, warn)
    };
    let manifests = if start(events, started, pinned, &profile, &plan, &rerun)? {
        crate::input::rerun::rerun_manifest_digests(&rerun)
    } else {
        BTreeMap::new()
    };
    measured.checkpoint_recall(state, id, warn);
    measured.cache(&cache.accounting);
    let doc_settings = docs::Settings::new(options.config, std::env::var("CONTEXT7_API_KEY").ok());
    let documentation = documentation_output(doc_settings.enabled, &[]);
    events.emit(&docs::updated(&documentation))?;
    for stage in ["static", "risk", "recall"] {
        events.emit(&json!({"type":"stage.completed","stage":stage}))?;
    }
    for event in decisions::task_events(&gate, &gate_tokens, gate_model, &prices) {
        events.emit(&event)?;
    }
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    if let Some(cause) = gate_stop {
        return Err(cause.into());
    }
    if options.format == OutputFormat::Text {
        let cap = crate::cli::plan_cap::plan_cap_text(input, chunks, &profile, &classifications);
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
            .map(|(reviewer, count)| format!("{} {count}", enum_text(reviewer)))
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
                    .entry((enum_text(task.config.reviewer), task.config.model))
                    .or_insert(0_u64) += 1;
            }
        }
        estimates
            .into_iter()
            .try_fold(0.0, |total, ((reviewer, model), instances)| {
                Some(
                    total
                        + median_task_cost(state, repo, &reviewer, model, &prices).unwrap_or_else(
                            |_| {
                                warn("Cost estimate unavailable: could not read task history");
                                None
                            },
                        )? * instances as f64,
                )
            })
    });
    let initial_plan = ReviewPlan {
        gate: gate.planned,
        fresh: plan.review_runs as usize,
        logical_review: planned.tasks.len(),
        fix_check: fix_runs,
        verify: profile.verify,
        walkthrough: walkthrough_enabled,
        findings: 0,
        inventory_runs: None,
    };
    let guard_input = CostGuardInput {
        estimated_cost,
        force: options.force,
        planned: initial_plan.chargeable(),
        max_planned_runs: max_runs,
        max_cost,
        ..Default::default()
    };
    measured.cost = Some(aggregate_run_costs(&[], &models, &prices, &gate_stages));
    if let Some(guard) = gate_refusal
        .or_else(|| initial_plan.guard(guard_input))
        .or_else(|| measured.observed(guard_input, false))
    {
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
    let post_review = ReviewPipeline {
        input,
        model: verifier,
        timeout: task_timeout,
        cancel: options.cancel,
    };
    let mut fix = fixcheck::FixCheckResult::default();
    let fix_inventory = if fix_inventory_runs > 0 {
        let (inventory, failures) = docs::inventory(
            &mut runner.fork()?,
            &doc_settings,
            &fix_contributors,
            pinned.prepared.cwd(),
            &post_review,
            docs::Scope::FixCheck,
        )
        .await;
        let attempted = inventory.as_ref().unwrap_or_else(|error| &error.partial);
        measured.stage(&attempted.accounting, &attempted.inventory.task_counts);
        let mut stages = gate_stages.clone();
        stages.push(
            attempted
                .accounting
                .cost_input("fix-documentation", verifier),
        );
        measured.cost = Some(aggregate_run_costs(&[], &models, &prices, &stages));
        for event in docs::task_events(attempted, &failures, verifier, &prices, "fix-documentation")
        {
            events.emit(&event)?;
        }
        if options.cancel.is_cancelled() {
            return Err(ABORTED.into());
        }
        let inventory = inventory?;
        if let Some(guard) = measured.observed(guard_input, false) {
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
        Some(inventory)
    } else {
        None
    };
    let (fix_inventory, fix_inventory_accounting) = fix_inventory.map_or_else(
        || (None, None),
        |run| (Some(run.inventory), Some(run.accounting)),
    );
    let failed_fix_inventory = fix_inventory
        .as_ref()
        .is_some_and(|inventory| inventory.task_counts.failed > 0);
    let mut review_costs = gate_stages;
    if let Some(accounting) = &fix_inventory_accounting {
        review_costs.push(accounting.cost_input("fix-documentation", verifier));
    }
    let mut fix_accounting = StageAccounting::default();
    let mut failed_fix_effect = false;
    let open = if let Some((context, prepared)) = fix_context.as_ref().zip(planned_fix) {
        let mut fix_runner = runner.fork()?;
        fix = fixcheck::execute(context, prepared, &mut fix_runner, verifier, fix_inventory).await;
        measured.fix(&fix);
        for attempt in &fix.attempts {
            fix_accounting.record(attempt, false);
        }
        measured.cost = Some(aggregate_run_costs(
            &[],
            &models,
            &prices,
            &[
                review_costs.as_slice(),
                &[fix_accounting.cost_input("fix-check", verifier)],
            ]
            .concat(),
        ));
        if let Some(error) = fix.stopped.take() {
            return Err(error.into());
        }
        if should_post
            && let Err(error) = fixcheck::apply_guarded_effects(
                context,
                state,
                options.state_path,
                id,
                &mut fix,
                guards,
            )
            .await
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
        if let Some(guard) = measured.observed(guard_input, false) {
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
            let role = enum_text(task.config.reviewer);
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
    if skipped.is_none() {
        events.emit(&json!({"type":"stage.started","stage":"review"}))?;
    }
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
    let observe = |task_id: &str, text: &str, count| {
        if event_state
            .put_reviewer_output(id, task_id, text, count)
            .is_err()
        {
            warn("Warning: reviewer output diagnostics not stored.");
        }
    };
    let review_options = ReviewRunOptions {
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
        on_reviewer_output: Some(&observe),
    };
    let included = std::cell::RefCell::default();
    let review = run_cached_reviews_with_qmd(
        &cache,
        &runner,
        &review_options,
        qmd.as_ref().map(|_| &included),
    )
    .await;
    events.qmd_included(included.into_inner().counts());
    let observed = match &review {
        Ok(review) => Some(review),
        Err(CachedReviewError::Stopped(error)) => Some(error.partial.as_ref()),
        Err(_) => None,
    };
    if let Some(observed) = observed {
        if skipped.is_none()
            && hindsight_enabled(options.config)
            && let Ok(counts) = memory_submissions.lock()
            && state
                .checkpoint_memory(id, MemoryCheckpoint::Reviewer(*counts))
                .is_err()
        {
            warn("Warning: reviewer memory diagnostics not stored.");
        }
        measured.skipped = reviewer_skips(observed);
        // Checkpoint the metadata before any later stage can refuse or abort.
        let summary = set_reviewer_metrics(
            &mut measured.reviewer_metrics,
            &observed.reviewer_instances,
            &measured.skipped,
        );
        let instances = state.replace_reviewer_instances(id, &observed.reviewer_instances);
        if summary.is_err() || instances.is_err() {
            warn("Warning: reviewer instance diagnostics not stored.");
        }
    }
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
    super::local_review::review_task_events(
        &review,
        &cache,
        &planned,
        &review_options,
        (&models, &prices),
        false,
        |event| events.emit(&event),
    )?;
    review_costs.push(fix_accounting.cost_input("fix-check", verifier));
    measured.cost = Some(aggregate_run_costs(
        &review.reviewer_instances,
        &models,
        &prices,
        &review_costs,
    ));
    if skipped.is_none() {
        events.emit(&json!({"type":"stage.completed","stage":"review","counts":{"findings":review.findings.len()}}))?;
    }
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    // Reserve an upper bound before dispatch. Memo hits and invalid locations may
    // reduce the actual verifier plan, but cannot add batches.
    let followups = ReviewFollowups::new(initial_plan, &review, false);
    let after_review = followups.plan;
    let guard_input = CostGuardInput {
        planned: after_review.chargeable(),
        estimated_cost: None,
        ..guard_input
    };
    if let Some(guard) = after_review.admit_post_review(
        guard_input,
        &measured
            .cost
            .as_ref()
            .expect("review accounting assigned")
            .totals,
        |count| {
            estimated_followups(
                count,
                runner.billing_for_model(verifier) != Some(revu_core::types::Billing::Subscription),
                verifier,
                &prices,
                Some(state),
                repo,
            )
        },
    ) {
        measured.counts.planned = measured.counts.planned.max(after_review.logical() as u64);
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
    let inventory_run = if !followups.contributors.is_empty() {
        let (inventory, failures) = docs::inventory(
            &mut runner.fork()?,
            &doc_settings,
            &followups.contributors,
            pinned.prepared.cwd(),
            &post_review,
            docs::Scope::Review,
        )
        .await;
        let attempted = inventory.as_ref().unwrap_or_else(|error| &error.partial);
        for event in docs::task_events(attempted, &failures, verifier, &prices, "documentation") {
            events.emit(&event)?;
        }
        measured.stage(&attempted.accounting, &attempted.inventory.task_counts);
        let stages = [
            review_costs.as_slice(),
            &[attempted.accounting.cost_input("documentation", verifier)],
        ]
        .concat();
        measured.cost = Some(aggregate_run_costs(
            &review.reviewer_instances,
            &models,
            &prices,
            &stages,
        ));
        if options.cancel.is_cancelled() {
            return Err(ABORTED.into());
        }
        let inventory = inventory?;
        if let Some(guard) = measured.observed(guard_input, true) {
            measured.counts.planned = measured.counts.planned.max(after_review.logical() as u64);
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
        Some(inventory)
    } else {
        None
    };
    if let Some(inventory) = &inventory_run {
        review_costs.push(inventory.accounting.cost_input("documentation", verifier));
    }
    let posted = state.posted_fingerprints(repo, options.number as i64)?;
    if skipped.is_none() && profile.verify {
        events.emit(&json!({"type":"stage.started","stage":"verify"}))?;
    }
    let verified = post_review
        .verify(
            &review,
            profile.verify,
            &runner,
            VerifyEvidence {
                learnings: &[],
                tool_hints,
                inventory: inventory_run.as_ref(),
                memo: (!evidence_policy.restricted()).then_some((state, repo)),
                decision: planning_decision.as_ref(),
                open_posted_fingerprints: Some(&open_posted),
            },
        )
        .await;
    let mut verified = match verified {
        Ok(verified) => verified,
        Err(CachedReviewError::Verification(error)) => {
            measured.verify(&error.partial);
            let cost = StageAccounting::from_verified(&error.partial);
            measured.cost = Some(aggregate_run_costs(
                &review.reviewer_instances,
                &models,
                &prices,
                &[
                    review_costs.as_slice(),
                    &[cost.cost_input("verifier", verifier)],
                ]
                .concat(),
            ));
            return Err(error.into());
        }
        Err(error) => return Err(error.into()),
    };
    for event in crate::stages::verify::task_events(&verified, verifier, &prices) {
        events.emit(&event)?;
    }
    measured.verify(&verified);
    let baseline = StageAccounting::from_verified(&verified);
    let review_cost = |verify: &StageAccounting| {
        let mut stages = review_costs.clone();
        stages.push(verify.cost_input("verifier", verifier));
        aggregate_run_costs(&review.reviewer_instances, &models, &prices, &stages)
    };
    measured.cost = Some(review_cost(&baseline));
    if options.format == OutputFormat::Text {
        for warning in &verified.warnings {
            warn(warning);
        }
    }
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    if let Some(guard) = measured.observed(guard_input, true) {
        measured.counts.planned = measured.counts.planned.max(after_review.logical() as u64);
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
    let retained = ReviewPipeline::retain_verified_findings(&mut verified);
    if skipped.is_none() && profile.verify {
        events.emit(
            &json!({"type":"stage.completed","stage":"verify","counts":{"findings":retained}}),
        )?;
    }
    let (merged, qualified) = ReviewPipeline::qualify(
        &cache,
        &review,
        &mut verified,
        inventory_run
            .as_ref()
            .map(|run| (run.inventory.clone(), run.lookup.clone())),
        !followups.contributors.is_empty(),
    );
    qualified.record(&observe);
    let accounting = if cache.active
        && review.complete
        && verified.complete
        && !has_failed_builtin(&static_results)
        && !fix.incomplete_threads
        && !failed_fix_effect
        && !failed_fix_inventory
        && fix.completed == fix.successful
        && !matches!(&snapshot, Some(SnapshotPreparation::Ready(binding)) if !binding.is_usable())
        && graph_cache_authorized()
    {
        let stamp = poll::now();
        write_review_cache(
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
            state,
            &runner,
            warn,
        )?
    } else {
        cache.accounting.clone()
    };
    measured.cache(&accounting);
    let mut findings = merged.findings;
    if options.format == OutputFormat::Text
        && let Some(note) = &qualified.diagnostic
    {
        warn(note);
    }
    findings.extend(
        static_results
            .iter()
            .flat_map(|result| result.findings.iter().cloned()),
    );
    findings.extend(
        risk.iter()
            .flat_map(|result| result.findings.iter().cloned()),
    );
    if skipped.is_none() {
        events.emit(&json!({"type":"stage.started","stage":"filter"}))?;
    }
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
    let mut verifier_accounting = baseline.clone();
    let mut verifier_tasks = verified.task_counts.clone();
    let mut all_tasks = measured.counts.clone();
    let observe = |usage: &StageAccounting| review_cost(usage).totals;
    let mut event_error = None;
    let result = post_review
        .filter(
            filter,
            skipped.is_none() && profile.verify,
            &merged.equivalence,
            &ToolPolicy::from_config(options.config),
            &mut runner.fork()?,
            &mut EquivalenceExecution {
                verifier: &mut verifier_accounting,
                verifier_tasks: &mut verifier_tasks,
                task_counts: &mut all_tasks,
                base_planned: guard_input.planned,
                max_planned_runs: if options.force { usize::MAX } else { max_runs },
                max_cost: max_cost.filter(|_| !options.force),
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
        measured.add(
            &attempt.usage,
            &TaskCounts::default(),
            reported,
            reported,
            1,
        );
    }
    measured.counts = all_tasks;
    // Match the final accounting ledger: gate, verification, current inventory,
    // then the historical lanes. Dispatch order remains inventory before verification.
    let mut final_costs = review_costs.clone();
    if profile.verify {
        let after_gate = usize::from(gate.planned > 0);
        if inventory_run.is_some() {
            let inventory = final_costs.pop().expect("current inventory cost");
            final_costs.insert(after_gate, inventory);
        }
        final_costs.insert(
            after_gate,
            verifier_accounting.cost_input("verifier", verifier),
        );
    }
    measured.cost = Some(aggregate_run_costs(
        &review.reviewer_instances,
        &models,
        &prices,
        &final_costs,
    ));
    if let Some(error) = event_error {
        return Err(error.into());
    }
    let duplicate = result?;
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    let guard_input = CostGuardInput {
        planned: guard_input.planned + duplicate.requests,
        ..guard_input
    };
    let aggregate =
        |costs: &[_]| aggregate_run_costs(&review.reviewer_instances, &models, &prices, costs);
    let required_costs = duplicate.required_accounting.as_ref().map(|required| {
        let mut costs = final_costs.clone();
        costs[usize::from(gate.planned > 0)] = required.cost_input("verifier", verifier);
        costs
    });
    let required = required_costs.as_ref().map(|costs| aggregate(costs).totals);
    let (guard, omit_walkthrough) = observed_cost::after_equivalence(
        &measured.cost.as_ref().expect("measured review cost").totals,
        required.as_ref(),
        guard_input.force,
        guard_input.max_cost,
        duplicate.related_limited,
    );
    if let Some(guard) = guard {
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
    let incomplete_equivalence = duplicate.status == "incomplete";
    let duplicate_stats = equivalence::stats(&duplicate, profile.verify, false);
    let filtered = duplicate.filtered;
    let duplicate = duplicate_stats;
    if skipped.is_none() {
        events.emit(&json!({"type":"stage.completed","stage":"filter","counts":{"findings":filtered.findings.len()}}))?;
    }
    let documentation = qualified.output_with_history(
        doc_settings.enabled,
        &filtered.findings,
        fix.documentation.as_ref(),
    );
    if options.format == OutputFormat::Text {
        warn(&format!(
            "Duplicate checking: {}; {} request(s), {} omitted pair(s).",
            duplicate["status"].as_str().unwrap_or_default(),
            duplicate["requests"],
            duplicate["omitted_pairs"]
        ));
    }
    if walkthrough_enabled && omit_walkthrough && options.format == OutputFormat::Text {
        warn(observed_cost::RELATED_LIMIT_WARNING);
    }
    let walkthrough_enabled = walkthrough_enabled && !omit_walkthrough;
    let (walkthrough, required_final) = if walkthrough_enabled {
        events.emit(&walkthrough_output::started())?;
        let mut session = runner.fork()?;
        match post_review.walkthrough(&mut session).await {
            Ok(walkthrough) => {
                measured.stage(&walkthrough.accounting, &TaskCounts::default());
                let input = [walkthrough.accounting.cost_input("walkthrough", verifier)];
                measured.cost = Some(aggregate(&[final_costs.as_slice(), &input].concat()));
                let required_final = required_costs
                    .map(|costs| aggregate(&[costs.as_slice(), &input].concat()).totals);
                events.emit(&walkthrough_output::completed(Some(&walkthrough)))?;
                if let Some(note) = &walkthrough.note
                    && options.format == OutputFormat::Text
                {
                    warn(note);
                }
                (walkthrough.rows, required_final)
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
                measured.cost = Some(aggregate_run_costs(
                    &review.reviewer_instances,
                    &models,
                    &prices,
                    &[
                        review_costs.as_slice(),
                        &[
                            verifier_accounting.cost_input("verifier", verifier),
                            accounting.cost_input("walkthrough", verifier),
                        ],
                    ]
                    .concat(),
                ));
                events.emit(&walkthrough_output::completed(None))?;
                return Err(error.into());
            }
        }
    } else {
        (None, None)
    };
    if options.cancel.is_cancelled() {
        return Err(ABORTED.into());
    }
    if walkthrough_enabled
        && let Some(guard) = observed_cost::after_walkthrough(
            &measured
                .cost
                .as_ref()
                .expect("measured walkthrough cost")
                .totals,
            required_final.as_ref(),
            guard_input.force,
            guard_input.max_cost,
        )
    {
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
    events.emit(&docs::updated(&documentation))?;
    let partial = !review.complete
        || !verified.complete
        || !verified.failures.is_empty()
        || fix.incomplete_threads
        || failed_fix_effect
        || failed_fix_inventory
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
    }
    stats["dropped_low"] = json!(filtered.dropped_low);
    stats["inline_overflow"] = json!(filtered.inline_overflow.len());
    stats["verifier_reused"] = json!(verified.reused);
    stats["invalid_verifier_locations"] = super::local_review::verifier_locations(&verified);
    if profile.verify {
        stats["unsure_downgraded"] = json!(
            filtered
                .findings
                .iter()
                .filter(
                    |finding| finding.verdict == revu_core::types::Verdict::Unsure
                        && finding.severity == revu_core::types::Severity::Low
                )
                .count()
        );
    }
    for field in [
        "bench_recall",
        "bench_precision",
        "bench_coverage",
        "bench_golden_digest",
        "bench_status",
    ] {
        stats[field] = Value::Null;
    }
    stats["attempts"] = json!(measured.attempts);
    stats["steps"] = json!(measured.usage.turns);
    stats["models"] = json!(models);
    stats["excluded"] = json!(selected.excluded);
    for note in &rules.diagnostics {
        push_base_rule_diagnostic(&mut diagnostics, note);
    }
    stats["selection_diagnostics"] = json!(diagnostics);
    if let Some(notice) = &rule_change_notice {
        stats["rule_change_notice"] = json!(notice);
    }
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
                stage: format!("review:{}", enum_text(observation.reviewer)),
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
    if skipped.is_none() {
        stats["duplicate_check"] = duplicate.clone();
    }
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
    if skipped.is_none() {
        events.emit(&json!({"type":"stage.started","stage":"post"}))?;
    }
    let displayed = qualified.for_output(&filtered.findings);
    let posted_count = if should_post {
        guards.check()?;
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
            status: enum_text(result.status),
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
        let comments = |items: &[Finding]| qualified.for_output(&routed(items));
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
                guards,
                pinned,
                provider,
                prior,
                run_id: id,
                profile: &profile.name,
                partial,
                static_pending,
                ci_tools: &ci_tools,
                overflow: &comments(&filtered.overflow),
                event_findings: &routed(&filtered.findings),
                finish,
                skipped_reason: skipped,
                git,
                summary: PrSummaryInput {
                    findings: &displayed,
                    inline: &comments(&filtered.inline),
                    nitpicks: &routed(&filtered.nitpicks),
                    outside_diff: &routed(&filtered.outside_diff),
                    inline_overflow: &routed(&filtered.inline_overflow),
                    unverified: &unverified,
                    approval: approval.as_ref(),
                    diagnostics: &diagnostics,
                    rule_change_notice: rule_change_notice.as_deref(),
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
                        gate: treatment.summary(&gate).as_ref(),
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
    measured.posted = should_post;
    // Publication has committed the reviewed pin and completed the run. Only
    // verified receipts from guarded fix effects can authorize this late drain.
    if should_post
        && !partial
        && !static_pending
        && !options.cancel.is_cancelled()
        && hindsight_enabled(options.config)
    {
        let counts = Box::pin(crate::memory::retention::drain_pr_retention(
            options.config,
            state,
            provider,
            &pinned.reference,
            &input.head_sha,
            id,
            &fix,
            hindsight_token(env),
            guards,
            options.cancel,
        ))
        .await;
        if state
            .checkpoint_memory(id, MemoryCheckpoint::Retention(counts))
            .is_err()
        {
            warn("Warning: memory retention diagnostics not stored.");
        }
    }
    if !should_post && options.format == OutputFormat::Text {
        for note in &diagnostics {
            warn(note);
        }
        if let Some(reason) = skipped {
            stdout.extend_from_slice(format!("Skipped review: {reason}\n\n").as_bytes());
        }
        let mut text = dry_run_text(
            &filtered.findings,
            filtered.inline.len(),
            filtered.overflow.len(),
            profile.verify,
        );
        if let Some(notice) = &rule_change_notice {
            text.push_str("\n\n");
            text.push_str(notice);
        }
        if verified.reused > 0 {
            text.push_str(&format!("\n\nVerifier memo reused: {}", verified.reused));
        }
        if let Some(line) = measured
            .cost
            .as_ref()
            .and_then(|accounting| estimated_cost_line(&accounting.totals))
        {
            text.push_str("\n\n");
            text.push_str(&line);
        }
        if options.fix_prompt {
            let prompt = render_terminal_fix_prompt(&FixPromptInput {
                repo,
                base: &input.base_sha,
                head: &input.head_sha,
                findings: &displayed,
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
        displayed,
        &measured.skipped,
        &stats,
        code,
        false,
        partial,
        Some(&documentation),
    )?;
    for finding in &filtered.findings {
        let mut event = json!({"type":"finding.added","finding":finding});
        if let Some(chunk) = merged.attributions.get(&finding.id)
            && let Some(digest) = manifests.get(chunk.as_str())
        {
            event["chunk_id"] = json!(chunk);
            event["manifest_digest"] = (*digest).clone();
        }
        if let Some(run_id) = merged.cache_runs.get(&finding.id) {
            event["cache_run_id"] = json!(run_id);
        }
        events.emit(&event)?;
    }
    if let Some(reason) = skipped {
        events.emit(&json!({"type":"run.skipped","reason":reason}))?;
    } else {
        events.emit(
            &json!({"type":"stage.completed","stage":"post","counts":{"posted":posted_count}}),
        )?;
    }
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
        &measured.skipped,
        &stats,
        2,
        false,
        false,
        None,
    )?;
    events.emit(&json!({"type":"run.completed","stats":stats,"exit_code":2}))?;
    Ok(2)
}

fn profile_for(
    options: &PrOptions<'_>,
    repository: Option<&Value>,
    inputs: Option<(&ReviewInput, &ReviewInput)>,
    risk: Option<&revu_core::types::RiskReport>,
    intent: Option<ReviewIntent>,
) -> Result<EffectiveProfile> {
    let explicit: Vec<_> = options.config["review_explicit_overrides"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let mut profile = resolve_profile(ResolveProfileInput {
        repo: repository,
        cli_profile: options.profile,
        automatic: intent.is_some_and(|intent| intent.automatic),
        ladder: true,
        risk,
        provider: options.config["context"]["provider"].as_str(),
        explicit_review_overrides: inputs.map(|_| explicit.as_slice()),
        input: inputs.map(|(raw, _)| ReviewScope {
            changed_files: &raw.changed_files,
            hunks: &raw.hunks,
        }),
        security_files: inputs.map_or(&[], |(_, selected)| selected.changed_files.as_slice()),
        ..ResolveProfileInput::new(options.config)
    })?;
    if let Some(samples) = intent.and_then(|intent| intent.correctness_samples) {
        profile.samples.correctness = u64::from(samples);
    }
    Ok(profile)
}

fn start(
    events: &mut Events<'_>,
    started: &mut bool,
    pinned: &PreparedPrInput,
    profile: &EffectiveProfile,
    plan: &OutputPlan,
    rerun: &Value,
) -> Result<bool> {
    let input = &pinned.prepared.input;
    let mut event = json!({"type":"run.started","mode":"pr","repo":pinned.reference.repo,"profile":profile.name,"reason":profile.reason,
        "plan":plan,"base_sha":input.base_sha,"head_sha":input.head_sha,
        "scope":match pinned.scope {PrScope::Full=>"full",PrScope::Incremental=>"incremental"},"scope_reason":pinned.scope_reason,"rerun":rerun});
    // The sink attaches an ISO millisecond timestamp and a UUID.
    let envelope =
        r#","ts":"0000-00-00T00:00:00.000Z","run_id":"00000000-0000-4000-8000-000000000000""#;
    let fits =
        event.to_string().len() + envelope.len() <= crate::output::protocol::MAX_OUTPUT_EVENT_BYTES;
    if !fits {
        event["rerun"] = json!({"chunks":[{"unavailable":"too-large"}]});
    }
    events.emit(&event)?;
    *started = true;
    Ok(fits)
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
    skipped: &ReviewerSkippedStats,
    stats: &Value,
    code: u8,
    no_op: bool,
    partial: bool,
    documentation: Option<&crate::output::documentation::DocumentationOutput>,
) -> Result<()> {
    if options.format == OutputFormat::Json {
        let input = &pinned.prepared.input;
        let documentation = if let Some(documentation) = documentation {
            Some(serde_json::to_value(documentation)?)
        } else if !no_op {
            Some(serde_json::to_value(documentation_output(
                options.config["documentation"]["enabled"]
                    .as_bool()
                    .unwrap_or_default(),
                &[],
            ))?)
        } else {
            None
        };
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
                skipped: skipped.clone(),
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

fn scope_name(scope: PrScope) -> &'static str {
    match scope {
        PrScope::Full => "full",
        PrScope::Incremental => "incremental",
    }
}

fn pending_rule_notice(changes: &[PreparedChange]) -> Option<String> {
    let is_rule = |path: Option<&str>| {
        path.and_then(|path| path.rsplit('/').next())
            .is_some_and(|name| REPO_CONFIG_FILES.contains(&name))
    };
    let (mut added, mut changed, mut deleted) = (0, 0, 0);
    for change in changes {
        let old = is_rule(change.old_path.as_deref());
        let new = is_rule(change.new_path.as_deref());
        match change.status {
            ChangeStatus::Added | ChangeStatus::Copied => added += usize::from(new),
            ChangeStatus::Modified => changed += usize::from(new),
            ChangeStatus::Deleted => deleted += usize::from(old),
            ChangeStatus::Renamed => {
                added += usize::from(new);
                deleted += usize::from(old);
            }
        }
    }
    (added + changed + deleted > 0).then(|| format!(
        "Review rule files: {added} added, {changed} changed, {deleted} deleted. Path filters, path instructions and their documents come from the merge base; changes to them take effect after merge."
    ))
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
            enum_text(finding.severity),
            terminal_line(&finding.file),
            finding.line,
            terminal_line(&finding.title),
            render_verifier_uncertainty(finding)
        )
    }));
    lines.join("\n")
}

fn hindsight_token(env: &ChildEnv) -> Option<&str> {
    env.get(std::ffi::OsStr::new("HINDSIGHT_API_KEY"))?.to_str()
}

#[derive(Default)]
struct Accounting {
    posted: bool,
    usage: RunUsage,
    counts: TaskCounts,
    known_cost: f64,
    incomplete_cost: bool,
    cost: Option<UsageCostTotals>,
    attempts: usize,
    cache: Option<revu_core::types::CacheAccounting>,
    prefix: Option<(u64, u64)>,
    static_checks: Vec<revu_core::types::StaticCheckStat>,
    skipped: ReviewerSkippedStats,
    reviewer_metrics: RunMetrics,
    recall: Option<RecallCounts>,
}

impl Accounting {
    fn checkpoint_recall(&mut self, state: &StateDb, id: &str, warn: &dyn Fn(&str)) {
        if let Some(counts) = self.recall.take()
            && state
                .checkpoint_memory(id, MemoryCheckpoint::Recall(counts))
                .is_err()
        {
            warn("Warning: memory recall diagnostics not stored.");
        }
    }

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
    fn gate(&mut self, gate: &crate::stages::gate::GateResult) {
        self.add(
            &gate.usage,
            &gate.task_counts(),
            gate.cost_reported,
            gate.cost_reported,
            gate.attempts.len(),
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
        self.prefix = crate::stages::review::prefix_cache_measurement(&stage.reviewer_instances);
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
    fn observed(
        &self,
        input: CostGuardInput,
        post_review: bool,
    ) -> Option<revu_core::cost_guard::CostGuardDecision> {
        self.cost.as_ref().and_then(|accounting| {
            observed_cost::guard(&accounting.totals, input.force, input.max_cost, post_review)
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
            stats["cost_usd"] = json!(
                total
                    .unpriced_models
                    .is_empty()
                    .then_some(total.cost.cost_usd)
            );
            if total.cache_detail_complete != Some(false) {
                stats["cached_input_tokens"] = json!(total.tokens_cache_read);
            }
            stats["cost_complete"] = json!(total.cost.cost_complete);
            if let Some(estimate) = total.cost.cost_estimated_usd.filter(|v| *v > 0.0) {
                stats["cost_estimated_usd"] = json!(estimate);
            }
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
            instance_stats_json: self.reviewer_metrics.instance_stats_json.clone(),
            skipped_json: self.reviewer_metrics.skipped_json.clone(),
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

#[cfg(test)]
mod terminal_tests {
    use super::*;

    #[test]
    fn pr_terminal_sanitizes_findings_without_changing_wire_data() {
        let finding: Finding = serde_json::from_value(json!({
            "id":"fixture", "source":"correctness", "kind":"bug", "severity":"high",
            "file":"src/a<b>|`\n\t\u{1b}[2J.rs", "line":3,
            "title":"bad\r\u{07}\u{9b}title|`<>", "body":"expected\ractual\r\nnext", "suggestion":"first\rsecond", "confidence":1.0, "verdict":"real"
        }))
        .unwrap();
        let before = serde_json::to_value(&finding).unwrap();
        let text = dry_run_text(std::slice::from_ref(&finding), 1, 0, true);
        assert_eq!(
            text,
            "Dry run: 1 findings (1 inline, 0 summary).\nhigh src/a<b>|`[U+000A][U+0009][U+001B][2J.rs:3 bad[U+000D][U+0007][U+009B]title|`<>"
        );
        let input = FixPromptInput {
            repo: "owner/repo",
            base: "base",
            head: "head",
            findings: std::slice::from_ref(&finding),
            outcomes: None,
        };
        let prompt = render_terminal_fix_prompt(&input);
        assert!(
            prompt.contains(
                "Review comment at @src/a<b>|`[U+000A][U+0009][U+001B][2J.rs around lines 3 - 3:"
            ),
            "{prompt}"
        );
        assert!(
            prompt.contains("\nbad[U+000D][U+0007][U+009B]title|`<>\n[Title: control or malformed Unicode characters"),
            "{prompt}"
        );
        assert!(
            prompt.contains("expected[U+000D]actual\nnext\n[Body:"),
            "{prompt}"
        );
        assert!(
            prompt.contains("first[U+000D]second\n[Suggestion:"),
            "{prompt}"
        );
        assert!(!prompt.chars().any(|c| c.is_control() && c != '\n'));
        let plain = crate::output::fix_prompt::render_fix_prompt(&input);
        assert!(plain.contains("expected\ractual\r\nnext\nfirst\rsecond\n"));
        assert_eq!(serde_json::to_value(&finding).unwrap(), before);

        let crlf = Finding {
            body: "expected\r\nactual".into(),
            suggestion: Some("first\r\nsecond".into()),
            ..finding.clone()
        };
        let prompt = render_terminal_fix_prompt(&FixPromptInput {
            findings: &[crlf],
            ..input
        });
        assert!(
            prompt.contains("expected\nactual\nfirst\nsecond\n"),
            "{prompt}"
        );
        assert!(!prompt.contains("[Body:"), "{prompt}");
        assert!(!prompt.contains("[Suggestion:"), "{prompt}");
    }
}
