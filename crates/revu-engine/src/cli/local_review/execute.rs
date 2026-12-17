use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

use revu_core::{
    config::resolve_repo_runtime_config,
    cost::{Prices, aggregate_run_costs, real_spend_cost},
    cost_guard::{CostGuardInput, select_cost_guard},
    model_overrides::{model_for_reviewer, resolve_effective_models},
    output::wire::OutputFormat,
    plan_guard::{PostReviewPlan, planned_run_count},
    profile::{ResolveProfileInput, ReviewScope, resolve_profile},
    types::{ModelStage, Reviewer, RiskReport, Status, TaskCounts},
};
use serde_json::{Value, json};

use crate::{
    cli::{
        local_cache::{
            CachedReviewError, PersistLocalCache, PrepareLocalCache, build_cache_for_runner,
            merge_findings, persist_cache_for_runner, prepare_cache_for_runner, run_cached_reviews,
            verify_cached_reviews,
        },
        local_cache_fresh::BuildFreshCacheGroups,
        local_learnings::Projection,
        local_runtime::{CallbackError, LocalRun},
        run_completion::Stage,
        strings,
    },
    input::{
        chunk::{ChunkLimits, ChunkOptions, ReviewChunk, chunk_review_input},
        git::local::PreparedInput,
        pack::InputPackContext,
        recorded_input::build_recorded_run_input,
        rerun::{RerunManifestV3, rerun_manifest_v3_digest},
        reviewed_source::{load_reviewed_sources, read_reviewed_source},
        scan::{ScanExclusion, ScanFile, scan_review_chunks},
        selection::{
            PathExclusion, SelectionOptions, TrivialChangeSource, TrivialMode, TrivialReason,
            detect_trivial_change, effective_review_ignore, select_review_input,
        },
    },
    memory::{file::FileMemory, learning_context::LearningMode, learnings::LearningStore},
    output::{
        cost_cache::render_cache_diagnostic,
        documentation::DocumentationOutput,
        fix_prompt::{FixPromptInput, render_fix_prompt},
        protocol::OutputPlan,
        report::{ReportOptions, has_at_or_above, render_terminal, write_markdown_report},
        summary::{FooterOptions, ProfileOptions},
    },
    providers::{build_context_provider, build_memory_provider, recall_review},
    rules::coderabbit::{MatchRulesOptions, match_rules_with_diagnostics},
    runner::{
        admission::AdmissionGuards, contracts::Runner, decision::DecisionCancellation,
        direct::create_runner,
    },
    stages::{
        filter::{FilterInput, filter_findings},
        review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, plan_review_tasks,
        },
        risk::{RiskStageResult, run_risk_stage},
        r#static::{
            StaticStageOptions, has_failed_builtin, project_static_checks, run_static_stage,
        },
        verify::{VerifyMemoContext, VerifyOptions, VerifyStageResult},
    },
    state::db::transactions::{FinishRun, RunStatus},
    tools::policy::{ToolPolicy, Worktree},
};

use super::{
    Mode, Options, ResultReport, evidence, outcome, review_error,
    wire::{Events, now, report_error},
};

pub(super) struct PreparedScope<'a> {
    pub root: &'a Path,
    pub exact: Option<&'a ReviewChunk>,
    pub scan: Option<(&'a [ScanFile], &'a [ScanExclusion])>,
}

pub(super) async fn review(
    opts: &Options<'_>,
    run: &LocalRun<'_>,
    prepared: &PreparedInput,
    scope: PreparedScope<'_>,
    events: &mut Events<'_, '_>,
    diagnostic: &dyn Fn(&str),
    after_report: impl AsyncFnOnce(&ResultReport) -> Result<(), CallbackError>,
) -> Result<ResultReport, CallbackError> {
    let PreparedScope { root, scan, exact } = scope;
    let human = |s: &str| {
        if opts.format == OutputFormat::Text {
            diagnostic(s);
        }
    };
    let progress = |stage: &str, phase: &str| {
        if !opts.quiet {
            human(&format!("Stage {stage} {phase}"));
        }
    };
    let config = opts.config;
    let configured = config["repos"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| {
            item["path"]
                .as_str()
                .is_some_and(|p| Path::new(p).canonicalize().is_ok_and(|p| p == opts.repo))
        });
    let (runtime, runtime_notes) =
        resolve_repo_runtime_config(config, configured, opts.repo).map_err(review_error)?;
    for note in &runtime_notes {
        human(note);
    }
    let runtime_value = runtime.as_ref().unwrap_or(&Value::Null);
    let repo_ignore = strings(&runtime_value["ignore"]);
    let global_ignore = config["review"]["ignore"]
        .as_array()
        .map(|_| strings(&config["review"]["ignore"]));
    let full_hunks = strings(&runtime_value["full_hunks"]);
    let selection_options = SelectionOptions {
        review_ignore: global_ignore.as_deref(),
        repo_ignore: &repo_ignore,
        full_hunks: &full_hunks,
    };
    let ignore = effective_review_ignore(&selection_options);
    let original = &prepared.input;
    let selected = select_review_input(opts.git, original, selection_options);
    let input = &selected.input;
    let mut exclusions: BTreeMap<String, PathExclusion> = selected
        .excluded
        .into_iter()
        .map(|e| (e.file.clone(), e))
        .collect();
    if let Some((_, excluded)) = scan {
        for entry in excluded {
            let reason = json!(entry.reason);
            exclusions.insert(
                entry.file.clone(),
                PathExclusion {
                    file: entry.file.clone(),
                    source: format!("scan:{}", reason.as_str().unwrap_or_default()),
                },
            );
        }
    }
    let exclusions = exclusions.into_values().collect::<Vec<_>>();
    let mut diagnostics = runtime_notes;
    diagnostics.extend(selected.diagnostics);
    let resolved = match_rules_with_diagnostics(
        opts.git,
        prepared.cwd(),
        &input.changed_files,
        config["review"]["doc_inline_tokens"]
            .as_u64()
            .unwrap_or_default() as usize,
        MatchRulesOptions {
            base_sha: Some(&input.base_sha),
            agents_md_rules: config["review"]["agents_md_rules"].as_bool(),
        },
    )
    .map_err(review_error)?;
    diagnostics.extend(resolved.diagnostics);
    let rules = resolved.rules;
    let trivial = detect_trivial_change(
        opts.git,
        original,
        (exact.is_none()).then_some(TrivialChangeSource {
            mode: match opts.mode {
                Mode::Scan => TrivialMode::Scan,
                Mode::Changes | Mode::Staged => TrivialMode::Staged,
                _ => TrivialMode::RevisionPair,
            },
            base_sha: Some(&original.base_sha),
            head_sha: Some(&original.head_sha),
        }),
    );
    diagnostics.extend(trivial.diagnostics);
    let empty_risk = RiskReport {
        entries: vec![],
        summary: String::new(),
        status: Status::Ok,
        notes: None,
    };
    let context = build_context_provider(
        config,
        opts.env,
        None,
        Arc::new(AtomicBool::new(false)),
        false,
        None,
    )
    .context;
    progress("risk", "start");
    let risk = if trivial.reason.is_some() || input.hunks.is_empty() {
        RiskStageResult {
            report: empty_risk,
            findings: vec![],
        }
    } else {
        run_risk_stage(input, &*context, Some(&selected.classifications))
    };
    progress("risk", "end");
    let profile = resolve_profile(ResolveProfileInput {
        repo: runtime.as_ref(),
        cli_profile: opts.profile.or(scan.is_some().then_some("scan")),
        risk: Some(&risk.report),
        provider: Some(context.name()),
        input: Some(ReviewScope {
            changed_files: &original.changed_files,
            hunks: &original.hunks,
        }),
        ..ResolveProfileInput::new(config)
    })
    .map_err(review_error)?;
    run.check_cancelled()?;
    let models = resolve_effective_models(config, opts.model_overrides).map_err(review_error)?;
    let mode = if runtime_value["learnings"] == "repo" {
        LearningMode::Repo
    } else {
        LearningMode::User
    };
    let memory = if scan.is_none() {
        Some(build_memory_provider(
            config,
            FileMemory::new(
                LearningStore::for_repo(mode, run.repo, root, opts.config_home)
                    .map_err(review_error)?,
            ),
            run.repo,
            None,
            opts.env
                .get(std::ffi::OsStr::new("HINDSIGHT_API_KEY"))
                .and_then(|v| v.to_str()),
            human,
        ))
    } else {
        None
    };
    let projection = memory.as_ref().map_or_else(Projection::default, |memory| {
        Projection::load(
            &**memory,
            opts.git,
            run.repo,
            (root, opts.repo),
            opts.config_home,
            mode == LearningMode::User,
            &human,
        )
    });
    let learnings = LearningStore::match_loaded(&projection.learnings, &input.changed_files, None);
    if let Some(chunk) = exact
        && (input.hunks.is_empty() || !exclusions.is_empty() || input.hunks != chunk.input.hunks)
    {
        return Err(review_error(
            "recorded chunk no longer matches repository selection",
        ));
    }
    let skip = if input.hunks.is_empty() {
        Some("no reviewable changes")
    } else if !opts.force {
        trivial.reason.map(|reason| match reason {
            TrivialReason::WhitespaceOnly => "whitespace-only",
            TrivialReason::DependencyVersionOnly => "dependency-version-only",
        })
    } else {
        None
    };
    if exact.is_some()
        && let Some(reason) = skip
    {
        return Err(review_error(format!(
            "recorded chunk cannot be reviewed: {reason}"
        )));
    }
    let limits = ChunkLimits {
        max_files: profile.chunk_max_files as usize,
        max_diff_lines: profile.chunk_max_lines as usize,
    };
    let cancelled = || run.cancel.is_cancelled();
    let chunks = if skip.is_some() {
        vec![]
    } else if let Some(chunk) = exact {
        vec![chunk.clone()]
    } else if let Some((files, _)) = scan {
        scan_review_chunks(input, files, limits, None)
    } else {
        let reader = prepared.source_reader(opts.git);
        let sources = load_reviewed_sources(
            &input.hunks,
            |path| {
                read_reviewed_source(
                    &reader,
                    path,
                    &input.hunks,
                    Duration::from_secs(10),
                    Some(&cancelled),
                )
            },
            Some(&cancelled),
        )
        .map_err(review_error)?;
        chunk_review_input(
            input,
            &rules,
            limits,
            ChunkOptions {
                sources: Some(&sources),
                ..Default::default()
            },
        )
    };
    let reviewers: Vec<_> = profile
        .reviewers
        .iter()
        .map(|&reviewer| {
            let stage = stage_for(reviewer);
            let key = json!(stage);
            ReviewConfig {
                reviewer,
                model: model_for_reviewer(
                    stage,
                    &models,
                    Some(profile.correctness_model),
                    opts.model_overrides,
                )
                .unwrap_or_default(),
                effort: serde_json::from_value(
                    config["review"]["reviewer_effort"][key.as_str().unwrap_or_default()].clone(),
                )
                .ok(),
                required: reviewer == Reviewer::Correctness,
                timeout: None,
                max_turns: None,
            }
        })
        .collect();
    let verifier_model = models.get(&ModelStage::Verifier).map_or("", String::as_str);
    let tests_model =
        if profile.correctness_model == revu_core::types::CorrectnessModel::CorrectnessTests {
            model_for_reviewer(
                ModelStage::Correctness,
                &models,
                Some(profile.correctness_model),
                opts.model_overrides,
            )
            .unwrap_or_default()
        } else {
            models
                .get(&ModelStage::CorrectnessTests)
                .map_or("", String::as_str)
        };
    let routing = ReviewRouting {
        single_sample_correctness: scan.is_some(),
        risk: Some(&risk.report),
        rules: rules.clone(),
        ..Default::default()
    };
    let decision_cancel = DecisionCancellation::default();
    let planned = plan_review_tasks(&ReviewPlanInput {
        chunks: &chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: profile
            .review_tests
            .unwrap_or(revu_core::types::ReviewTestsPolicy::Cheap),
        correctness_tests_model: tests_model,
        security_lens: config["review"]["security_mode"] == "lens",
        learnings: &learnings,
        documentation: None,
        docs_contract: None,
        custom_agents: &[],
        custom_reviewer: None,
        decisions: None,
        cancellation: &decision_cancel,
    })
    .await;
    let mut plan = OutputPlan {
        chunks: chunks.len() as u64,
        reviewers: profile.reviewers.clone(),
        samples: profile.samples.clone(),
        review_runs: planned
            .tasks
            .iter()
            .filter(|task| task.skip_reason.is_none())
            .count() as u64,
    };
    if skip.is_some() {
        plan.reviewers.clear();
        plan.samples = super::wire::zero_samples();
    }
    let runner_env = opts.env.clone();
    let mut runner = create_runner(
        config,
        Worktree::bind(prepared.cwd()).map_err(review_error)?,
        ToolPolicy::new(&ignore, None),
        None,
        Box::new(move |key| {
            runner_env
                .get(std::ffi::OsStr::new(key))
                .and_then(|value| value.to_str())
                .map(str::to_owned)
        }),
    )
    .map_err(review_error)?
    .with_admission(AdmissionGuards::default());
    if skip.is_none() {
        let routes: BTreeSet<_> = planned
            .tasks
            .iter()
            .filter(|t| t.skip_reason.is_none())
            .map(|t| t.config.model)
            .chain(profile.verify.then_some(verifier_model))
            .collect();
        runner
            .freeze_routes(&routes.into_iter().collect::<Vec<_>>())
            .map_err(review_error)?;
    }
    let rerun = if scan.is_some() {
        json!({ "chunks": [{"unavailable":"not-recorded"}] })
    } else if skip.is_some() {
        json!({ "chunks": [] })
    } else if run.state().is_none() {
        json!({ "chunks": [{"unavailable":"storage-unavailable"}] })
    } else {
        match build_recorded_run_input(&chunks) {
            Ok(recorded)
                if original.mode != revu_core::types::ReviewMode::Staged
                    || original.source_snapshot.is_some() =>
            {
                match run.record_input(&recorded) {
                    Ok(Some(input_ref)) => {
                        let manifests = recorded
                            .chunks
                            .iter()
                            .map(|record| RerunManifestV3 {
                                version: 3,
                                digest: rerun_manifest_v3_digest(&input_ref, &record.chunk.id),
                                input_ref: input_ref.clone(),
                                chunk_id: record.chunk.id.clone(),
                            })
                            .collect::<Vec<_>>();
                        json!({ "chunks": manifests })
                    }
                    Err(CallbackError::Cancelled) => return Err(CallbackError::Cancelled),
                    Ok(None) | Err(_) => {
                        json!({ "chunks": [{"unavailable":"storage-unavailable"}] })
                    }
                }
            }
            _ => json!({ "chunks": [{"unavailable":"storage-unavailable"}] }),
        }
    };
    events.start(json!({ "type": "run.started", "mode": opts.mode.as_str(), "repo": run.repo, "profile": profile.name,
        "reason": profile.reason, "plan": plan, "base_sha": input.base_sha, "head_sha": input.head_sha, "rerun": rerun }))?;
    let manifest_digests: BTreeMap<_, _> = rerun["chunks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|manifest| Some((manifest["chunk_id"].as_str()?, &manifest["digest"])))
        .collect();
    let documentation = DocumentationOutput::empty(
        config["documentation"]["enabled"]
            .as_bool()
            .unwrap_or_default(),
    );
    events.emit(json!({ "type": "documentation.updated", "documentation": documentation }))?;
    progress("static", "start");
    let checks = &config["checks"];
    let static_configs: Vec<_> =
        serde_json::from_value(runtime_value["static"].clone()).unwrap_or_default();
    let static_results = run_static_stage(
        &static_configs,
        input,
        StaticStageOptions {
            builtin_input: Some(original),
            config_syntax: checks["config_syntax"].as_bool(),
            secrets: checks["secrets"].as_bool(),
            osv_packages: &strings(&checks["osv_packages"]),
            osv_transport: None,
            vcs: None,
            repo_slug: None,
            process: None,
            temp_root: Some(opts.tmp),
            cancel: Some(run.cancel),
        },
    )
    .await
    .map_err(|_| CallbackError::Cancelled)?;
    let static_checks = project_static_checks(&static_results);
    progress("static", "end");
    events.stage("static", "completed", None)?;
    let classes = selected
        .classifications
        .iter()
        .map(|(file, class)| {
            (
                file.clone(),
                json!(class).as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let hints = context.tool_hints();
    let recall = if skip.is_none() {
        progress("recall", "start");
        let state = run.state();
        let queries = crate::stages::recall::build_recall_queries(
            input,
            rules.values().flatten().map(|rule| rule.rule_id.as_str()),
        );
        let fetch = recall_review(
            config,
            state.as_deref(),
            run.repo,
            &queries,
            opts.env
                .get(std::ffi::OsStr::new("HINDSIGHT_API_KEY"))
                .and_then(|v| v.to_str()),
        );
        let result = tokio::select! {
            biased;
            _ = run.cancel.cancelled() => return Err(CallbackError::Cancelled),
            result = fetch => result,
        };
        progress("recall", "end");
        result
    } else {
        None
    };
    let pack = InputPackContext {
        classifications: Some(&classes),
        full_hunks: Some(&selected.full_hunks),
        risk: Some(&risk.report),
        static_results: Some(&static_results),
        learnings: &learnings,
        author_instructions: if exact.is_some() {
            input.author_instructions.as_deref()
        } else {
            opts.prompt
        },
        recall: recall
            .as_ref()
            .filter(|recall| !recall.hits.is_empty() || !recall.notes.is_empty()),
        tool_hints: Some(hints),
        ..Default::default()
    };
    let timeout = Duration::from_millis(
        config["engine"]["task_timeout_ms"]
            .as_u64()
            .unwrap_or(120_000),
    );
    let run_options = ReviewRunOptions {
        input,
        rules: &rules,
        profile: &profile,
        pack,
        run_id: Some(run.id),
        cancel: run.cancel,
        timeout,
        max_parallel: None,
        reused: None,
        build_pack: None,
    };
    let verifier_effort = json!(profile.verifier_effort);
    // Tool reads are not limited to the hunk or its rendered prompt.
    let tool_snapshot = format!(
        "local-tool-tree/v1:{}:{}",
        prepared.reviewed_tree,
        original
            .source_snapshot
            .as_ref()
            .map_or("", |s| s.digest.as_str()),
    );
    let cache = {
        let state = run.state();
        prepare_cache_for_runner(
            &planned,
            &PrepareLocalCache {
                input,
                repo: run.repo,
                reviewers: &reviewers,
                rules: &rules,
                context: pack,
                profile: &profile,
                verifier_model,
                verifier_effort: verifier_effort.as_str(),
                graph_context_identity: Some(&tool_snapshot),
                state: state
                    .as_deref()
                    .map(|db| db as &dyn crate::state::db::chunk_cache::CacheState),
                no_cache: opts.no_cache || scan.is_some(),
                fresh: opts.fresh,
                signature_for: None,
                now: super::wire::utc_now(),
                cancel: run.cancel,
            },
            &runner,
            human,
        )
        .map_err(|_| CallbackError::Cancelled)?
    };
    let fresh = cache
        .accounting
        .tasks_total
        .saturating_sub(cache.accounting.tasks_reused) as usize;
    let walkthrough = config["review"]["walkthrough"].as_bool().unwrap_or(false);
    let max_planned = config["review"]["max_planned_runs"]
        .as_u64()
        .unwrap_or(u64::MAX) as usize;
    let max_cost = config["review"]["max_cost_usd"].as_f64();
    let prices: Prices = serde_json::from_value(config["prices"].clone()).unwrap_or_default();
    let mut accounting = aggregate_run_costs(&[], &models, &prices, &[]);
    let mut chargeable = planned_run_count(
        0,
        PostReviewPlan {
            verify: profile.verify,
            fresh_review_runs: fresh,
            walkthrough,
            ..Default::default()
        },
    );
    let mut stats = outcome::stats(
        &accounting,
        &cache.accounting,
        &models,
        &static_checks,
        TaskCounts {
            planned: chargeable as u64,
            completed: 0,
            successful: 0,
            failed: 0,
        },
        (0, 0),
        0,
    );
    events.stats(&stats);
    let mut review = None;
    let mut verified = VerifyStageResult::default();
    let output = outcome::OutputContext {
        mode: opts.mode,
        run,
        input,
        profile: &profile,
        plan: &plan,
        documentation: &documentation,
    };
    if skip.is_none() {
        events.stage("risk", "completed", None)?;
        events.stage("recall", "completed", None)?;
        if let Some(recall) = &recall
            && !matches!(recall.status, crate::memory::hindsight::HindsightStatus::Ok)
        {
            let status = json!(recall.status);
            human(&format!(
                "Memory {}: {}",
                status.as_str().unwrap_or("unavailable"),
                recall
                    .notes
                    .iter()
                    .map(|note| super::wire::bounded(note))
                    .collect::<Vec<_>>()
                    .join("; ")
            ));
        }
        human(&outcome::plan_text(
            &profile,
            &plan,
            &planned,
            timeout,
            &exclusions,
            &diagnostics,
        ));
        if let Some(guard) = select_cost_guard(CostGuardInput {
            force: opts.force,
            planned: chargeable,
            max_planned_runs: max_planned,
            max_cost,
            estimated_cost: max_cost.and_then(|_| {
                evidence::estimate_cost(
                    run,
                    &planned,
                    &cache,
                    &runner,
                    &prices,
                    (verifier_model, chargeable - fresh),
                    &human,
                )
            }),
            ..Default::default()
        }) {
            return output.write_refusal(
                events,
                stats,
                guard,
                (&cache.accounting, chargeable, max_planned),
                (opts.format, &human),
            );
        }
        progress("review", "start");
        events.stage("review", "started", None)?;
        run.check_cancelled()?;
        let result = match run_cached_reviews(&cache, &runner, &run_options).await {
            Ok(result) => result,
            Err(CachedReviewError::Stopped(stopped)) => {
                let result = stopped.partial.as_ref();
                let measured =
                    aggregate_run_costs(&result.reviewer_instances, &models, &prices, &[]);
                stats = outcome::stats(
                    &measured,
                    &cache.accounting,
                    &models,
                    &static_checks,
                    result.task_counts.clone(),
                    (result.attempts, result.usage.turns),
                    0,
                );
                outcome::completion_fields(&mut stats, Some(result), &verified, profile.verify);
                events.stats(&stats);
                outcome::task_events(events, result, &cache, &planned, &profile)?;
                events.failure(outcome::review_failure(&stopped));
                return Err(CachedReviewError::Stopped(stopped).into());
            }
            Err(error) => return Err(error.into()),
        };
        outcome::task_events(events, &result, &cache, &planned, &profile)?;
        progress("review", "end");
        events.stage("review", "completed", Some(result.findings.len()))?;
        accounting = aggregate_run_costs(&result.reviewer_instances, &models, &prices, &[]);
        let measured = real_spend_cost(
            accounting.totals.cost,
            accounting.totals.cost_components.as_ref(),
        );
        let inventory = crate::cli::local_cache::documentation_contributors(&result);
        let contributors = inventory
            .iter()
            .map(|entry| revu_core::plan_guard::DocumentationContributor {
                task_id: &entry.task_id,
                raw_id: entry.raw_id.as_deref(),
                canonical_finding_id: entry.canonical_finding_id.as_deref(),
                finding: &entry.finding,
                canonical_finding: entry.canonical_finding.as_ref(),
                ineligible: entry.ineligible,
            })
            .collect::<Vec<_>>();
        chargeable = planned_run_count(
            0,
            PostReviewPlan {
                verify: profile.verify,
                fresh_review_runs: fresh,
                findings: result.findings.len(),
                contributors: Some(&contributors),
                walkthrough,
                ..Default::default()
            },
        );
        let counts = TaskCounts {
            planned: chargeable.max(result.task_counts.completed as usize) as u64,
            ..result.task_counts.clone()
        };
        stats = outcome::stats(
            &accounting,
            &cache.accounting,
            &models,
            &static_checks,
            counts,
            (result.attempts, result.usage.turns),
            0,
        );
        events.stats(&stats);
        run.check_cancelled()?;
        if let Some(guard) = select_cost_guard(CostGuardInput {
            force: opts.force,
            planned: chargeable,
            max_planned_runs: max_planned,
            max_cost,
            measured_cost: Some(measured.cost_usd),
            measured_cost_complete: Some(measured.cost_complete),
            ..Default::default()
        }) {
            return output.write_refusal(
                events,
                stats,
                guard,
                (&cache.accounting, chargeable, max_planned),
                (opts.format, &human),
            );
        }
        progress("verify", "start");
        events.stage("verify", "started", None)?;
        let signature = runner.signature(verifier_model, "verifier");
        let state = if scan.is_none() { run.state() } else { None };
        let memo = state
            .as_deref()
            .zip(signature.as_deref())
            .map(|(store, model)| VerifyMemoContext {
                store,
                repo: run.repo,
                model,
            });
        let verification = verify_cached_reviews(
            input,
            &result,
            &runner,
            &VerifyOptions {
                model: verifier_model,
                enabled: profile.verify,
                timeout,
                max_parallel: None,
                cancel: run.cancel,
                learnings: &learnings,
                tool_hints: Some(hints),
                documentation: None,
                memo,
                decision: None,
                open_posted_fingerprints: None,
            },
        )
        .await;
        drop(state);
        verified = match verification {
            Ok(verified) => verified,
            Err(CachedReviewError::Verification(stopped)) => {
                let partial = stopped.partial.as_ref();
                let accounted =
                    outcome::account(&result, partial, &models, &prices, verifier_model);
                stats = outcome::stats(
                    &accounted,
                    &cache.accounting,
                    &models,
                    &static_checks,
                    outcome::task_counts(Some(&result), partial),
                    (
                        result.attempts + partial.attempts.len(),
                        result.usage.turns + partial.usage.turns,
                    ),
                    0,
                );
                outcome::completion_fields(&mut stats, Some(&result), partial, profile.verify);
                events.stats(&stats);
                return if run.cancel.is_cancelled() || stopped.error.is_aborted() {
                    Err(CallbackError::Cancelled)
                } else {
                    Err(CachedReviewError::Verification(stopped).into())
                };
            }
            Err(error) => return Err(error.into()),
        };
        progress("verify", "end");
        events.stage("verify", "completed", Some(verified.findings.len()))?;
        accounting = outcome::account(&result, &verified, &models, &prices, verifier_model);
        review = Some(result);
    }
    let mut cache_accounting = cache.accounting.clone();
    let mut cache_runs = BTreeMap::new();
    let mut attributions = BTreeMap::new();
    let mut unsure_downgraded = 0;
    let mut findings = if let Some(review) = &review {
        let merged = merge_findings(&cache, review, &verified, Default::default());
        cache_runs = merged.cache_runs;
        attributions = merged.attributions;
        unsure_downgraded = merged
            .findings
            .iter()
            .filter(|finding| {
                finding.verdict == revu_core::types::Verdict::Unsure
                    && finding.severity == revu_core::types::Severity::Low
            })
            .count();
        merged.findings
    } else {
        vec![]
    };
    findings.extend(risk.findings);
    findings.extend(
        static_results
            .iter()
            .flat_map(|result| result.findings.iter().cloned()),
    );
    if skip.is_none() {
        progress("filter", "start");
        events.stage("filter", "started", None)?;
    }
    let rejected = if scan.is_none() {
        evidence::rejected_fingerprints(run)?
    } else {
        None
    };
    let filtered = filter_findings(FilterInput {
        repo_key: run.repo,
        cwd: prepared.cwd(),
        findings: &findings,
        posted: &BTreeSet::new(),
        open_by_location: None,
        rejected: rejected.as_ref(),
        max_inline: None,
        inline_min_severity: None,
        nitpicks: runtime_value["nitpicks"]
            .as_bool()
            .or(config["review"]["nitpicks"].as_bool()),
        risk: Some(&risk.report),
        learnings: &projection.learnings,
        in_diff: None,
    })
    .map_err(review_error)?;
    if skip.is_none() {
        progress("filter", "end");
        events.stage("filter", "completed", Some(filtered.findings.len()))?;
        events.emit(json!({ "type": "documentation.updated", "documentation": documentation }))?;
    }
    run.check_cancelled()?;
    if let Some(review) = &review
        && let Some(state) = run.state().filter(|_| scan.is_none() && cache.active)
    {
        let stamp = now();
        let completion = build_cache_for_runner(
            &cache,
            &BuildFreshCacheGroups {
                repo: run.repo,
                run_id: run.id,
                created_at: &stamp,
                review,
                verify: &verified,
                execution_signature: None,
                cancel: run.cancel,
            },
            &runner,
        )
        .map_err(|_| CallbackError::Cancelled)?;
        cache_accounting = persist_cache_for_runner(
            &cache,
            &PersistLocalCache {
                repo: run.repo,
                run_id: run.id,
                created_at: &stamp,
                completion: &completion,
                state: &*state,
                configured_signature: None,
                execution_signature: None,
                cancel: run.cancel,
            },
            &runner,
            human,
        )
        .map_err(|_| CallbackError::Cancelled)?;
    }
    let partial = has_failed_builtin(&static_results)
        || review
            .as_ref()
            .is_some_and(|result| !result.complete || result.task_counts.failed > 0)
        || !verified.complete;
    let exit = if partial {
        2
    } else if scan.is_none()
        && opts
            .fail_on
            .is_some_and(|threshold| has_at_or_above(&filtered.findings, threshold))
    {
        1
    } else {
        0
    };
    let status = if partial {
        RunStatus::Partial
    } else {
        RunStatus::Completed
    };
    let counts = outcome::task_counts(review.as_ref(), &verified);
    stats = outcome::stats(
        &accounting,
        &cache_accounting,
        &models,
        &static_checks,
        counts,
        (
            review.as_ref().map_or(0, |r| r.attempts) + verified.attempts.len(),
            review.as_ref().map_or(0, |r| r.usage.turns) + verified.usage.turns,
        ),
        filtered.findings.len(),
    );
    stats["excluded"] = json!(exclusions);
    stats["selection_diagnostics"] = json!(diagnostics);
    stats["verifier_reused"] = json!(verified.reused);
    stats["invalid_verifier_locations"] = outcome::verifier_locations(&verified);
    if profile.verify {
        stats["unsure_downgraded"] = json!(unsure_downgraded);
    }
    stats["dropped_low"] = json!(filtered.dropped_low);
    stats["inline_overflow"] = json!(filtered.inline_overflow.len());
    outcome::completion_fields(&mut stats, review.as_ref(), &verified, profile.verify);
    if let Some(skip) = skip {
        stats["skipped_reason"] = json!(skip);
    }
    events.stats(&stats);
    if let Some(memory) = memory.as_deref() {
        projection.record_hits(
            memory,
            filtered
                .suppressed
                .iter()
                .map(|entry| entry.learning_id.as_str()),
            &human,
        );
    }
    let footer = FooterOptions {
        enabled: config["output"]["footer"].as_bool().unwrap_or(true),
        url: config["output"]["footer_url"]
            .as_str()
            .unwrap_or_default()
            .into(),
        label: config["output"]["footer_label"]
            .as_str()
            .unwrap_or("revu")
            .into(),
        run_id: run.id.into(),
        app: None,
    };
    let report_options = ReportOptions {
        footer: Some(&footer),
        nitpicks: &filtered.nitpicks,
        cache_runs: Some(&cache_runs),
        documentation: Some(&documentation),
        static_checks: &static_checks,
        profile: ProfileOptions {
            profile: Some(&profile),
            chunks: Some(plan.chunks),
            chunks_reused: Some(cache_accounting.cache.reused),
            samples: Some(cache_accounting.tasks_total),
            instances: review.as_ref().map(|r| r.reviewer_instances.as_slice()),
            models: Some(&models),
            prices: Some(&prices),
            accounting: Some(&accounting),
            cache: Some(&cache_accounting.cache),
            tasks_reused: Some(cache_accounting.tasks_reused),
            tasks_total: Some(cache_accounting.tasks_total),
            ..Default::default()
        },
        ..Default::default()
    };
    let duplicate =
        "Duplicate checking: not-needed; 0 request(s), 0 selected pair(s), 0 omitted, 0 merged. ";
    let fix = (opts.fix_prompt && !filtered.findings.is_empty()).then(|| {
        render_fix_prompt(&FixPromptInput {
            repo: run.repo,
            base: &input.base_sha,
            head: &input.head_sha,
            findings: &filtered.findings,
            outcomes: None,
        })
    });
    let skip_text = skip.map(|reason| {
        let selection = outcome::selection_text(&exclusions, &diagnostics);
        if selection.is_empty() {
            format!("Skipped review: {reason}")
        } else {
            format!("Skipped review: {reason}\n\n{selection}")
        }
    });
    let extra = match (&fix, &skip_text) {
        (_, Some(text)) => Some(text.clone()),
        (Some(fix), None) => Some(format!("{duplicate}\n\n{fix}")),
        (None, None) => Some(duplicate.to_owned()),
    };
    run.check_cancelled()?;
    let report = write_markdown_report(
        opts.repo,
        input,
        &filtered.findings,
        extra.as_deref(),
        &report_options,
        super::wire::utc_now(),
    )
    .map_err(|error| report_error(opts.repo, error))?;
    let result = ResultReport {
        exit_code: exit,
        report_path: Some(report.path.clone()),
        findings: filtered.findings,
        status,
        scan_scope: scan.map(|_| crate::scan::ScanScope {
            files: input.changed_files.clone(),
            exclusions: exclusions.iter().map(|entry| entry.file.clone()).collect(),
            fallback_owner: runtime_value["scan_fallback_owner"]
                .as_str()
                .map(str::to_owned),
            publish_issues: configured.is_some_and(|repo| repo["scan_issues"] == true)
                && runtime_value["scan_issues"] != false,
            close_resolved: !configured.is_some_and(|repo| repo["scan_close_resolved"] == false)
                && runtime_value["scan_close_resolved"] != false,
        }),
    };
    run.check_cancelled()?;
    after_report(&result).await?;
    run.check_cancelled()?;
    let mut metrics = outcome::metrics(&stats, &profile, &plan);
    metrics.set_cache_accounting(&cache_accounting)?;
    let stages: Vec<_> = review
        .as_ref()
        .into_iter()
        .map(Stage::Review)
        .chain(review.as_ref().map(|_| Stage::Verify(&verified)))
        .collect();
    events.finalize_run(
        run,
        FinishRun {
            status,
            metrics,
            ..Default::default()
        },
        &stages,
    )?;
    if skip.is_none() {
        human("Duplicate checking: not-needed; 0 request(s), 0 omitted pair(s).");
        if let Some(line) = render_cache_diagnostic(
            Some(&cache_accounting.cache),
            Some(cache_accounting.tasks_reused),
            Some(cache_accounting.tasks_total),
        ) {
            human(&line);
        }
        human("prefix cache: unavailable");
    }
    let mut text = render_terminal(&result.findings, &report.path, &report_options);
    if let Some(prefix) = skip_text {
        text = format!("{prefix}\n\n{text}");
    }
    if let Some(fix) = fix {
        text.push_str("\n\n");
        text.push_str(&fix);
    }
    let final_result = output.final_result(&stats, &result);
    events.result(opts.format, &final_result, &text)?;
    for finding in &result.findings {
        let mut event = json!({"type": "finding.added", "finding": finding });
        if let Some(cache_run) = cache_runs.get(&finding.id) {
            event["cache_run_id"] = json!(cache_run);
        }
        if let Some(chunk) = attributions.get(&finding.id)
            && let Some(digest) = manifest_digests.get(chunk.as_str())
        {
            event["chunk_id"] = json!(chunk);
            event["manifest_digest"] = (*digest).clone();
        }
        if let Some(rule) = rules.get(&finding.file).and_then(|entries| {
            entries
                .iter()
                .find(|rule| finding.rule_id.as_ref() == Some(&rule.rule_id))
        }) {
            event["rule_text"] = json!(rule.instructions);
        }
        events.emit(event)?;
    }
    if let Some(skip) = skip {
        events.emit(json!({"type":"run.skipped", "reason":skip}))?;
    }
    events.finish(&stats, exit, partial)?;
    Ok(result)
}

fn stage_for(reviewer: Reviewer) -> ModelStage {
    match reviewer {
        Reviewer::Correctness => ModelStage::Correctness,
        Reviewer::Guidelines => ModelStage::Guidelines,
        Reviewer::Security => ModelStage::Security,
        Reviewer::Maintainability => ModelStage::Maintainability,
    }
}
