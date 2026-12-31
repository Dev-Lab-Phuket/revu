use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::Arc,
    time::Duration,
};

use revu_core::{
    config::{Config, resolve_repo_runtime_config},
    cost::{Prices, aggregate_run_costs},
    cost_guard::CostGuardInput,
    model_overrides::{model_for_reviewer, resolve_effective_models},
    output::wire::OutputFormat,
    profile::{ResolveProfileInput, ReviewScope, resolve_profile},
    types::{ModelStage, Reviewer, RiskReport, Status, TaskCounts},
};
use serde_json::{Value, json};

use crate::{
    cli::{
        local_cache::{self, CachedReviewError, PrepareLocalCache, run_cached_reviews_with_qmd},
        local_cache_fresh::BuildFreshCacheGroups,
        local_learnings::Projection,
        local_runtime::{CallbackError, LocalRun},
        poll,
        run_completion::Stage,
        strings,
    },
    context::{gitnexus::diagnostics::GraphMeasurements, snapshot::SnapshotPreparation},
    input::{
        chunk::{ChunkLimits, ChunkOptions, ReviewChunk, chunk_review_input},
        git::{Git, GitOptions, local::PreparedInput},
        pack::InputPackContext,
        recorded_input::build_recorded_run_input,
        rerun::{recorded_rerun_manifests, rerun_manifest_digests},
        reviewed_source::{load_reviewed_sources, read_reviewed_source},
        scan::{ScanExclusion, ScanFile, scan_review_chunks},
        selection::{
            PathExclusion, SelectionOptions, TrivialChangeSource, TrivialMode,
            detect_trivial_change, effective_review_ignore, select_review_input,
        },
    },
    memory::{
        file::FileMemory, hindsight_enabled, learning_context::LearningMode,
        learnings::LearningStore,
    },
    output::{
        cost_cache::render_cache_diagnostic,
        documentation::DocumentationOutput,
        fix_prompt::{FixPromptInput, render_fix_prompt},
        protocol::OutputPlan,
        report::{ReportOptions, has_at_or_above, render_terminal, write_markdown_report},
        summary::{FooterOptions, ProfileOptions},
    },
    pipeline::{
        config_context,
        contracts::{Decisions, apply_second_samples, route_admitted_samples},
        decisions::{self, GateChunkTreatments},
        documentation::{self as docs, QualifiedDocumentation},
        equivalence,
        execute::{ReviewFollowups, ReviewPipeline, VerifyEvidence, write_review_cache},
        linked as linked_context,
        observed_cost::{self, GateCost},
        planned_cost::{ReviewPlan, estimated_followups},
        pr_snapshot::{self, PrSnapshotOptions},
        walkthrough as walkthrough_output,
    },
    providers::{build_memory_provider, recall_review, review_context_provider},
    rules::coderabbit::{MatchRulesOptions, RuleSource, match_rules_with_diagnostics},
    runner::{
        admission::AdmissionGuards, contracts::Runner, decision::DecisionCancellation,
        direct::create_runner,
    },
    stages::{
        accounting::StageAccounting,
        filter::{FilterInput, filter_findings},
        finding_equivalence::EquivalenceExecution,
        review::{ReviewConfig, ReviewPlanInput, ReviewRunOptions},
        risk::RiskStageResult,
        r#static::{
            StaticStageOptions, has_failed_builtin, project_static_checks, run_static_stage,
        },
        verify::VerifyStageResult,
    },
    state::{
        db::transactions::{FinishRun, RunStatus},
        memory_diagnostics::{MemoryCheckpoint, RecallCounts},
    },
    tools::policy::{GitNexusBinding, ToolPolicy, Worktree},
};

use super::{
    Mode, Options, ResultReport, evidence, outcome, review_error,
    wire::{Events, report_error},
};

pub(super) struct PreparedScope<'a> {
    pub root: &'a Path,
    pub graph: &'a Arc<GraphMeasurements>,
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
    let PreparedScope {
        root,
        graph,
        scan,
        exact,
    } = scope;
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
    let qmd_enabled = config["context"]["qmd"] == true;
    if qmd_enabled {
        events.qmd_sink().enable_qmd_diagnostics();
    }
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
            source: RuleSource::Checkout,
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
                Mode::Changes => TrivialMode::Changes,
                Mode::Staged => TrivialMode::Staged,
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
    let admission_refused = config["context"]["provider"] == "gitnexus"
        && !opts.force
        && (opts.fresh || opts.no_cache || run.state().is_none())
        && config["review"]["gate"] == "off"
        && config["decisions"]["gate"]["mode"] == "off"
        && config["review"]["max_planned_runs"].as_u64() == Some(0)
        && input.hunks.iter().any(|h| {
            selected.classifications.get(&h.file)
                == Some(&crate::input::selection::FileClassification::Source)
        })
        && (opts.profile.is_some() || config["review"]["escalate_on_risk"] != true)
        && resolve_profile(ResolveProfileInput {
            repo: runtime.as_ref(),
            cli_profile: opts.profile,
            ..ResolveProfileInput::new(config)
        })
        .is_ok_and(|profile| profile.reviewers.contains(&Reviewer::Correctness));
    let snapshot = if config["context"]["provider"] != "gitnexus" {
        None
    } else if scan.is_some() || exact.is_some() {
        Some(SnapshotPreparation::NotApplicable("unsupported local mode"))
    } else {
        pr_snapshot::prepare_local(
            input,
            prepared.local_comparison(input, root),
            &PrSnapshotOptions {
                config,
                env: opts.env,
                tmp: opts.tmp,
                cancel: run.cancel,
                trivial: trivial.reason.is_some(),
                force: opts.force,
                admission_refused,
            },
        )
        .await
        .map_err(|error| {
            if run.cancel.is_cancelled() {
                graph.snapshot(&SnapshotPreparation::Unavailable(
                    "snapshot preparation cancelled",
                ));
                CallbackError::Cancelled
            } else {
                review_error(error)
            }
        })?
    };
    if let Some(snapshot) = &snapshot {
        graph.snapshot(snapshot);
    }
    let _snapshot_cleanup = pr_snapshot::SnapshotCleanup(snapshot.as_ref(), &human);
    let context = review_context_provider(config, opts.env, snapshot.as_ref(), Arc::clone(graph));
    progress("risk", "start");
    let risk = if trivial.reason.is_some() || input.hunks.is_empty() {
        RiskStageResult {
            report: empty_risk,
            findings: vec![],
        }
    } else {
        config_context::risk(input, &context, &selected.classifications, run.cancel)
            .await
            .map_err(|error| {
                if run.cancel.is_cancelled() {
                    CallbackError::Cancelled
                } else {
                    review_error(error)
                }
            })?
    };
    progress("risk", "end");
    let links = linked_context::resolve_paths(&config["repos"], root, opts.git, run.cancel);
    let linked = linked_context::collect(
        input,
        links.paths(),
        trivial.reason.is_some(),
        opts.env,
        run.cancel,
    )
    .await
    .map_err(|_| CallbackError::Cancelled)?;
    if opts.format == OutputFormat::Text {
        let status = links
            .render_review_status(input, linked.as_ref(), trivial.reason.is_some(), run.cancel)
            .await
            .map_err(|error| {
                if run.cancel.is_cancelled() {
                    CallbackError::Cancelled
                } else {
                    review_error(error)
                }
            })?;
        human(&status);
    }
    let linked = linked.map(|collection| collection.evidence);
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
    } else {
        crate::pipeline::scope::trivial_skip(trivial.reason, opts.force)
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
    let sources = if skip.is_none() && scan.is_none() && exact.is_none() {
        let reader = prepared.source_reader(opts.git);
        Some(
            load_reviewed_sources(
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
            .map_err(review_error)?,
        )
    } else {
        None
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
    let custom_agents = config_context::custom_agents(runtime_value, prepared.cwd(), &human)
        .map_err(review_error)?;
    // All gate-treated chunks contain subsets of the selected review paths;
    // no later treatment can introduce a new matching path. Exact and scan
    // use their own baseline chunk roster below.
    let make_chunks = |treatment: &GateChunkTreatments| {
        if skip.is_some() {
            vec![]
        } else if let Some(chunk) = exact {
            vec![chunk.clone()]
        } else if let Some((files, _)) = scan {
            scan_review_chunks(input, files, limits, treatment.files())
        } else {
            chunk_review_input(
                input,
                &rules,
                limits,
                treatment.apply(ChunkOptions {
                    sources: sources.as_ref(),
                    ..Default::default()
                }),
            )
        }
    };
    let custom_reviewer = (!custom_agents.agents.is_empty()
        && !crate::stages::custom_agent_tasks::plan_custom_agent_tasks(
            &make_chunks(&GateChunkTreatments::default()),
            &custom_agents.agents,
        )
        .is_empty())
    .then(|| ReviewConfig {
        reviewer: Reviewer::Guidelines,
        model: model_for_reviewer(
            ModelStage::Guidelines,
            &models,
            Some(profile.correctness_model),
            opts.model_overrides,
        )
        .unwrap_or_default(),
        effort: serde_json::from_value(config["review"]["reviewer_effort"]["guidelines"].clone())
            .ok(),
        required: false,
        timeout: None,
        max_turns: None,
    });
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
    let routing = decisions::routing(decisions::RoutingInput {
        comparison: input,
        classifications: &selected.classifications,
        scoped_paths: None,
        profile: &profile,
        scan: scan.is_some(),
        risk_only: config["review"]["second_sample"] == "risk",
        risk: trivial.reason.is_none().then_some(&risk.report),
        security_patterns: &strings(&runtime_value["security_paths"]),
        rules: rules.clone(),
    });
    let decisions = skip
        .is_none()
        .then(|| {
            Decisions::new(
                &config["decisions"],
                opts.env.get(std::ffi::OsStr::new("HOME")).map(Path::new),
                opts.config_home,
                opts.repo,
                Arc::new(|message| eprintln!("Decision: {message}")),
            )
        })
        .flatten();
    let recorder = run
        .state()
        .is_some()
        .then_some(run as &dyn crate::stages::decision_coordinator::DecisionRecorder);
    let planning_decision = decisions
        .as_ref()
        .map(|d| d.coordinator(recorder, run.repo, run.id));
    let decision_cancel = DecisionCancellation::default();
    let walkthrough = skip.is_none() && config["review"]["walkthrough"].as_bool().unwrap_or(false);
    let timeout = Duration::from_millis(
        config["engine"]["task_timeout_ms"]
            .as_u64()
            .unwrap_or(120_000),
    );
    let prices: Prices = serde_json::from_value(config["prices"].clone()).unwrap_or_default();
    let max_cost = config["review"]["max_cost_usd"].as_f64();
    let max_planned = config["review"]["max_planned_runs"]
        .as_u64()
        .unwrap_or(u64::MAX) as usize;
    let gate_model = models
        .get(&ModelStage::Gate)
        .unwrap_or(&models[&ModelStage::Classifier]);
    let gate_mode = decisions::gate_mode(config["review"]["gate"].as_str());
    let host_binding = snapshot
        .as_ref()
        .and_then(|_| local_graph_binding(config, opts.git, root));
    let pinned_tools = snapshot
        .as_ref()
        .zip(host_binding.as_ref())
        .and_then(|(snapshot, host)| {
            pr_snapshot::measured_reviewer_tools(input, snapshot, host, Arc::clone(graph))
        });
    let host_binding = host_binding.filter(|_| pinned_tools.is_some());
    let graph_cache_authorized = || {
        host_binding
            .as_ref()
            .is_none_or(GitNexusBinding::cache_authorized)
    };
    let runner_env = opts.env.clone();
    let mut runner = create_runner(
        config,
        Worktree::bind(prepared.cwd()).map_err(review_error)?,
        ToolPolicy::new(&ignore, host_binding.clone()),
        pinned_tools,
        Box::new(move |key| {
            runner_env
                .get(std::ffi::OsStr::new(key))
                .and_then(|v| v.to_str())
                .map(str::to_owned)
        }),
    )
    .map_err(review_error)?
    .with_admission(AdmissionGuards::default());
    if skip.is_none() {
        let routes: BTreeSet<_> = reviewers
            .iter()
            .map(|r| r.model)
            .chain(
                profile
                    .reviewers
                    .contains(&Reviewer::Correctness)
                    .then_some(tests_model),
            )
            .chain(custom_reviewer.map(|r| r.model))
            .chain((profile.verify || walkthrough).then_some(verifier_model))
            .chain(
                (gate_mode != Default::default() && run.state().is_some())
                    .then_some(gate_model.as_str()),
            )
            .collect();
        runner
            .freeze_routes(&routes.into_iter().collect::<Vec<_>>())
            .map_err(review_error)?;
    }
    use crate::stages::gate::{GateMode, GateOptions, GateResult, GateStore};

    let gate_signature = (gate_mode != GateMode::Off && run.state().is_some())
        .then(|| runner.signature(gate_model, "gate"))
        .flatten();
    let gate_files =
        decisions::gate_files_input(input, prepared, &selected.classifications, &routing);
    let gate_options = GateOptions {
        mode: gate_mode,
        profile: &profile.name,
        force: opts.force,
        repo: run.repo,
        model: gate_model,
        signature: gate_signature.as_deref(),
        available: gate_signature.is_some(),
        decision: planning_decision.as_ref(),
        store: None,
        cancellation: &decision_cancel,
    };
    let gate_state = run.state();
    let active_options = GateOptions {
        store: gate_state.as_deref().map(|state| state as &dyn GateStore),
        ..gate_options
    };
    let gate_plan = if skip.is_none() {
        Some(
            decisions::plan_cancellable(&gate_files, &active_options, run.cancel)
                .await
                .map_err(|_| CallbackError::Cancelled)?,
        )
    } else {
        None
    };
    let empty_gate = GateResult::default();
    let initial_gate = gate_plan.as_ref().map_or(&empty_gate, |plan| &plan.result);
    let persist_gate = |gate: &GateResult| -> Result<(), CallbackError> {
        if !run.cancel.is_cancelled()
            && !gate.verdicts.is_empty()
            && let Some(state) = run.state()
        {
            state
                .replace_gate_run_decisions(run.id, &gate.verdicts)
                .map_err(review_error)?;
        }
        Ok(())
    };
    persist_gate(initial_gate)?;
    let treatment = GateChunkTreatments::new(input, initial_gate, gate_mode, None);
    let caller_provider = (config["review"]["caller_evidence"] == true).then_some(&context);
    let caller_risk = (trivial.reason.is_none() && !input.hunks.is_empty()).then_some(&risk.report);
    let mut chunks = make_chunks(&treatment);
    let caller_evidence = if scan.is_none() && exact.is_none() {
        config_context::callers(
            opts.git,
            prepared,
            input,
            &mut chunks,
            caller_provider,
            caller_risk,
            run.cancel,
        )
        .await
        .map_err(|error| {
            if error.is_cancelled() {
                CallbackError::Cancelled
            } else {
                review_error(error)
            }
        })?
    } else {
        Default::default()
    };
    let chunk_docs = docs::chunks(
        profile.reviewers.contains(&Reviewer::Guidelines),
        opts.git,
        prepared,
        &chunks,
        run.cancel,
    )
    .map_err(review_error)?;
    let make_plan = |chunks, documentation| ReviewPlanInput {
        chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: profile
            .review_tests
            .unwrap_or(revu_core::types::ReviewTestsPolicy::Cheap),
        correctness_tests_model: tests_model,
        security_lens: config["review"]["security_mode"] == "lens",
        learnings: &learnings,
        documentation,
        docs_contract: None,
        custom_agents: &custom_agents.agents,
        custom_reviewer,
        decisions: planning_decision.as_ref(),
        cancellation: &decision_cancel,
    };
    let pre_gate = decisions::baseline(&make_plan(&chunks, chunk_docs.as_ref())).await;
    let gate_runs = initial_gate.planned;
    let runnable = pre_gate
        .tasks
        .iter()
        .filter(|task| task.skip_reason.is_none());
    let review_runs = runnable.clone().count();
    let pre_gate_runs = gate_runs
        + if opts.no_cache || opts.fresh {
            review_runs
        } else {
            0
        };
    let mut plan = OutputPlan {
        chunks: chunks.len() as u64,
        reviewers: profile.reviewers.clone(),
        samples: profile.samples.clone(),
        review_runs: (review_runs + gate_runs) as u64,
    };
    if skip.is_some() {
        plan.reviewers.clear();
        plan.samples = super::wire::zero_samples();
    }
    let doc_settings = docs::Settings::new(
        config,
        opts.env
            .get(std::ffi::OsStr::new("CONTEXT7_API_KEY"))
            .and_then(|key| key.to_str())
            .map(str::to_owned),
    );
    let documentation = DocumentationOutput::empty(doc_settings.enabled);
    if gate_mode == GateMode::On
        && skip.is_none()
        && let Some(guard) = revu_core::cost_guard::select_cost_guard(CostGuardInput {
            force: opts.force,
            planned: pre_gate_runs,
            max_planned_runs: max_planned,
            max_cost,
            estimated_cost: Some(evidence::estimate_gate_cost(
                run, &runner, &prices, gate_model, gate_runs,
            )),
            ..Default::default()
        })
    {
        let cache = revu_core::types::CacheAccounting {
            cache: local_cache::summary(
                revu_core::types::CacheStatus::Off,
                Some("pending gate guard"),
                local_cache::chunk_count(runnable),
            ),
            tasks_reused: 0,
            tasks_total: review_runs as u64,
        };
        events.start(json!({ "type": "run.started", "mode": opts.mode.as_str(), "repo": run.repo, "profile": profile.name,
            "reason": profile.reason, "plan": plan, "base_sha": input.base_sha, "head_sha": input.head_sha,
            "rerun": {"chunks":[{"unavailable":"not-recorded"}]} }))?;
        let costs = aggregate_run_costs(&[], &models, &prices, &[]);
        let mut stats = outcome::stats(
            &costs,
            &cache,
            &models,
            &[],
            TaskCounts {
                planned: pre_gate_runs as u64,
                ..Default::default()
            },
            (0, 0),
            0,
        );
        if let Some(fields) = stats.as_object_mut() {
            for key in ["attempts", "steps", "failures", "cached_input_tokens"] {
                fields.remove(key);
            }
        }
        drop(gate_state);
        return outcome::OutputContext {
            mode: opts.mode,
            run,
            input,
            profile: &profile,
            plan: &plan,
            documentation: &documentation,
        }
        .write_refusal(
            events,
            stats,
            guard,
            (&cache, pre_gate_runs, max_planned),
            (opts.format, &human),
        );
    }
    // Gather cancellable context before gate inference, so a QMD abort cannot
    // discard completed gate usage or task events.
    let qmd = if qmd_enabled && skip.is_none() {
        let retrieval = config_context::qmd(
            &config["context"],
            (opts.git, root, run.repo),
            input,
            opts.env,
            run.cancel,
        )
        .await
        .map_err(|_| CallbackError::Cancelled)?;
        events.qmd_sink().qmd_retrieved(retrieval.report.clone());
        Some(retrieval)
    } else {
        None
    };
    let (active_gate, shadow_gate) = if gate_mode == GateMode::On {
        (gate_plan, None)
    } else {
        (None, gate_plan)
    };
    let gate_run = if let Some(plan) = active_gate {
        decisions::dispatch(plan, &active_options, &mut runner, timeout, run.cancel).await
    } else {
        Default::default()
    };
    drop(gate_state);
    let treated = (gate_mode == GateMode::On)
        .then(|| GateChunkTreatments::new(input, &gate_run.gate, gate_mode, None));
    if gate_mode == GateMode::On {
        persist_gate(&gate_run.gate)?;
    }
    let mut treated_chunks = treated
        .as_ref()
        .filter(|t| exact.is_none() && !t.is_empty())
        .map(make_chunks);
    let treated_evidence = if let Some(chunks) = &mut treated_chunks
        && scan.is_none()
    {
        Some(
            config_context::callers(
                opts.git,
                prepared,
                input,
                chunks,
                caller_provider,
                caller_risk,
                run.cancel,
            )
            .await,
        )
    } else {
        None
    };
    let treated_evidence = match treated_evidence.transpose() {
        Ok(evidence) => evidence,
        Err(error) => {
            // The gate may already have spent tokens. Record its settled work
            // before the terminal error, even if caller discovery aborts.
            let gate_cost = GateCost::new(&gate_run.gate);
            let stages: Vec<_> = (!gate_run.gate.attempts.is_empty())
                .then(|| gate_cost.input(gate_model))
                .into_iter()
                .collect();
            let accounting = aggregate_run_costs(&[], &models, &prices, &stages);
            let cache = revu_core::types::CacheAccounting {
                cache: local_cache::summary(
                    revu_core::types::CacheStatus::Off,
                    Some("caller discovery interrupted"),
                    local_cache::chunk_count(runnable),
                ),
                tasks_reused: 0,
                tasks_total: review_runs as u64,
            };
            events.stats(&outcome::stats(
                &accounting,
                &cache,
                &models,
                &[],
                gate_run.gate.task_counts(),
                (gate_run.gate.attempts.len(), gate_run.gate.usage.turns),
                0,
            ));
            events.start(json!({ "type": "run.started", "mode": opts.mode.as_str(), "repo": run.repo, "profile": profile.name,
                "reason": profile.reason, "plan": plan, "base_sha": input.base_sha, "head_sha": input.head_sha,
                "rerun": {"chunks":[{"unavailable":"not-recorded"}]} }))?;
            for event in
                decisions::task_events(&gate_run.gate, &gate_run.tokens, gate_model, &prices)
            {
                events.emit(event)?;
            }
            return Err(if error.is_cancelled() {
                CallbackError::Cancelled
            } else {
                review_error(error)
            });
        }
    };
    let treated_docs = if let Some(chunks) = &treated_chunks {
        docs::chunks(
            profile.reviewers.contains(&Reviewer::Guidelines),
            opts.git,
            prepared,
            chunks,
            run.cancel,
        )
        .map_err(review_error)?
    } else {
        None
    };
    let chunks = treated_chunks.as_deref().unwrap_or(&chunks);
    let plan_input = make_plan(
        chunks,
        if treated_chunks.is_some() {
            treated_docs.as_ref()
        } else {
            chunk_docs.as_ref()
        },
    );
    let mut planned = if treated_chunks.is_some() {
        decisions::baseline(&plan_input).await
    } else {
        pre_gate
    };
    plan.chunks = chunks.len() as u64;
    plan.review_runs = planned
        .tasks
        .iter()
        .filter(|t| t.skip_reason.is_none())
        .count() as u64
        + gate_runs as u64;
    let treatment = treated.unwrap_or(treatment);
    let rerun = if scan.is_some() && run.state().is_some() {
        json!({ "chunks": [{"unavailable":"not-recorded"}] })
    } else if skip.is_some() {
        json!({ "chunks": [] })
    } else if run.state().is_none() {
        json!({ "chunks": [{"unavailable":"storage-unavailable"}] })
    } else {
        match build_recorded_run_input(chunks) {
            Ok(recorded)
                if original.mode != revu_core::types::ReviewMode::Staged
                    || original.source_snapshot.is_some() =>
            {
                match run.record_input(&recorded) {
                    Ok(Some(input_ref)) => {
                        json!({ "chunks": recorded_rerun_manifests(&recorded, &input_ref) })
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
    let manifest_digests = rerun_manifest_digests(&rerun);
    for event in decisions::task_events(&gate_run.gate, &gate_run.tokens, gate_model, &prices) {
        events.emit(event)?;
    }
    events.emit(docs::updated(&documentation))?;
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
    for note in
        crate::stages::r#static::execution_notes(&static_configs, &static_results, input.mode)
    {
        diagnostic(&note);
    }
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
        let result = if hindsight_enabled(config) {
            let state = run.state();
            let queries = crate::stages::recall::build_scoped_recall_queries(
                input,
                rules.values().flatten().map(|rule| rule.rule_id.as_str()),
                // Local graph rows can describe enclosing symbols, not just changed declarations.
                None,
            );
            let mut counts = RecallCounts::default();
            counts.selected_queries.add(queries.len());
            let token = opts
                .env
                .get(std::ffi::OsStr::new("HINDSIGHT_API_KEY"))
                .and_then(|v| v.to_str());
            let result = tokio::select! {
                biased;
                _ = run.cancel.cancelled() => None,
                result = recall_review(config, state.as_deref(), run.repo, &queries, token, &mut counts) => result,
            };
            if let Some(state) = &state
                && state
                    .checkpoint_memory(run.id, MemoryCheckpoint::Recall(counts))
                    .is_err()
            {
                diagnostic("Warning: memory recall diagnostics not stored.");
            }
            result
        } else {
            None
        };
        run.check_cancelled()?;
        progress("recall", "end");
        result
    } else {
        None
    };
    let memory_submissions = std::sync::Mutex::new(Default::default());
    let qmd = qmd.map(|mut retrieval| {
        let evidence = retrieval.for_chunks(planned.tasks.iter().map(|task| task.chunk.as_ref()));
        events.qmd_sink().qmd_retrieved(retrieval.report);
        evidence
    });
    let pack = InputPackContext {
        memory_submissions: Some(&memory_submissions),
        qmd_by_chunk: qmd.as_ref(),
        caller_evidence_by_chunk: caller_provider
            .map(|_| treated_evidence.as_ref().unwrap_or(&caller_evidence)),
        evidence_read_budget: caller_provider
            .and_then(|_| config["review"]["evidence_read_budget"].as_u64())
            .map(|n| n as usize),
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
        linked: linked.as_ref(),
        ..Default::default()
    };
    let observe = |task_id: &str, text: &str, count| {
        if let Some(state) = run.state()
            && state
                .put_reviewer_output(run.id, task_id, text, count)
                .is_err()
        {
            diagnostic("Warning: reviewer output diagnostics not stored.");
        }
    };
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
        on_reviewer_output: Some(&observe),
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
    let check_graph_cache = snapshot.is_some()
        && !opts.no_cache
        && scan.is_none()
        && profile.verify
        && run.state().is_some()
        && skip.is_none();
    let active_cost = GateCost::new(&gate_run.gate);
    let active_stages: Vec<_> = (!gate_run.gate.attempts.is_empty())
        .then(|| active_cost.input(gate_model))
        .into_iter()
        .collect();
    let accounting = aggregate_run_costs(&[], &models, &prices, &active_stages);
    let graph_identity = if check_graph_cache {
        // Cache validation can abort after gate inference has already settled.
        if !active_stages.is_empty() {
            let runnable = planned
                .tasks
                .iter()
                .filter(|task| task.skip_reason.is_none());
            let cache = revu_core::types::CacheAccounting {
                cache: local_cache::summary(
                    revu_core::types::CacheStatus::Off,
                    Some("pending GitNexus cache validation"),
                    local_cache::chunk_count(runnable.clone()),
                ),
                tasks_reused: 0,
                tasks_total: runnable.count() as u64,
            };
            events.stats(&outcome::stats(
                &accounting,
                &cache,
                &models,
                &static_checks,
                gate_run.gate.task_counts(),
                (gate_run.gate.attempts.len(), gate_run.gate.usage.turns),
                0,
            ));
        }
        pr_snapshot::cache_identity(
            input,
            snapshot.as_ref(),
            host_binding.as_ref(),
            run.cancel,
            graph,
        )
        .await
        .map_err(|error| {
            if run.cancel.is_cancelled() {
                CallbackError::Cancelled
            } else {
                review_error(error)
            }
        })?
    } else {
        None
    };
    let graph_cache_invalid = check_graph_cache && graph_identity.is_none();
    let tool_snapshot = match graph_identity {
        Some(graph_identity) => format!("{tool_snapshot}:local-graph/v2:{graph_identity}"),
        None => tool_snapshot,
    };
    let cache_args = PrepareLocalCache {
        input,
        repo: run.repo,
        reviewers: &reviewers,
        rules: &rules,
        context: pack,
        profile: &profile,
        verifier_model,
        verifier_effort: verifier_effort.as_str(),
        graph_context_identity: Some(&tool_snapshot),
        state: None,
        no_cache: opts.no_cache || scan.is_some() || graph_cache_invalid,
        fresh: opts.fresh,
        signature_for: None,
        now: super::wire::utc_now(),
        cancel: run.cancel,
    };
    let cache_args_for_lookup = || PrepareLocalCache {
        no_cache: cache_args.no_cache || !graph_cache_authorized(),
        ..cache_args
    };
    let cache = evidence::prepare_cache(run, &planned, &cache_args_for_lookup(), &runner, &human)?;
    let routed = route_admitted_samples(
        &plan_input,
        &planned,
        &cache.reused_tasks,
        run.cancel,
        ReviewPlan {
            gate: gate_runs,
            verify: profile.verify,
            walkthrough,
            ..Default::default()
        },
        CostGuardInput {
            force: opts.force,
            max_planned_runs: max_planned,
            ..Default::default()
        },
    )
    .await
    .map_err(|_| CallbackError::Cancelled)?;
    // The graph grant may have been revoked while samples were routed.
    let mut cache = if routed.is_empty() && graph_cache_authorized() {
        cache
    } else {
        drop(cache);
        apply_second_samples(&mut planned, routed);
        evidence::prepare_cache(run, &planned, &cache_args_for_lookup(), &runner, &human)?
    };
    if check_graph_cache && (graph_cache_invalid || !graph_cache_authorized()) {
        cache.accounting.cache.reason = Some("GitNexus graph unverified".into());
    }
    if scan.is_some() {
        cache.accounting.cache.reason = Some("scan mode".into());
    }
    let fresh = cache
        .accounting
        .tasks_total
        .saturating_sub(cache.accounting.tasks_reused) as usize;
    let initial_plan = ReviewPlan {
        gate: gate_runs,
        fresh,
        logical_review: cache.accounting.tasks_total as usize,
        fix_check: 0,
        verify: profile.verify,
        walkthrough,
        findings: 0,
        inventory_runs: None,
    };
    if skip.is_none() {
        events.stage("risk", "completed", None)?;
        events.stage("recall", "completed", None)?;
    }
    let mut chargeable = initial_plan.chargeable();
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
    let post_review = ReviewPipeline {
        input,
        model: verifier_model,
        timeout,
        cancel: run.cancel,
    };
    let mut review = None;
    let mut verified = VerifyStageResult::default();
    let mut inventory_run = None;
    let mut require_fresh_docs = false;
    let output = outcome::OutputContext {
        mode: opts.mode,
        run,
        input,
        profile: &profile,
        plan: &plan,
        documentation: &documentation,
    };
    if skip.is_none() {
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
        run.check_cancelled()?;
        if let Some(cause) = &gate_run.stop {
            return Err(review_error(format!("gate stopped: {cause:?}")));
        }
        if let Some(guard) = initial_plan
            .guard(CostGuardInput {
                force: opts.force,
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
            })
            .or_else(|| observed_cost::guard(&accounting.totals, opts.force, max_cost, false))
        {
            return output.write_refusal(
                events,
                stats,
                guard,
                (&cache.accounting, chargeable, max_planned),
                (opts.format, &human),
            );
        }
    }
    let gate_run = if let Some(plan) = shadow_gate {
        let gate_state = run.state();
        let gate_options = GateOptions {
            store: gate_state.as_deref().map(|state| state as &dyn GateStore),
            ..gate_options
        };
        let result =
            decisions::dispatch(plan, &gate_options, &mut runner, timeout, run.cancel).await;
        persist_gate(&result.gate)?;
        for event in decisions::task_events(&result.gate, &result.tokens, gate_model, &prices) {
            events.emit(event)?;
        }
        result
    } else {
        gate_run
    };
    let gate = gate_run.gate;
    let gate_cost = GateCost::new(&gate);
    let gate_stages: Vec<_> = (!gate.attempts.is_empty())
        .then(|| gate_cost.input(gate_model))
        .into_iter()
        .collect();
    if skip.is_none() {
        run.check_cancelled()?;
        if let Some(cause) = gate_run.stop {
            return Err(review_error(format!("gate stopped: {cause:?}")));
        }
        if gate_mode == GateMode::Shadow && !gate.attempts.is_empty() {
            let accounting = aggregate_run_costs(&[], &models, &prices, &gate_stages);
            let checkpoint = outcome::stats(
                &accounting,
                &cache.accounting,
                &models,
                &static_checks,
                TaskCounts {
                    planned: initial_plan.logical() as u64,
                    ..gate.task_counts()
                },
                (gate.attempts.len(), gate.usage.turns),
                0,
            );
            events.stats(&checkpoint);
            if let Some(guard) =
                observed_cost::guard(&accounting.totals, opts.force, max_cost, false)
            {
                return output.write_refusal(
                    events,
                    checkpoint,
                    guard,
                    (&cache.accounting, chargeable, max_planned),
                    (opts.format, &human),
                );
            }
        }
        progress("review", "start");
        events.stage("review", "started", None)?;
        run.check_cancelled()?;
        let included = std::cell::RefCell::default();
        let result = run_cached_reviews_with_qmd(
            &cache,
            &runner,
            &run_options,
            qmd.as_ref().map(|_| &included),
        )
        .await;
        events
            .qmd_sink()
            .qmd_included(included.into_inner().counts());
        let observed = match &result {
            Ok(review) => Some(review),
            Err(CachedReviewError::Stopped(stopped)) => Some(stopped.partial.as_ref()),
            Err(_) => None,
        };
        if let Some(observed) = observed {
            if hindsight_enabled(config)
                && let Some(state) = run.state()
                && let Ok(counts) = memory_submissions.lock()
                && state
                    .checkpoint_memory(run.id, MemoryCheckpoint::Reviewer(*counts))
                    .is_err()
            {
                diagnostic("Warning: reviewer memory diagnostics not stored.");
            }
            run.record_review(observed, diagnostic);
        }
        let result = match result {
            Ok(result) => result,
            Err(CachedReviewError::Stopped(stopped)) => {
                let result = stopped.partial.as_ref();
                let measured =
                    aggregate_run_costs(&result.reviewer_instances, &models, &prices, &gate_stages);
                let mut counts = result.task_counts.clone();
                observed_cost::add_counts(&mut counts, &gate.task_counts());
                stats = outcome::stats(
                    &measured,
                    &cache.accounting,
                    &models,
                    &static_checks,
                    counts,
                    (
                        result.attempts + gate.attempts.len(),
                        result.usage.turns + gate.usage.turns,
                    ),
                    0,
                );
                outcome::completion_fields(&mut stats, Some(result), &verified, profile.verify);
                events.stats(&stats);
                outcome::review_task_events(
                    result,
                    &cache,
                    &planned,
                    &run_options,
                    (&models, &prices),
                    true,
                    |event| events.emit(event),
                )?;
                events.failure(outcome::review_failure(&stopped));
                return Err(CachedReviewError::Stopped(stopped).into());
            }
            Err(error) => return Err(error.into()),
        };
        outcome::review_task_events(
            &result,
            &cache,
            &planned,
            &run_options,
            (&models, &prices),
            true,
            |event| events.emit(event),
        )?;
        progress("review", "end");
        events.stage("review", "completed", Some(result.findings.len()))?;
        let accounting =
            aggregate_run_costs(&result.reviewer_instances, &models, &prices, &gate_stages);
        let followups = ReviewFollowups::new(
            ReviewPlan {
                logical_review: result.task_counts.planned as usize,
                ..initial_plan
            },
            &result,
            scan.is_some(),
        );
        require_fresh_docs = !followups.contributors.is_empty();
        let after_review = followups.plan;
        chargeable = after_review.chargeable();
        let mut counts = result.task_counts.clone();
        observed_cost::add_counts(&mut counts, &gate.task_counts());
        counts.planned = counts.planned.max(after_review.logical() as u64);
        stats = outcome::stats(
            &accounting,
            &cache.accounting,
            &models,
            &static_checks,
            counts,
            (
                result.attempts + gate.attempts.len(),
                result.usage.turns + gate.usage.turns,
            ),
            0,
        );
        events.stats(&stats);
        run.check_cancelled()?;
        if let Some(guard) = after_review.admit_post_review(
            CostGuardInput {
                force: opts.force,
                max_planned_runs: max_planned,
                max_cost,
                ..Default::default()
            },
            &accounting.totals,
            |count| {
                estimated_followups(
                    count,
                    runner.billing_for_model(verifier_model)
                        != Some(revu_core::types::Billing::Subscription),
                    verifier_model,
                    &prices,
                    run.state().as_deref(),
                    run.repo,
                )
            },
        ) {
            return output.write_refusal(
                events,
                stats,
                guard,
                (&cache.accounting, chargeable, max_planned),
                (opts.format, &human),
            );
        }
        if require_fresh_docs {
            let (inventory, failures) = docs::inventory(
                &mut runner.fork().map_err(review_error)?,
                &doc_settings,
                &followups.contributors,
                prepared.cwd(),
                &post_review,
                docs::Scope::Review,
            )
            .await;
            let attempted = inventory.as_ref().unwrap_or_else(|error| &error.partial);
            for event in docs::task_events(
                attempted,
                &failures,
                verifier_model,
                &prices,
                "documentation",
            ) {
                events.emit(event)?;
            }
            let mut stages = gate_stages.clone();
            stages.push(
                attempted
                    .accounting
                    .cost_input("documentation", verifier_model),
            );
            let accounting =
                aggregate_run_costs(&result.reviewer_instances, &models, &prices, &stages);
            let mut counts = outcome::task_counts(Some(&result), &verified);
            observed_cost::add_counts(&mut counts, &gate.task_counts());
            observed_cost::add_counts(&mut counts, &attempted.inventory.task_counts);
            counts.planned = counts.planned.max(after_review.logical() as u64);
            let checkpoint = outcome::stats(
                &accounting,
                &cache.accounting,
                &models,
                &static_checks,
                counts,
                (
                    result.attempts
                        + attempted.accounting.attempt_costs.len()
                        + gate.attempts.len(),
                    result.usage.turns + attempted.accounting.usage.turns + gate.usage.turns,
                ),
                0,
            );
            events.stats(&checkpoint);
            run.check_cancelled()?;
            inventory_run = Some(inventory.map_err(review_error)?);
            if let Some(guard) =
                observed_cost::guard(&accounting.totals, opts.force, max_cost, true)
            {
                return output.write_refusal(
                    events,
                    checkpoint,
                    guard,
                    (&cache.accounting, chargeable, max_planned),
                    (opts.format, &human),
                );
            }
        }
        if profile.verify {
            progress("verify", "start");
            events.stage("verify", "started", None)?;
        }
        let state = run.state();
        let verification = post_review
            .verify(
                &result,
                profile.verify,
                &runner,
                VerifyEvidence {
                    learnings: &learnings,
                    tool_hints: hints,
                    inventory: inventory_run.as_ref(),
                    memo: state
                        .as_deref()
                        .filter(|_| scan.is_none())
                        .map(|state| (state as &dyn crate::stages::verify::VerifyMemo, run.repo)),
                    decision: planning_decision.as_ref(),
                    open_posted_fingerprints: None,
                },
            )
            .await;
        drop(state);
        verified = match verification {
            Ok(verified) => verified,
            Err(CachedReviewError::Verification(stopped)) => {
                let partial = stopped.partial.as_ref();
                let partial_cost = StageAccounting::from_verified(partial);
                let mut stages = gate_stages.clone();
                let mut counts = outcome::task_counts(Some(&result), partial);
                observed_cost::add_counts(&mut counts, &gate.task_counts());
                let mut attempts = result.attempts + gate.attempts.len() + partial.attempts.len();
                let mut steps = result.usage.turns + gate.usage.turns + partial.usage.turns;
                if let Some(inventory) = &inventory_run {
                    stages.push(
                        inventory
                            .accounting
                            .cost_input("documentation", verifier_model),
                    );
                    observed_cost::add_counts(&mut counts, &inventory.inventory.task_counts);
                    attempts += inventory.accounting.attempt_costs.len();
                    steps += inventory.accounting.usage.turns;
                }
                stages.push(partial_cost.cost_input("verifier", verifier_model));
                let accounted =
                    aggregate_run_costs(&result.reviewer_instances, &models, &prices, &stages);
                stats = outcome::stats(
                    &accounted,
                    &cache.accounting,
                    &models,
                    &static_checks,
                    counts,
                    (attempts, steps),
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
        for event in crate::stages::verify::task_events(&verified, verifier_model, &prices) {
            events.emit(event)?;
        }
        let verify_accounting = StageAccounting::from_verified(&verified);
        let mut stages = gate_stages.clone();
        let mut counts = outcome::task_counts(Some(&result), &verified);
        observed_cost::add_counts(&mut counts, &gate.task_counts());
        let mut attempts = result.attempts + gate.attempts.len() + verified.attempts.len();
        let mut steps = result.usage.turns + gate.usage.turns + verified.usage.turns;
        if let Some(inventory) = &inventory_run {
            stages.push(
                inventory
                    .accounting
                    .cost_input("documentation", verifier_model),
            );
            observed_cost::add_counts(&mut counts, &inventory.inventory.task_counts);
            attempts += inventory.accounting.attempt_costs.len();
            steps += inventory.accounting.usage.turns;
        }
        if profile.verify {
            stages.push(verify_accounting.cost_input("verifier", verifier_model));
        }
        let totals = aggregate_run_costs(&result.reviewer_instances, &models, &prices, &stages);
        counts.planned = counts.planned.max(after_review.logical() as u64);
        let checkpoint = outcome::stats(
            &totals,
            &cache.accounting,
            &models,
            &static_checks,
            counts,
            (attempts, steps),
            0,
        );
        events.stats(&checkpoint);
        run.check_cancelled()?;
        if let Some(guard) = observed_cost::guard(&totals.totals, opts.force, max_cost, true) {
            return output.write_refusal(
                events,
                checkpoint,
                guard,
                (&cache.accounting, chargeable, max_planned),
                (opts.format, &human),
            );
        }
        let retained = ReviewPipeline::retain_verified_findings(&mut verified);
        if profile.verify {
            progress("verify", "end");
            events.stage("verify", "completed", Some(retained))?;
        }
        review = Some(result);
    }
    let (inventory, inventory_accounting, inventory_counts) = inventory_run.map_or_else(
        || (None, StageAccounting::default(), TaskCounts::default()),
        |run| {
            let counts = run.inventory.task_counts.clone();
            (Some((run.inventory, run.lookup)), run.accounting, counts)
        },
    );
    let mut cache_accounting = cache.accounting.clone();
    let mut cache_runs = BTreeMap::new();
    let mut attributions = BTreeMap::new();
    let mut unsure_downgraded = 0;
    let mut eligibility = Default::default();
    let (mut findings, qualified) = if let Some(review) = &review {
        let (merged, qualified) =
            ReviewPipeline::qualify(&cache, review, &mut verified, inventory, require_fresh_docs);
        qualified.record(&observe);
        eligibility = merged.equivalence;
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
        (merged.findings, qualified)
    } else {
        (vec![], QualifiedDocumentation::empty())
    };
    if let Some(note) = &qualified.diagnostic {
        human(note);
    }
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
    let filter = FilterInput {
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
    };
    let mut verifier_accounting = StageAccounting::from_verified(&verified);
    let mut verifier_tasks = verified.task_counts.clone();
    let mut counts = outcome::task_counts(review.as_ref(), &verified);
    observed_cost::add_counts(&mut counts, &gate.task_counts());
    observed_cost::add_counts(&mut counts, &inventory_counts);
    let mut duplicate_stats = None;
    let mut incomplete_equivalence = false;
    let mut required_accounting = None;
    let mut related_limited = false;
    let instances = review
        .as_ref()
        .map_or(&[][..], |r| r.reviewer_instances.as_slice());
    let aggregate = |verifier: &StageAccounting, walkthrough: Option<&StageAccounting>| {
        let mut stages = gate_stages.clone();
        if profile.verify {
            stages.push(verifier.cost_input("verifier", verifier_model));
        }
        if inventory_counts.planned > 0 {
            stages.push(inventory_accounting.cost_input("documentation", verifier_model));
        }
        stages.extend(walkthrough.map(|stage| stage.cost_input("walkthrough", verifier_model)));
        aggregate_run_costs(instances, &models, &prices, &stages)
    };
    let usage_stats = |verifier: &StageAccounting,
                       walkthrough: Option<&StageAccounting>,
                       counts: &TaskCounts,
                       cache: &_,
                       findings| {
        let accounting = aggregate(verifier, walkthrough);
        let stats = outcome::stats(
            &accounting,
            cache,
            &models,
            &static_checks,
            counts.clone(),
            (
                review.as_ref().map_or(0, |r| r.attempts)
                    + gate.attempts.len()
                    + inventory_accounting.attempt_costs.len()
                    + verifier.attempt_costs.len()
                    + walkthrough.map_or(0, |stage| stage.attempt_costs.len()),
                review.as_ref().map_or(0, |r| r.usage.turns)
                    + gate.usage.turns
                    + inventory_accounting.usage.turns
                    + verifier.usage.turns
                    + walkthrough.map_or(0, |stage| stage.usage.turns),
            ),
            findings,
        );
        (accounting, stats)
    };
    events.stats(&usage_stats(&verifier_accounting, None, &counts, &cache_accounting, 0).1);
    let observed = |usage: &StageAccounting| {
        usage_stats(usage, None, &TaskCounts::default(), &cache.accounting, 0)
            .0
            .totals
    };
    let filtered = if profile.verify && skip.is_none() {
        let mut session = runner.fork().map_err(review_error)?;
        let mut event_error = None;
        let result = post_review
            .filter(
                filter,
                true,
                &eligibility,
                &ToolPolicy::new(&ignore, None),
                &mut session,
                &mut EquivalenceExecution {
                    verifier: &mut verifier_accounting,
                    verifier_tasks: &mut verifier_tasks,
                    task_counts: &mut counts,
                    base_planned: chargeable,
                    max_planned_runs: if opts.force { usize::MAX } else { max_planned },
                    max_cost: max_cost.filter(|_| !opts.force),
                    walkthrough,
                    models: &models,
                    prices: &prices,
                    observed: &observed,
                    estimate: &|_| None,
                    plan_changed: &mut |_| {},
                    emit: &mut |event| {
                        if event_error.is_none() {
                            event_error = events.emit(event).err();
                        }
                    },
                },
            )
            .await;
        events.stats(&usage_stats(&verifier_accounting, None, &counts, &cache_accounting, 0).1);
        if let Some(error) = event_error {
            return Err(error.into());
        }
        run.check_cancelled()?;
        let result = result.map_err(review_error)?;
        incomplete_equivalence = result.status == "incomplete";
        duplicate_stats = Some(equivalence::stats(&result, true, true));
        required_accounting = result.required_accounting;
        related_limited = result.related_limited;
        result.filtered
    } else {
        filter_findings(filter).map_err(review_error)?
    };
    if skip.is_none() {
        progress("filter", "end");
        events.stage("filter", "completed", Some(filtered.findings.len()))?;
    }
    let (measured, checkpoint) = usage_stats(
        &verifier_accounting,
        None,
        &counts,
        &cache_accounting,
        filtered.findings.len(),
    );
    events.stats(&checkpoint);
    run.check_cancelled()?;
    let required = required_accounting.as_ref().map(&observed);
    let (guard, omit_walkthrough) = observed_cost::after_equivalence(
        &measured.totals,
        required.as_ref(),
        opts.force,
        max_cost,
        related_limited,
    );
    if skip.is_none()
        && let Some(guard) = guard
    {
        return output.write_refusal(
            events,
            checkpoint,
            guard,
            (&cache_accounting, chargeable, max_planned),
            (opts.format, &human),
        );
    }
    if let Some(review) = &review
        && review.complete
        && verified.complete
        && !has_failed_builtin(&static_results)
        && !matches!(&snapshot, Some(SnapshotPreparation::Ready(binding)) if !binding.is_usable())
        && let Some(state) = run.state().filter(|_| scan.is_none() && cache.active)
        && graph_cache_authorized()
    {
        let stamp = poll::now();
        cache_accounting = write_review_cache(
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
            &*state,
            &runner,
            &human,
        )
        .map_err(|_| CallbackError::Cancelled)?;
    }
    if walkthrough && omit_walkthrough && opts.format == OutputFormat::Text {
        human(observed_cost::RELATED_LIMIT_WARNING);
    }
    let walkthrough = walkthrough && !omit_walkthrough;
    let walkthrough_result = if walkthrough {
        events.emit(walkthrough_output::started())?;
        let mut session = runner.fork().map_err(review_error)?;
        let result = post_review.walkthrough(&mut session).await;
        let walkthrough_counts = walkthrough_output::counts(result.as_ref().ok());
        let mut partial_accounting = StageAccounting::default();
        let walkthrough_accounting = match &result {
            Ok(result) => &result.accounting,
            Err(error) => {
                partial_accounting.record(&error.meta, true);
                &partial_accounting
            }
        };
        if result.is_err() {
            observed_cost::add_counts(&mut counts, &walkthrough_counts);
        }
        events.stats(
            &usage_stats(
                &verifier_accounting,
                Some(walkthrough_accounting),
                &counts,
                &cache_accounting,
                filtered.findings.len(),
            )
            .1,
        );
        events.emit(walkthrough_output::completed(result.as_ref().ok()))?;
        run.check_cancelled()?;
        let result = result.map_err(review_error)?;
        if let Some(note) = &result.note {
            human(note);
        }
        Some(result)
    } else {
        None
    };
    let partial = incomplete_equivalence
        || has_failed_builtin(&static_results)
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
    let (accounting, mut stats) = usage_stats(
        &verifier_accounting,
        walkthrough_result.as_ref().map(|r| &r.accounting),
        &counts,
        &cache_accounting,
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
    if let Some(duplicate_stats) = duplicate_stats {
        stats["duplicate_check"] = duplicate_stats;
    }
    let prefix = crate::stages::review::prefix_cache_measurement(instances);
    if let Some((hits, measured)) = prefix {
        stats["prefix_cache_hits"] = json!(hits);
        stats["prefix_cache_measured"] = json!(measured);
    }
    if let Some(skip) = skip {
        stats["skipped_reason"] = json!(skip);
    }
    events.stats(&stats);
    let required_final = walkthrough_result.as_ref().and_then(|result| {
        required_accounting
            .as_ref()
            .map(|required| aggregate(required, Some(&result.accounting)).totals)
    });
    if walkthrough
        && let Some(guard) = observed_cost::after_walkthrough(
            &accounting.totals,
            required_final.as_ref(),
            opts.force,
            max_cost,
        )
    {
        return output.write_refusal(
            events,
            stats,
            guard,
            (&cache_accounting, chargeable, max_planned),
            (opts.format, &human),
        );
    }
    let documentation = qualified.output(doc_settings.enabled, &filtered.findings);
    if skip.is_none() {
        events.emit(docs::updated(&documentation))?;
    }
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
    let gate_summary = (gate_mode == GateMode::On)
        .then(|| treatment.summary(&gate))
        .flatten();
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
    let walkthrough_rows = walkthrough_result
        .as_ref()
        .and_then(|r| r.rows.as_deref())
        .unwrap_or_default();
    let display = qualified.for_output(&filtered.findings);
    let display_nits = qualified.for_output(&filtered.nitpicks);
    let report_options = ReportOptions {
        footer: Some(&footer),
        nitpicks: &display_nits,
        cache_runs: Some(&cache_runs),
        documentation: Some(&documentation),
        static_checks: &static_checks,
        walkthrough: walkthrough_rows,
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
            prefix_cache_hits: prefix.map(|(hits, _)| hits),
            prefix_cache_measured: prefix.map(|(_, measured)| measured),
            gate: gate_summary.as_ref(),
            ..Default::default()
        },
        ..Default::default()
    };
    let duplicate_stats = &stats["duplicate_check"];
    // The legacy report footer uses "not-needed" for the no-request case.
    let duplicate_status = if !profile.verify {
        "not-needed"
    } else {
        duplicate_stats["status"].as_str().unwrap_or("not-needed")
    };
    let duplicate = format!(
        "Duplicate checking: {}; {} request(s), {} selected pair(s), {} omitted, {} merged. ",
        duplicate_status,
        duplicate_stats["requests"],
        duplicate_stats["selected_pairs"],
        duplicate_stats["omitted_pairs"],
        duplicate_stats["merged"]
    );
    let fix = (opts.fix_prompt && !filtered.findings.is_empty()).then(|| {
        render_fix_prompt(&FixPromptInput {
            repo: run.repo,
            base: &input.base_sha,
            head: &input.head_sha,
            findings: &display,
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
        &display,
        extra.as_deref(),
        &report_options,
        super::wire::utc_now(),
    )
    .map_err(|error| report_error(opts.repo, error))?;
    let mut result = ResultReport {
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
    let equivalent = TaskCounts {
        planned: verifier_tasks.planned - verified.task_counts.planned,
        completed: verifier_tasks.completed - verified.task_counts.completed,
        successful: verifier_tasks.successful - verified.task_counts.successful,
        failed: verifier_tasks.failed - verified.task_counts.failed,
    };
    let gate_counts = gate.task_counts();
    let stages: Vec<_> = review
        .as_ref()
        .into_iter()
        .map(Stage::Review)
        .chain(review.as_ref().map(|_| Stage::Verify(&verified)))
        .chain([
            Stage::OptionalPostReview(&gate_counts),
            Stage::OptionalPostReview(&inventory_counts),
            Stage::OptionalPostReview(&equivalent),
        ])
        .collect();
    // Keep the original explanations for callbacks, events and scan persistence.
    let original = std::mem::replace(&mut result.findings, display);
    let document = output.result_document(opts.format, &stats, &result);
    result.findings = original;
    events.finalize_run(
        run,
        FinishRun {
            status,
            metrics,
            result: output.recorded_result(&document),
            ..Default::default()
        },
        &stages,
    )?;
    if skip.is_none() {
        human(&format!(
            "Duplicate checking: {duplicate_status}; {} request(s), {} omitted pair(s).",
            duplicate_stats["requests"], duplicate_stats["omitted_pairs"]
        ));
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
    events.result(opts.format, document, &text)?;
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

/// Only the host's repository list grants reviewer tool access. A listed
/// checkout also covers its linked worktrees, which share its Git directory.
fn local_graph_binding(config: &Config, git: &Git, root: &Path) -> Option<GitNexusBinding> {
    let root = root.canonicalize().ok()?;
    let listed: Vec<_> = config["repos"]
        .as_array()?
        .iter()
        .filter_map(|item| Path::new(item["path"].as_str()?).canonicalize().ok())
        .collect();
    let own = listed
        .contains(&root)
        .then(|| GitNexusBinding::from_trusted_repo(&root))
        .flatten();
    let binding = if let Some(own) = own {
        own
    } else {
        let common = |cwd: &Path| {
            let path = git
                .text(
                    cwd,
                    &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                    GitOptions::default(),
                )
                .ok()??;
            Path::new(path.trim_end_matches('\n')).canonicalize().ok()
        };
        let shared = common(&root)?;
        // A listed path inside some other checkout must not stand for it.
        listed
            .iter()
            .filter(|path| path.join(".git").exists() && common(path).as_ref() == Some(&shared))
            .find_map(|path| GitNexusBinding::from_trusted_repo(path))?
            .for_linked_worktree(root)
    };
    Some(binding.with_review_ignores())
}

fn stage_for(reviewer: Reviewer) -> ModelStage {
    match reviewer {
        Reviewer::Correctness => ModelStage::Correctness,
        Reviewer::Guidelines => ModelStage::Guidelines,
        Reviewer::Security => ModelStage::Security,
        Reviewer::Maintainability => ModelStage::Maintainability,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::config::parse_config;
    use std::fs;

    #[test]
    fn gitnexus_local_tools_require_a_host_configured_repository() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::new(&revu_core::child_env::ChildEnv::from([
            ("PATH".into(), std::env::var_os("PATH").unwrap()),
            ("HOME".into(), dir.path().into()),
        ]));
        let run = |cwd: &Path, args: &[&str]| {
            git.text(cwd, args, GitOptions::default()).unwrap().unwrap()
        };
        let launcher = |root: &Path| {
            fs::create_dir_all(root.join(".gitnexus")).unwrap();
            fs::write(root.join(".gitnexus/run.cjs"), "").unwrap();
        };
        let root = dir.path().join("checkout");
        fs::create_dir(&root).unwrap();
        run(&root, &["init", "-q"]);
        run(
            &root,
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "root",
            ],
        );
        launcher(&root);
        let linked = dir.path().join("linked");
        run(
            &root,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                linked.to_str().unwrap(),
            ],
        );
        // A checkout cannot authorize itself with its own launcher.
        let stranger = dir.path().join("stranger");
        fs::create_dir(&stranger).unwrap();
        run(&stranger, &["init", "-q"]);
        launcher(&stranger);
        let config = |path: &Path| {
            parse_config(
                &format!("[[repos]]\npath = {:?}", path.to_str().unwrap()),
                None,
                dir.path(),
            )
            .unwrap()
        };
        let unlisted = parse_config("", None, dir.path()).unwrap();
        assert!(local_graph_binding(&unlisted, &git, &root).is_none());
        assert!(local_graph_binding(&unlisted, &git, &linked).is_none());
        assert!(local_graph_binding(&config(dir.path()), &git, &root).is_none());
        assert!(local_graph_binding(&config(&root), &git, &stranger).is_none());
        let main_launcher = root.canonicalize().unwrap().join(".gitnexus/run.cjs");
        for checkout in [&root, &linked] {
            let binding = local_graph_binding(&config(&root), &git, checkout).unwrap();
            assert_eq!(binding.repository(), checkout.canonicalize().unwrap());
            assert_eq!(binding.launcher(), main_launcher);
        }
        // Listing a worktree that has no launcher must not hide the main one.
        let both = parse_config(
            &format!("[[repos]]\npath = {linked:?}\n[[repos]]\npath = {root:?}"),
            None,
            dir.path(),
        )
        .unwrap();
        let binding = local_graph_binding(&both, &git, &linked).unwrap();
        assert_eq!(binding.launcher(), main_launcher);
    }
}
