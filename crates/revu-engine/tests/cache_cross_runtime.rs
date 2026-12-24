#[allow(dead_code)]
mod cache_support;

use std::{collections::BTreeMap, time::Duration};

use cache_support::*;
use revu_engine::{
    cli::local_cache::{prepare_local_cache, run_cached_reviews},
    input::{
        chunk_cache::{ChunkCacheKeyInput, anchor_finding, rebase_cached_group},
        pack::InputPackContext,
    },
    runner::{admission::AdmissionGuards, decision::DecisionCancellation, direct::create_runner},
    stages::review::{ReviewRouting, ReviewRunOptions},
    state::db::chunk_cache::CACHE_TTL,
    tools::policy::{ToolPolicy, Worktree},
};
use tokio_util::sync::CancellationToken;

#[test]
fn cache_cross_runtime_v2_bytes_and_freshness() {
    let (_ctx, state) = seeded(BASE_DB);
    let vectors = vectors();
    let key_input = ChunkCacheKeyInput::deserialize(&vectors["key_input"]).unwrap();
    let key = key_input.key().unwrap();
    assert_eq!(key, vectors["cases"]["valid"]);
    let hit = state
        .get_chunk_result("owner/repo", &key, now())
        .unwrap()
        .unwrap();
    assert_eq!(hit.run_id, vectors["hit"]["run_id"]);
    assert_eq!(hit.created_at, vectors["hit"]["created_at"]);
    assert_eq!(
        serde_json::to_value(&hit.group).unwrap(),
        vectors["hit"]["group"]
    );
    assert_eq!(
        serde_json::to_value(&hit.usage).unwrap(),
        vectors["hit"]["usage"]
    );
    assert_eq!(
        serde_json::to_value(&hit.key_components).unwrap(),
        vectors["key_components"]
    );
    assert!(
        state
            .get_chunk_result("owner/repo", &key, now() + CACHE_TTL)
            .unwrap()
            .is_some()
    );
    let rules = BTreeMap::new();
    let original = chunks(&review_input(10), &rules);
    let moved = chunks(&review_input(20), &rules);
    let finding = &hit.group.documentation.candidates[0].occurrences[0].finding;
    assert_eq!(
        anchor_finding(finding, &original[0]).unwrap(),
        hit.group.candidates[0].anchor
    );
    let rebased = rebase_cached_group(&hit.group, &moved[0]).unwrap();
    assert_eq!(rebased.candidates[0].finding.line, 21);
    assert_eq!(
        rebased.documentation.candidates[0].canonical_finding_id,
        rebased.candidates[0].finding.id
    );
    assert!(
        state
            .get_chunk_result(
                "owner/repo",
                &key,
                now() - chrono::Duration::milliseconds(1)
            )
            .unwrap()
            .is_none()
    );
    assert!(
        state
            .get_chunk_result(
                "owner/repo",
                &key,
                now() + CACHE_TTL + chrono::Duration::milliseconds(1)
            )
            .unwrap()
            .is_none()
    );
    assert!(
        state
            .get_chunk_result("other/repo", &key, now())
            .unwrap()
            .is_none()
    );
    for key in [
        "wrong",
        &"0".repeat(64),
        vectors["cases"]["stale"].as_str().unwrap(),
        vectors["cases"]["unverified"].as_str().unwrap(),
        vectors["cases"]["malformed"].as_str().unwrap(),
    ] {
        assert!(
            state
                .get_chunk_result("owner/repo", key, now())
                .unwrap()
                .is_none(),
            "unexpected hit for {key}"
        );
    }
}

use serde::Deserialize;

#[tokio::test]
async fn cache_cross_runtime_old_policy_misses_then_current_group_skips_dispatch() {
    let (ctx, state) = seeded(PROD_DB);
    let (reference_key, reference_components): (String, String) = state
        .connection()
        .query_row(
            "SELECT chunk_key, key_components_json FROM chunk_results",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    let input = review_input(20);
    let profile = profile();
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let cancel = CancellationToken::new();
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let plan = tasks(&chunks, &profile, &routing, &decision).await;
    let cache = prepare_local_cache(
        &plan,
        &args(&input, &rules, &profile, &state, &cancel),
        |warning| panic!("{warning}"),
    )
    .unwrap();
    assert_eq!(cache.groups.len(), 1);
    let expected = serde_json::from_str::<serde_json::Value>(&reference_components).unwrap();
    let actual = serde_json::to_value(&cache.groups[0].key_components).unwrap();
    assert_eq!(actual["policy_parts"], expected["policy_parts"]);
    assert_ne!(
        actual["policy_extras"]["documentation_policy"],
        expected["policy_extras"]["documentation_policy"]
    );
    assert_ne!(
        actual["policy_extras"]["verifier_prompt"],
        expected["policy_extras"]["verifier_prompt"]
    );
    assert_ne!(cache.groups[0].key, reference_key);
    assert!(cache.hits.is_empty());
    assert_eq!(cache.accounting.tasks_reused, 0);
    // Keep the capture untouched. Rebind only the owned test copy to verify
    // unchanged anchor reconstruction and no dispatch under today's policy.
    let mut current = state
        .get_chunk_result("owner/repo", &reference_key, now())
        .unwrap()
        .unwrap();
    current.chunk_key.clone_from(&cache.groups[0].key);
    current.key_components = Some(cache.groups[0].key_components.clone());
    let digest = revu_engine::stages::documentation::documentation_policy_digest();
    current
        .group
        .documentation
        .policy_digest
        .clone_from(&digest);
    current.group.documentation.inventory_prompt_digest = digest;
    state.put_verified_chunk_result(&current).unwrap();
    let cache = prepare_local_cache(
        &plan,
        &args(&input, &rules, &profile, &state, &cancel),
        |warning| panic!("{warning}"),
    )
    .unwrap();
    assert_eq!(cache.hits.len(), 1);
    assert_eq!(cache.accounting.tasks_reused, 1);
    let hit = &cache.hits[0];
    let candidate = &hit.group.candidates[0];
    assert_eq!(hit.row.run_id, "ts-production-cache-fixture");
    assert_eq!(candidate.stored.anchor.hunk_hash, vectors()["hunk_hash"]);
    assert_eq!(candidate.stored.anchor.hunk_start, Some(10));
    assert_eq!(candidate.stored.anchor.line_offset, 0);
    assert_eq!(candidate.stored.anchor.end_line_offset, Some(1));
    assert_eq!(
        (
            candidate.finding.file.as_str(),
            candidate.finding.line,
            candidate.finding.end_line
        ),
        ("src/a.ts", 20, Some(21))
    );
    assert_eq!(
        hit.group.documentation.task_ids,
        vec![plan.tasks[0].task_id.clone()]
    );
    assert_eq!(
        hit.group.documentation.candidates[0].canonical_finding_id,
        candidate.finding.id
    );
    let config = revu_core::config::parse_config("", Some(&ctx.home), &ctx.repo).unwrap();
    let runner = create_runner(
        &config,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::from_config(&config),
        None,
        Box::new(|_| panic!("cache hit must not use credentials")),
    )
    .unwrap()
    .with_admission(AdmissionGuards::default());
    // This runner has no routes frozen: even attempting to fork on a full hit would fail.
    let result = run_cached_reviews(
        &cache,
        &runner,
        &ReviewRunOptions {
            input: &input,
            rules: &rules,
            profile: &profile,
            pack: InputPackContext::default(),
            run_id: None,
            cancel: &cancel,
            timeout: Duration::from_secs(1),
            max_parallel: Some(1),
            reused: None,
            build_pack: None,
            on_reviewer_output: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(result.attempts, 0);
    assert_eq!(result.task_counts.completed, 1);
    assert!(result.reviewer_instances.is_empty());
}
