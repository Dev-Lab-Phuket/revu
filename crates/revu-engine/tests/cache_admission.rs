#[allow(dead_code)]
mod cache_support;

use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use cache_support::*;
use revu_core::{config::parse_config, test_support::TestContext};
use revu_engine::{
    cli::{
        local_cache::{
            PersistLocalCache, build_cache_for_runner, persist_cache_for_runner,
            prepare_cache_for_runner, run_cached_reviews, verify_cached_reviews,
        },
        local_cache_fresh::BuildFreshCacheGroups,
    },
    runner::{
        admission::AdmissionGuards,
        contracts::{BoxFuture, RunError, Runner, Transport, TurnRequest, TurnResponse},
        decision::DecisionCancellation,
        direct::DirectRunner,
        http::TransportError,
        usage::TurnAccounting,
    },
    stages::{
        review::{ReviewRouting, ReviewRunOptions},
        verify::VerifyOptions,
    },
    state::StateDb,
    tools::policy::{ToolPolicy, Worktree},
};
use tokio_util::sync::CancellationToken;

const RESPONSE: &str = "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n```json\n[]\n```";

struct Offline;

impl Transport for Offline {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            Ok(TurnResponse::new(
                RESPONSE.into(),
                vec![],
                serde_json::json!({"role": "assistant", "content": RESPONSE}),
                TurnAccounting::new(request.route, Default::default(), true),
            ))
        })
    }
}

#[tokio::test]
async fn cache_cross_runtime_only_fresh_tasks_dispatch_through_shared_admission() {
    let ctx = TestContext::new().unwrap();
    let config = parse_config(
        r#"
[engine.direct.models]
"openai/gpt" = "local"
"openai/verifier" = "local"
[engine.direct.endpoints.local]
transport = "openai-compatible"
base_url = "http://127.0.0.1:9161/v1"
"#,
        Some(&ctx.home),
        &ctx.repo,
    )
    .unwrap();
    let admitted = AtomicUsize::new(0);
    let dispatched = AtomicUsize::new(0);
    let once = || {
        admitted.fetch_add(1, Ordering::Relaxed);
        Ok(())
    };
    let on_dispatch = || {
        dispatched.fetch_add(1, Ordering::Relaxed);
    };
    let mut runner = DirectRunner::with_transport(
        &config,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::from_config(&config),
        None,
        Box::new(Offline),
    )
    .with_admission(AdmissionGuards {
        once: Some(&once),
        on_dispatch: Some(&on_dispatch),
        ..Default::default()
    });
    runner
        .freeze_routes(&[REVIEWERS[0].model, "openai/verifier"])
        .unwrap();
    let input = review_input(10);
    let profile = profile();
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    let state = StateDb::open(&ctx.state).unwrap();
    let settings = args(&input, &rules, &profile, &state, &cancel);
    let run = ReviewRunOptions {
        input: &input,
        rules: &rules,
        profile: &profile,
        pack: settings.context,
        run_id: Some("cache-admission"),
        cancel: &cancel,
        timeout: Duration::from_secs(1),
        max_parallel: None,
        reused: None,
        build_pack: None,
        on_reviewer_output: None,
    };
    let cache = prepare_cache_for_runner(&planned, &settings, &runner, |w| panic!("{w}")).unwrap();
    assert!(cache.active && cache.hits.is_empty());
    let review = run_cached_reviews(&cache, &runner, &run).await.unwrap();
    assert_eq!(review.attempts, 1);
    assert_eq!(review.task_counts.successful, 1);
    let verify_options = VerifyOptions {
        model: "openai/verifier",
        enabled: true,
        timeout: Duration::from_secs(1),
        max_parallel: None,
        cancel: &cancel,
        learnings: &[],
        tool_hints: None,
        documentation: None,
        memo: None,
        decision: None,
        open_posted_fingerprints: None,
    };
    let verify = verify_cached_reviews(&input, &review, &runner, &verify_options)
        .await
        .unwrap();
    assert!(verify.complete && verify.attempts.is_empty());
    let build = BuildFreshCacheGroups {
        repo: &input.repo,
        run_id: "cache-admission",
        created_at: STAMP,
        review: &review,
        verify: &verify,
        execution_signature: None,
        cancel: &cancel,
    };
    let completion = build_cache_for_runner(&cache, &build, &runner).unwrap();
    assert_eq!(completion.proposals.len(), 1, "{:?}", completion.rejections);
    let accounting = persist_cache_for_runner(
        &cache,
        &PersistLocalCache {
            repo: &input.repo,
            run_id: "cache-admission",
            created_at: STAMP,
            completion: &completion,
            state: &state,
            configured_signature: None,
            execution_signature: None,
            cancel: &cancel,
        },
        &runner,
        |w| panic!("{w}"),
    )
    .unwrap();
    assert_eq!(accounting.cache.written, Some(1));
    use revu_engine::{
        cli::run_completion::{Stage, finish_review_run},
        state::db::transactions::{FinishRun, StartRun},
    };
    state
        .start_run(StartRun {
            id: "cache-admission",
            repo: &input.repo,
            pr: None,
            mode: "staged",
            started_at: Some(STAMP),
            pid: None,
            metrics: Default::default(),
        })
        .unwrap();
    let hit = prepare_cache_for_runner(&planned, &settings, &runner, |w| panic!("{w}")).unwrap();
    assert_eq!(hit.accounting.tasks_reused, 1);
    let reused = run_cached_reviews(&hit, &runner, &run).await.unwrap();
    assert_eq!(reused.attempts, 0);
    assert!(
        verify_cached_reviews(&input, &reused, &runner, &verify_options)
            .await
            .unwrap()
            .attempts
            .is_empty()
    );
    let mut state = state;
    let mut finish = FinishRun::default();
    finish.metrics.set_cache_accounting(&accounting).unwrap();
    finish_review_run(
        &mut state,
        "cache-admission",
        finish,
        &[Stage::Review(&review), Stage::Verify(&verify)],
    )
    .unwrap();
    let metrics = state.get_run("cache-admission").unwrap().unwrap().metrics;
    let stored: revu_core::types::CacheSummary =
        serde_json::from_str(metrics.cache_status.as_deref().unwrap()).unwrap();
    assert_eq!(stored, accounting.cache);
    assert_eq!(
        (
            metrics.chunks_reused,
            metrics.tasks_reused,
            metrics.tasks_total
        ),
        (Some(0), Some(0), Some(1))
    );
    assert_eq!(admitted.load(Ordering::Relaxed), 1);
    assert_eq!(dispatched.load(Ordering::Relaxed), 1);

    let mut refused = runner.fork().unwrap();
    cancel.cancel();
    let rejected = refused
        .run(revu_engine::runner::contracts::RunOptions {
            model: REVIEWERS[0].model,
            agent: "reviewer",
            prompt: "",
            max_turns: None,
            tool_budget: None,
            timeout: Duration::from_secs(1),
            finalize_on_limit: true,
            transport_retries: false,
            telemetry: None,
            write_scope: None,
            cache_key: None,
            variant: None,
            cancel: &cancel,
        })
        .await
        .unwrap_err();
    assert!(matches!(rejected.kind, RunError::Aborted));
    assert!(
        runner
            .execution_signature(REVIEWERS[0].model, "reviewer")
            .is_none()
    );
    assert!(runner.signature(REVIEWERS[0].model, "reviewer").is_some());
    assert_eq!(dispatched.load(Ordering::Relaxed), 1);
}
