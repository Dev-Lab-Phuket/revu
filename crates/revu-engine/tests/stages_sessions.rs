mod support {
    pub mod direct_http;
}

use std::{
    cell::Cell,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use revu_core::{
    config::parse_config,
    test_support::TestContext,
    types::{EffectiveProfile, ReviewInput, ReviewTestsPolicy, Reviewer},
};
use revu_engine::{
    input::{
        chunk::{ChunkLimits, ChunkOptions, chunk_review_input},
        pack::InputPackContext,
    },
    runner::{admission::AdmissionGuards, contracts::Runner, decision::DecisionCancellation},
    stages::{
        review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, plan_review_tasks,
            run_configured_reviews,
        },
        sessions::StageSessions,
    },
    tools::policy::{ToolPolicy, Worktree},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn stages_pack_review_production_sessions_run_real_packs_with_shared_admission() {
    const MODEL: &str = "fixture/reviewer";
    let ctx = TestContext::new().unwrap();
    let server = support::direct_http::Fixture::bind().await;
    let reference: Value = serde_json::from_str(include_str!(
        "../../../parity/stages/pack_review/reference.json"
    ))
    .unwrap();
    let mut input: ReviewInput = serde_json::from_value(reference["input"].clone()).unwrap();
    input.cwd = ctx.repo.to_str().unwrap().into();
    let routing = ReviewRouting {
        single_sample_correctness: true,
        ..ReviewRouting::default()
    };
    let chunks = chunk_review_input(
        &input,
        &routing.rules,
        ChunkLimits {
            max_files: 1,
            max_diff_lines: 100,
        },
        ChunkOptions::default(),
    );
    assert_eq!(chunks.len(), 2);
    let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness"],"samples":{"correctness":1,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":false,"max_parallel":2})).unwrap();
    let reviewers = [ReviewConfig {
        reviewer: Reviewer::Correctness,
        model: MODEL,
        effort: None,
        required: true,
        timeout: None,
        max_turns: None,
    }];
    let decision_cancel = DecisionCancellation::default();
    let plan = plan_review_tasks(&ReviewPlanInput {
        chunks: &chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: ReviewTestsPolicy::Full,
        correctness_tests_model: MODEL,
        security_lens: false,
        learnings: &[],
        documentation: None,
        docs_contract: None,
        custom_agents: &[],
        custom_reviewer: None,
        decisions: None,
        cancellation: &decision_cancel,
    })
    .await;
    assert_eq!(plan.tasks.len(), 2);
    let config = parse_config(
        &format!(
            r#"
[engine.direct.models]
"{MODEL}" = "local"
[engine.direct.endpoints.local]
transport = "openai-compatible"
base_url = "{}/v1"
"#,
            server.url()
        ),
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
    let sessions = StageSessions::new(
        &config,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::from_config(&config),
        |_| None,
        None,
        AdmissionGuards {
            once: Some(&once),
            on_dispatch: Some(&on_dispatch),
            ..Default::default()
        },
        &[MODEL],
    )
    .unwrap();
    let (mut a, mut b) = (sessions.session().unwrap(), sessions.session().unwrap());
    let signature = a.signature(MODEL, "reviewer").unwrap();
    assert_eq!(
        b.signature(MODEL, "reviewer").as_deref(),
        Some(signature.as_str())
    );
    let reply = "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n```json\n[]\n```";
    let served = Cell::new(0);
    let serve = async {
        // Hold both replies until both sessions dispatch, rather than timing concurrency.
        let (mut first, a) = server.accept().await;
        let (mut second, b) = server.accept().await;
        let mut prompts = Vec::new();
        for request in [a, b] {
            assert_eq!(request.method, "POST");
            assert_eq!(request.path, "/v1/chat/completions");
            assert_eq!(request.headers["content-type"], "application/json");
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let prompt = body["messages"].as_array().unwrap().last().unwrap()["content"]
                .as_str()
                .unwrap();
            assert!(prompt.contains("## Role instructions: correctness"));
            prompts.push(prompt.to_owned());
            served.set(served.get() + 1);
        }
        assert_ne!(prompts[0], prompts[1]);
        let body = json!({"choices":[{"message":{"content":reply},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":1,"total_tokens":5}}).to_string();
        for socket in [&mut first, &mut second] {
            support::direct_http::reply(
                socket,
                "200 OK",
                "content-type: application/json\r\n",
                body.as_bytes(),
            )
            .await
            .unwrap();
        }
    };
    let mut runners: [&mut dyn Runner; 2] = [&mut a, &mut b];
    let options = ReviewRunOptions {
        input: &input,
        rules: &routing.rules,
        profile: &profile,
        pack: InputPackContext::default(),
        run_id: None,
        cancel: &CancellationToken::new(),
        timeout: Duration::from_secs(8),
        max_parallel: None,
        reused: None,
        build_pack: None,
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(run_configured_reviews(plan, &mut runners, &options), serve)
    })
    .await
    .expect("two concurrent Direct sessions must reach the endpoint");
    let result = result.unwrap();
    assert_eq!(served.get(), 2);
    assert_eq!(result.task_counts.successful, 2);
    assert_eq!(result.attempts, 2);
    assert_eq!(result.usage.input, 8);
    assert_eq!(admitted.load(Ordering::Relaxed), 1);
    assert_eq!(dispatched.load(Ordering::Relaxed), 2);
    assert_eq!(
        a.execution_signature(MODEL, "reviewer").as_deref(),
        Some(signature.as_str())
    );
    assert_eq!(
        b.execution_signature(MODEL, "reviewer").as_deref(),
        Some(signature.as_str())
    );
}
