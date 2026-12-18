use chrono::{DateTime, Utc};
use revu_core::{
    test_support::TestContext,
    types::{EffectiveProfile, Effort, ReviewInput, ReviewTestsPolicy, Reviewer},
};
use revu_engine::{
    cli::local_cache::PrepareLocalCache,
    input::{
        chunk::{ChunkLimits, ChunkOptions, ReviewChunk, RulesByFile, chunk_review_input},
        pack::InputPackContext,
    },
    runner::decision::DecisionCancellation,
    stages::review::{
        PlannedReviews, ReviewConfig, ReviewPlanInput, ReviewRouting, plan_review_tasks,
    },
    state::{
        StateDb,
        db::chunk_cache::{CacheState, ChunkCacheError},
    },
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

pub const STAMP: &str = "2026-01-01T00:00:00.000Z";
pub const PROD_DB: &[u8] = include_bytes!("../../../../parity/cache/reverse/ts-cache.db");
pub const BASE_DB: &[u8] = include_bytes!("../../../../parity/cache/seed/cache.db");
pub const VECTORS: &str = include_str!("../../../../parity/cache/seed/cache.json");
pub const REVIEWERS: [ReviewConfig<'static>; 1] = [ReviewConfig {
    reviewer: Reviewer::Correctness,
    model: "openai/gpt",
    effort: Some(Effort::Low),
    required: true,
    timeout: None,
    max_turns: None,
}];

pub fn seeded(data: &[u8]) -> (TestContext, StateDb) {
    let ctx = TestContext::new().unwrap();
    std::fs::write(&ctx.state, data).unwrap();
    let state = StateDb::open(&ctx.state).unwrap();
    (ctx, state)
}

pub fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}
pub fn now() -> DateTime<Utc> {
    STAMP.parse().unwrap()
}

pub fn review_input(start: u64) -> ReviewInput {
    serde_json::from_value(serde_json::json!({
        "repo": "owner/repo", "cwd": "/offline-fixture", "mode": "staged", "base_sha": "base", "head_sha": "head",
        "changed_files": ["src/a.ts"], "hunks": [{ "file": "src/a.ts", "text": format!("@@ -1,2 +{start},2 @@ context\n line\n+added"),
            "new_start": start, "new_lines": 2, "added_lines": [start+1] }]
    })).unwrap()
}

pub fn profile() -> EffectiveProfile {
    serde_json::from_value(serde_json::json!({
        "name": "deep", "source": "cli", "reason": "fixture", "reviewers": ["correctness"],
        "samples": { "correctness": 1, "guidelines": 1, "security": 1 }, "chunk_max_files": 1,
        "chunk_max_lines": 100, "max_tool_reads": 8, "max_parallel": 1, "review_tests": "cheap",
        "verifier_effort": "low", "verify": true, "correctness_model": "correctness"
    }))
    .unwrap()
}

pub fn chunks(input: &ReviewInput, rules: &RulesByFile) -> Vec<ReviewChunk> {
    chunk_review_input(
        input,
        rules,
        ChunkLimits {
            max_files: 1,
            max_diff_lines: 100,
        },
        ChunkOptions::default(),
    )
}

pub async fn tasks<'a>(
    chunks: &'a [ReviewChunk],
    profile: &'a EffectiveProfile,
    routing: &'a ReviewRouting<'a>,
    cancel: &'a DecisionCancellation,
) -> PlannedReviews<'a> {
    plan_review_tasks(&ReviewPlanInput {
        chunks,
        reviewers: &REVIEWERS,
        profile,
        routing,
        review_tests: ReviewTestsPolicy::Cheap,
        correctness_tests_model: "openai/gpt",
        security_lens: false,
        learnings: &[],
        documentation: None,
        docs_contract: None,
        custom_agents: &[],
        custom_reviewer: None,
        decisions: None,
        cancellation: cancel,
    })
    .await
}

pub fn signature(_model: &str, agent: &str) -> Result<Option<String>, ChunkCacheError> {
    Ok(Some(if agent == "reviewer" { "1" } else { "2" }.repeat(64)))
}

pub fn args<'a>(
    input: &'a ReviewInput,
    rules: &'a RulesByFile,
    profile: &'a EffectiveProfile,
    state: &'a dyn CacheState,
    cancel: &'a CancellationToken,
) -> PrepareLocalCache<'a> {
    PrepareLocalCache {
        input,
        repo: "owner/repo",
        reviewers: &REVIEWERS,
        rules,
        context: InputPackContext::default(),
        profile,
        verifier_model: "openai/verifier",
        verifier_effort: None,
        graph_context_identity: None,
        state: Some(state),
        no_cache: false,
        fresh: false,
        signature_for: Some(&signature),
        now: now(),
        cancel,
    }
}
