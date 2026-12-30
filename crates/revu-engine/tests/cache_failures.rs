#[allow(dead_code)]
mod cache_support;

use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
};

use cache_support::*;
use chrono::{DateTime, Utc};
use revu_core::{
    runner::RunUsage,
    types::{
        CacheFailureCause, CacheFailurePhase, CacheStatus, FindingSource, TaskCounts, Verdict,
    },
};
use revu_engine::{
    cli::{
        local_cache::{
            PersistLocalCache, merge_findings, persist_local_cache, prepare_local_cache,
        },
        local_cache_fresh::{BuildFreshCacheGroups, FreshCacheGroups, build_fresh_cache_groups},
    },
    context::linked::{LinkedConsumer, LinkedEvidence, LinkedStatus},
    input::chunk_cache::{
        AnchorError, ChunkCacheKeyComponents, anchor_finding, rebase_cached_group,
    },
    output::documentation::{
        DocumentationCandidateKind, DocumentationCandidateRecord, DocumentationContributor,
    },
    runner::decision::DecisionCancellation,
    stages::{
        review::{
            PlannedReviews, ReviewContributor, ReviewObservation, ReviewRouting, ReviewStageResult,
        },
        verify::{VerifyDisposition, VerifyKind, VerifySource, VerifyStageResult},
    },
    state::{
        StateDb,
        db::chunk_cache::{CacheState, ChunkCacheError, ChunkResult},
    },
};
use tokio_util::sync::CancellationToken;

struct Storage<'a> {
    state: &'a StateDb,
    cancel: &'a CancellationToken,
    reads: Cell<usize>,
    writes: RefCell<Vec<String>>,
    fail_lookup_at: Option<usize>,
    fail_baseline: bool,
    fail_write_at: Option<usize>,
    cancel_after_first: bool,
}

impl<'a> Storage<'a> {
    fn new(state: &'a StateDb, cancel: &'a CancellationToken) -> Self {
        Self {
            state,
            cancel,
            reads: Cell::new(0),
            writes: RefCell::new(vec![]),
            fail_lookup_at: None,
            fail_baseline: false,
            fail_write_at: None,
            cancel_after_first: false,
        }
    }
}

fn denied() -> ChunkCacheError {
    std::io::Error::from(std::io::ErrorKind::PermissionDenied).into()
}

impl CacheState for Storage<'_> {
    fn get_chunk_result(
        &self,
        repo: &str,
        key: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<ChunkResult>, ChunkCacheError> {
        self.reads.set(self.reads.get() + 1);
        if self.fail_lookup_at == Some(self.reads.get()) {
            return Err(denied());
        }
        self.state.get_chunk_result(repo, key, now)
    }
    fn latest_key_components_by_bucket(
        &self,
        repo: &str,
        now: DateTime<Utc>,
    ) -> Result<BTreeMap<String, ChunkCacheKeyComponents>, ChunkCacheError> {
        if self.fail_baseline {
            return Err(denied());
        }
        self.state.latest_key_components_by_bucket(repo, now)
    }
    fn put_verified_chunk_result(&self, input: &ChunkResult) -> Result<(), ChunkCacheError> {
        let attempted = {
            let mut writes = self.writes.borrow_mut();
            writes.push(input.chunk_key.clone());
            writes.len()
        };
        if self.fail_write_at == Some(attempted) {
            return Err(denied());
        }
        self.state.put_verified_chunk_result(input)?;
        if attempted == 1 && self.cancel_after_first {
            self.cancel.cancel();
        }
        Ok(())
    }
}

#[tokio::test]
async fn cache_failures_primary_lookup_discards_hits_baseline_error_does_not() {
    let (_ctx, db) = seeded(PROD_DB);
    let input = review_input(20);
    let mut profile = profile();
    profile.samples.correctness = 2;
    profile.samples_explicit = Some(true);
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    assert_eq!(planned.tasks.len(), 2);
    let mut fresh_args = args(&input, &rules, &profile, &db, &cancel);
    fresh_args.fresh = true;
    let fresh = prepare_local_cache(&planned, &fresh_args, |_| panic!()).unwrap();
    let seed = read_production_hit(&db);
    db.put_verified_chunk_result(&bind_seed(seed, &fresh.groups[0]))
        .unwrap();
    let mut store = Storage::new(&db, &cancel);
    store.fail_lookup_at = Some(2);
    let mut warnings = Vec::new();
    let plan = prepare_local_cache(
        &planned,
        &args(&input, &rules, &profile, &store, &cancel),
        |w| warnings.push(w.to_owned()),
    )
    .unwrap();
    assert!(!plan.active);
    assert!(plan.hits.is_empty() && plan.reused_tasks.is_empty());
    assert_eq!(
        (plan.accounting.tasks_reused, plan.accounting.tasks_total),
        (0, 2)
    );
    assert_eq!(warnings, ["local cache: off (backend failure)"]);
    let failure = plan.accounting.cache.failure.unwrap();
    assert_eq!(
        (failure.phase, failure.cause),
        (CacheFailurePhase::Lookup, CacheFailureCause::Permission)
    );
    store.fail_lookup_at = None;
    store.fail_baseline = true;
    let plan = prepare_local_cache(
        &planned,
        &args(&input, &rules, &profile, &store, &cancel),
        |_| panic!(),
    )
    .unwrap();
    assert!(plan.active);
    assert_eq!((plan.hits.len(), plan.accounting.tasks_reused), (1, 1));
    assert_eq!(
        plan.accounting.cache.miss_components.unwrap()["diagnostics unavailable"],
        1
    );
    let mut unavailable = args(&input, &rules, &profile, &store, &cancel);
    unavailable.signature_for = None;
    let plan = prepare_local_cache(&planned, &unavailable, |_| {}).unwrap();
    assert!(!plan.active);
    assert_eq!(
        (plan.accounting.tasks_reused, plan.accounting.tasks_total),
        (0, 2)
    );
}

#[tokio::test]
async fn linked_evidence_change_changes_chunk_cache_key() {
    let (_ctx, db) = seeded(PROD_DB);
    let input = review_input(20);
    let profile = profile();
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    let mut evidence = LinkedEvidence::empty(LinkedStatus::Ok);
    evidence.symbols.push("findWidget".into());
    evidence.consumers.push(LinkedConsumer {
        repo: "/fixture/linked".into(),
        symbol: "findWidget".into(),
        file: "consumer.ts".into(),
        line: 1,
    });
    let key = |evidence: &LinkedEvidence| {
        let mut settings = args(&input, &rules, &profile, &db, &cancel);
        settings.fresh = true;
        settings.context.linked = Some(evidence);
        let mut plan = prepare_local_cache(&planned, &settings, |_| panic!()).unwrap();
        assert_eq!(plan.groups.len(), 1);
        plan.groups.pop().unwrap().key
    };
    let before = key(&evidence);
    evidence.consumers[0].line = 2;
    assert_ne!(before, key(&evidence));
}

#[tokio::test]
async fn cache_failures_parseable_rows_must_match_plan_and_bucket() {
    let (_ctx, db) = seeded(PROD_DB);
    let seed = read_production_hit(&db);
    let input = review_input(10);
    let profile = profile();
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    for case in [
        "task",
        "sample",
        "reviewer",
        "lane",
        "documentation",
        "bucket",
        "correspondence",
        "baseline",
    ] {
        let db = StateDb::open(":memory:").unwrap();
        let mut row = seed.clone();
        match case {
            "task" | "sample" => {
                let id = "a".repeat(64);
                for occurrence in &mut row.group.documentation.candidates[0].occurrences {
                    if case == "task" {
                        occurrence.task_id.clone_from(&id);
                    }
                }
                if case == "sample" {
                    row.group.sample_count = 2;
                    row.group.documentation.task_ids.push(id);
                } else {
                    row.group.documentation.task_ids[0] = id;
                }
            }
            "reviewer" | "lane" => {
                let mut f = row.group.candidates[0].finding.finding().unwrap();
                if case == "reviewer" {
                    f.source = FindingSource::Security;
                } else {
                    f.custom_agent_name = Some("unrelated".into());
                }
                row.group.candidates[0].finding =
                    revu_engine::input::chunk_cache::CachedFinding::from_finding(&f).unwrap();
                let record = &mut row.group.documentation.candidates[0];
                record.digest =
                    revu_engine::output::documentation::documentation_candidate_digest(&f);
                record.receipt_digest =
                    revu_engine::output::documentation::documentation_receipt_digest(&f);
            }
            "documentation" => {
                row.group.documentation_binding =
                    Some(revu_engine::input::chunk_cache::DocumentationCacheBinding {
                        selector_version: "selector-v1".into(),
                        base_sha: "base".into(),
                        digest: "0".repeat(64),
                        claims: vec![revu_engine::input::chunk_cache::DocumentationClaimBinding {
                            task_id: row.group.documentation.task_ids[0].clone(),
                            claim_ids: vec![format!("docs:{}", "1".repeat(64))],
                        }],
                    });
            }
            "bucket" | "baseline" => {
                row.key_components.as_mut().unwrap().model = "other/model".into()
            }
            "correspondence" => {}
            _ => unreachable!(),
        }
        if case == "baseline" {
            row.chunk_key = "9".repeat(64);
        }
        db.put_verified_chunk_result(&row).unwrap();
        if case == "correspondence" {
            row.group.documentation.candidates[0].occurrences[0].task_id = "bad".into();
            db.connection()
                .execute(
                    "UPDATE chunk_results SET findings_json=? WHERE chunk_key=?",
                    [serde_json::to_string(&row.group).unwrap(), row.chunk_key],
                )
                .unwrap();
        }
        let cache = prepare_local_cache(
            &planned,
            &args(&input, &rules, &profile, &db, &cancel),
            |_| panic!(),
        )
        .unwrap();
        assert!(cache.active && cache.hits.is_empty(), "{case}");
        assert_eq!(
            (cache.accounting.tasks_total, cache.accounting.tasks_reused),
            (1, 0)
        );
        if case == "baseline" {
            assert_eq!(
                cache.accounting.cache.miss_components.unwrap()["no prior row"],
                1
            );
        }
    }
    let mut no_hunks = planned;
    no_hunks.tasks[0].chunk.to_mut().input.hunks.clear();
    let store = Storage::new(&db, &cancel);
    let cache = prepare_local_cache(
        &no_hunks,
        &args(&input, &rules, &profile, &store, &cancel),
        |_| panic!(),
    )
    .unwrap();
    assert!(!cache.active && cache.reused_tasks.is_empty());
    assert_eq!(cache.accounting.tasks_total, 1);
    assert_eq!(store.reads.get(), 0);
}

fn read_production_hit(db: &StateDb) -> ChunkResult {
    let key: String = db
        .connection()
        .query_row("SELECT chunk_key FROM chunk_results", [], |r| r.get(0))
        .unwrap();
    db.get_chunk_result("owner/repo", &key, now())
        .unwrap()
        .unwrap()
}

fn bind_seed(
    mut hit: ChunkResult,
    plan: &revu_engine::cli::local_cache::LocalCacheGroup<'_, '_>,
) -> ChunkResult {
    // These tests exercise independent cache invariants using a current-policy row.
    let policy = revu_engine::stages::documentation::documentation_policy_digest();
    hit.group.documentation.policy_digest.clone_from(&policy);
    hit.group.documentation.inventory_prompt_digest = policy;
    hit.chunk_key.clone_from(&plan.key);
    hit.group.documentation.task_ids = vec![plan.task.task_id.clone()];
    for record in &mut hit.group.documentation.candidates {
        for item in &mut record.occurrences {
            item.task_id.clone_from(&plan.task.task_id);
        }
    }
    hit.run_id = "rust-test".into();
    hit.key_components = Some(plan.key_components.clone());
    hit
}

#[tokio::test]
async fn cache_failures_write_through_error_and_stop_on_both_cancellation_timings() {
    let (_ctx, db) = seeded(PROD_DB);
    let seed = read_production_hit(&db);
    let input = review_input(10);
    let mut profile = profile();
    profile.samples.correctness = 3;
    profile.samples_explicit = Some(true);
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    let plan_cancel = CancellationToken::new();
    let mut settings = args(&input, &rules, &profile, &db, &plan_cancel);
    settings.fresh = true;
    let plan = prepare_local_cache(&planned, &settings, |_| panic!()).unwrap();
    assert_eq!(plan.groups.len(), 3);
    let completion = FreshCacheGroups {
        proposals: plan
            .groups
            .iter()
            .map(|g| bind_seed(seed.clone(), g))
            .collect(),
        rejections: BTreeMap::new(),
    };
    let keys: Vec<_> = completion
        .proposals
        .iter()
        .map(|p| p.chunk_key.clone())
        .collect();
    for mode in ["middle-failure", "before", "after", "readonly"] {
        let state = StateDb::open(":memory:").unwrap();
        let cancel = CancellationToken::new();
        let mut store = Storage::new(&state, &cancel);
        match mode {
            "middle-failure" => store.fail_write_at = Some(2),
            "before" => cancel.cancel(),
            "after" => store.cancel_after_first = true,
            "readonly" => state
                .connection()
                .execute_batch("PRAGMA query_only=ON")
                .unwrap(),
            _ => unreachable!(),
        }
        let result = persist_local_cache(
            &plan,
            &PersistLocalCache {
                repo: "owner/repo",
                run_id: "rust-test",
                created_at: STAMP,
                completion: &completion,
                state: &store,
                configured_signature: Some(&signature),
                execution_signature: Some(&signature),
                cancel: &cancel,
            },
            |_| panic!(),
        );
        let present = keys
            .iter()
            .map(|key| {
                state
                    .get_chunk_result("owner/repo", key, now())
                    .unwrap()
                    .is_some()
            })
            .collect::<Vec<_>>();
        match mode {
            "middle-failure" => {
                assert_eq!(*store.writes.borrow(), keys);
                assert_eq!(present, [true, false, true]);
                let cache = result.unwrap().cache;
                assert_eq!(
                    (cache.status, cache.written, cache.rejected),
                    (CacheStatus::Partial, Some(2), Some(1))
                );
                let failure = cache.failure.unwrap();
                assert_eq!(
                    (failure.phase, failure.cause),
                    (CacheFailurePhase::Write, CacheFailureCause::Permission)
                );
            }
            "before" => {
                assert!(result.is_err());
                assert!(store.writes.borrow().is_empty());
                assert_eq!(present, [false; 3]);
            }
            "after" => {
                assert!(result.is_err());
                assert_eq!(*store.writes.borrow(), keys[..1]);
                assert_eq!(present, [true, false, false]);
            }
            "readonly" => {
                assert_eq!(present, [false; 3]);
                let cache = result.unwrap().cache;
                assert_eq!((cache.written, cache.rejected), (Some(0), Some(3)));
                assert_eq!(cache.failure.unwrap().cause, CacheFailureCause::Readonly);
            }
            _ => unreachable!(),
        }
    }
}

#[tokio::test]
async fn cache_failures_corrupt_payloads_are_independent_misses() {
    let (_ctx, db) = seeded(PROD_DB);
    let valid = read_production_hit(&db);
    let input = review_input(10);
    let mut profile = profile();
    profile.samples.correctness = 5;
    profile.samples_explicit = Some(true);
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    let mut settings = args(&input, &rules, &profile, &db, &cancel);
    settings.fresh = true;
    let plan = prepare_local_cache(&planned, &settings, |_| panic!()).unwrap();
    assert_eq!(plan.groups.len(), 5);
    for group in &plan.groups {
        db.put_verified_chunk_result(&bind_seed(valid.clone(), group))
            .unwrap();
    }
    for (position, (column, value)) in [
        ("findings_json", "broken"),
        ("findings_json", "{\"version\":3}"),
        ("usage_json", "broken"),
        ("usage_json", r#"{"version":1,"usage":{"input":1,"cache_read":0,"cache_write":0,"output":1,"reasoning":0,"turns":1,"first_turn_cache_read":null}}"#),
    ]
    .into_iter()
    .enumerate()
    {
        let key = &plan.groups[position].key;
        db.connection()
            .execute(
                &format!("UPDATE chunk_results SET {column}=? WHERE chunk_key=?"),
                [value, key],
            )
            .unwrap();
        assert!(
            db.get_chunk_result(&input.repo, key, now())
                .unwrap()
                .is_none()
        );
    }
    settings.fresh = false;
    let cache = prepare_local_cache(&planned, &settings, |_| panic!()).unwrap();
    assert_eq!(
        (cache.accounting.tasks_total, cache.accounting.tasks_reused),
        (5, 1)
    );
    assert_eq!(cache.hits.len(), 1);
    assert_eq!(cache.hits[0].key, plan.groups[4].key);
    assert_eq!(cache.hits[0].row.usage, valid.usage);
    assert_eq!(cache.hits[0].group.candidates.len(), 1);
}

#[test]
fn cache_failures_anchors_reject_missing_short_deleted_ambiguous_and_spanning() {
    let (_ctx, db) = seeded(PROD_DB);
    let hit = read_production_hit(&db);
    let rules = BTreeMap::new();
    let mut chunk = chunks(&review_input(10), &rules).remove(0);
    let mut finding = hit.group.documentation.candidates[0].occurrences[0]
        .finding
        .clone();
    assert!(rebase_cached_group(&hit.group, &chunk).is_some());
    finding.line = 12;
    finding.end_line = None;
    assert_eq!(
        anchor_finding(&finding, &chunk),
        Err(AnchorError::OutsideHunks)
    );
    finding.line = 10;
    finding.end_line = Some(21);
    let second = review_input(20).hunks.remove(0);
    chunk.input.hunks.push(second);
    assert_eq!(
        anchor_finding(&finding, &chunk),
        Err(AnchorError::OutsideHunks)
    );
    finding.end_line = Some(11);
    assert_eq!(
        anchor_finding(&finding, &chunk),
        Err(AnchorError::AmbiguousHunk)
    );
    assert!(rebase_cached_group(&hit.group, &chunk).is_none());
    chunk.input.hunks[1].new_lines = 0;
    assert!(rebase_cached_group(&hit.group, &chunk).is_none());
    chunk.input.hunks.pop();
    chunk.input.hunks[0].new_lines = 1;
    assert!(rebase_cached_group(&hit.group, &chunk).is_none());
    chunk.input.hunks.clear();
    assert!(rebase_cached_group(&hit.group, &chunk).is_none());
}

#[tokio::test]
async fn cache_failures_persistence_rechecks_identity_and_signatures_independently() {
    let (_ctx, db) = seeded(PROD_DB);
    let seed = read_production_hit(&db);
    let input = review_input(10);
    let mut profile = profile();
    profile.samples.correctness = 2;
    profile.samples_explicit = Some(true);
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    // Use a second routed model so signature changes can affect just one planned group.
    let mut planned = tasks(&chunks, &profile, &routing, &decision).await;
    planned.tasks[1].config.model = "openai/other";
    let mut settings = args(&input, &rules, &profile, &db, &cancel);
    settings.fresh = true;
    let plan = prepare_local_cache(&planned, &settings, |_| panic!()).unwrap();
    for (case, reason) in [
        ("repository", "proposal mismatch: repository"),
        ("run", "proposal mismatch: run_id"),
        ("time", "proposal mismatch: created_at"),
        ("sample", "proposal mismatch: sample_count"),
        ("documentation", "proposal mismatch: documentation"),
        ("missing", "proposal mismatch: missing"),
        ("duplicate", "proposal mismatch: duplicate chunk_key"),
        ("configured-change", "backend signature invalid"),
        ("configured-remove", "backend signature unavailable"),
        ("execution-change", "backend signature invalid"),
        ("execution-remove", "backend signature invalid"),
    ] {
        let state = StateDb::open(":memory:").unwrap();
        let mut proposals: Vec<_> = plan
            .groups
            .iter()
            .map(|g| bind_seed(seed.clone(), g))
            .collect();
        let mut unplanned = proposals[0].clone();
        unplanned.chunk_key = "0".repeat(64);
        match case {
            "repository" => proposals[0].repo = "other/repo".into(),
            "run" => proposals[0].run_id = "old-run".into(),
            "time" => proposals[0].created_at = "2025-01-01T00:00:00.000Z".into(),
            "sample" => proposals[0].group.sample_count = 2,
            "documentation" => {
                proposals[0].group.documentation_binding =
                    Some(revu_engine::input::chunk_cache::DocumentationCacheBinding {
                        selector_version: "wrong".into(),
                        base_sha: "base".into(),
                        digest: "0".repeat(64),
                        claims: vec![],
                    })
            }
            "missing" => {
                proposals.remove(0);
            }
            "duplicate" => proposals.push(proposals[0].clone()),
            _ => {}
        }
        proposals.push(unplanned);
        let completion = FreshCacheGroups {
            proposals,
            rejections: BTreeMap::new(),
        };
        let changed = |model: &str, agent: &str| {
            if model == "openai/gpt" && agent == "reviewer" {
                Ok(if case.ends_with("remove") {
                    None
                } else {
                    Some("a".repeat(64))
                })
            } else {
                signature(model, agent)
            }
        };
        let result = persist_local_cache(
            &plan,
            &PersistLocalCache {
                repo: &input.repo,
                run_id: "rust-test",
                created_at: STAMP,
                completion: &completion,
                state: &state,
                configured_signature: Some(if case.starts_with("configured") {
                    &changed
                } else {
                    &signature
                }),
                execution_signature: Some(if case.starts_with("execution") {
                    &changed
                } else {
                    &signature
                }),
                cancel: &cancel,
            },
            |warning| assert_eq!(warning, "local cache: rejected 1 unplanned proposal"),
        )
        .unwrap();
        assert_eq!(result.cache.status, CacheStatus::Partial);
        assert_eq!(
            (result.cache.written, result.cache.rejected),
            (Some(1), Some(1))
        );
        assert_eq!(result.cache.rejections.unwrap()[reason], 1, "{case}");
        assert!(
            state
                .get_chunk_result(&input.repo, &plan.groups[0].key, now())
                .unwrap()
                .is_none()
        );
        assert!(
            state
                .get_chunk_result(&input.repo, &plan.groups[1].key, now())
                .unwrap()
                .is_some()
        );
        assert!(
            state
                .get_chunk_result(&input.repo, &"0".repeat(64), now())
                .unwrap()
                .is_none()
        );
    }
}

fn stage_evidence(
    tasks: &PlannedReviews<'_>,
    seed: &ChunkResult,
) -> (ReviewStageResult, VerifyStageResult) {
    let mapping = &seed.group.documentation.candidates[0];
    let item = &mapping.occurrences[0];
    let mut review = ReviewStageResult {
        findings: vec![item.canonical_finding.clone().unwrap()],
        observations: vec![],
        contributors: BTreeMap::new(),
        reviewer_instances: vec![],
        task_counts: TaskCounts {
            planned: 2,
            completed: 2,
            successful: 2,
            failed: 0,
        },
        usage: RunUsage::default(),
        usage_complete: true,
        known_cost: None,
        cost_reported: None,
        attempts: 2,
        complete: true,
        sample_plans: BTreeMap::new(),
    };
    for task in &tasks.tasks {
        review.observations.push(ReviewObservation {
            task_id: task.task_id.clone(),
            reviewer: task.config.reviewer,
            sample: task.sample_index,
            chunk: task.chunk_index,
            model: task.config.model.into(),
            effort: task.config.effort,
            attempted: true,
            successful: true,
            skip_reason: None,
            raw_findings: if task.task_index == 0 {
                vec![item.finding.clone()]
            } else {
                vec![]
            },
            diagnostic: None,
        });
        review.reviewer_instances.push(serde_json::from_value(serde_json::json!({
            "task_id": task.task_id, "reviewer": task.config.reviewer, "chunk": task.chunk_index, "sample": task.sample_index,
            "model": task.config.model, "variant": task.config.effort, "tokens_est": 29, "cached_input_tokens": 3,
            "usage_complete": true, "usage": seed.usage,
        })).unwrap());
    }
    let first = &tasks.tasks[0];
    let canonical = &review.findings[0];
    review.contributors.insert(
        canonical.id.clone(),
        vec![ReviewContributor {
            task_id: first.task_id.clone(),
            raw_id: item.raw_id.clone(),
            reviewer: first.config.reviewer,
            chunk: first.chunk_index,
            sample: first.sample_index,
        }],
    );
    let mut verify = VerifyStageResult {
        findings: review.findings.clone(),
        ..VerifyStageResult::default()
    };
    verify.dispositions.insert(
        canonical.id.clone(),
        VerifyDisposition {
            source: VerifySource::Runner,
            kind: VerifyKind::Real,
            verdict: Some(Verdict::Real),
            reason: canonical.verifier_reason.clone(),
            line: Some(canonical.line),
            successful: true,
            cache_eligible: true,
        },
    );
    verify
        .documentation
        .candidates
        .push(DocumentationCandidateRecord {
            candidate_id: mapping.candidate_id.clone(),
            group_id: mapping.group_id.clone(),
            digest: mapping.digest.clone(),
            receipt_digest: mapping.receipt_digest.clone(),
            canonical_finding_id: canonical.id.clone(),
            finding: canonical.clone(),
            occurrences: vec![DocumentationContributor {
                raw_id: Some(item.raw_id.clone()),
                finding: item.finding.clone(),
            }],
            kind: DocumentationCandidateKind::RepositoryOnly,
            claims: vec![],
            complete: true,
            suppression_reason: None,
            suppression_diagnostic_reason: None,
        });
    (review, verify)
}

#[tokio::test]
async fn cache_failures_stage_rejections_keep_independent_complete_group() {
    let (_ctx, fixture) = seeded(PROD_DB);
    let seed = read_production_hit(&fixture);
    let state = StateDb::open(":memory:").unwrap();
    let input = review_input(10);
    let mut profile = profile();
    profile.samples.correctness = 2;
    profile.samples_explicit = Some(true);
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    let mut settings = args(&input, &rules, &profile, &state, &cancel);
    settings.fresh = true;
    let plan = prepare_local_cache(&planned, &settings, |_| panic!()).unwrap();
    for (case, reason) in [
        ("success", ""),
        ("failed", "sample completeness"),
        ("attribution", "attribution unavailable"),
        ("dispositions", "dispositions unavailable"),
        ("duplicate", "raw/canonical/assessed mapping"),
        ("raw-content", "documentation coverage: raw-content"),
        ("mapping", "raw/canonical/assessed mapping"),
        ("source", "source mismatch"),
        ("verifier", "raw/canonical/assessed mapping"),
        ("outside", "anchor:outside-hunks"),
        ("span", "anchor:outside-hunks"),
    ] {
        let state = StateDb::open(":memory:").unwrap();
        let (mut review, mut verify) = stage_evidence(&planned, &seed);
        let id = review.findings[0].id.clone();
        match case {
            "success" => {}
            "failed" => review.observations[0].successful = false,
            "attribution" => review.contributors.clear(),
            "dispositions" => verify.dispositions.clear(),
            "duplicate" => {
                let raw = review.observations[0].raw_findings[0].clone();
                review.observations[0].raw_findings.push(raw);
            }
            "raw-content" => verify.documentation.candidates[0].occurrences[0]
                .finding
                .body
                .push('!'),
            "mapping" => review.contributors.get_mut(&id).unwrap()[0].sample += 1,
            "source" => review.findings[0].source = FindingSource::Security,
            "verifier" => verify.dispositions.get_mut(&id).unwrap().cache_eligible = false,
            "outside" => {
                review.findings[0].line = 12;
                review.findings[0].end_line = None;
            }
            "span" => review.findings[0].end_line = Some(21),
            _ => unreachable!(),
        }
        let proposals = build_fresh_cache_groups(
            &plan,
            &BuildFreshCacheGroups {
                repo: &input.repo,
                run_id: "rust-test",
                created_at: STAMP,
                review: &review,
                verify: &verify,
                execution_signature: Some(&signature),
                cancel: &cancel,
            },
        )
        .unwrap();
        if reason.is_empty() {
            assert!(
                proposals.rejections.is_empty(),
                "{:?}",
                proposals.rejections
            );
            assert_eq!(proposals.proposals.len(), 2);
            let row = &proposals.proposals[0];
            assert_eq!(row.usage, seed.usage);
            assert_eq!(row.group.candidates[0].canonical_finding_id, id);
            assert_eq!(
                row.group.documentation.candidates[0].occurrences[0].task_id,
                planned.tasks[0].task_id
            );
        } else {
            assert_eq!(
                proposals.rejections[&plan.groups[0].task.task_id], reason,
                "{case}"
            );
            assert_eq!(proposals.proposals.len(), 1);
            assert!(
                merge_findings(&plan, &review, &verify, Default::default())
                    .findings
                    .iter()
                    .any(|f| f.id == id)
            );
        }
        assert!(
            proposals
                .proposals
                .last()
                .unwrap()
                .group
                .documentation
                .zero_candidates
        );
        let written = persist_local_cache(
            &plan,
            &PersistLocalCache {
                repo: &input.repo,
                run_id: "rust-test",
                created_at: STAMP,
                completion: &proposals,
                state: &state,
                configured_signature: Some(&signature),
                execution_signature: Some(&signature),
                cancel: &cancel,
            },
            |_| panic!(),
        )
        .unwrap();
        assert_eq!(
            written.cache.written,
            Some(if reason.is_empty() { 2 } else { 1 })
        );
        let reused = prepare_local_cache(
            &planned,
            &args(&input, &rules, &profile, &state, &cancel),
            |_| panic!(),
        )
        .unwrap();
        assert_eq!(reused.hits.len(), if reason.is_empty() { 2 } else { 1 });
    }
}

#[tokio::test]
async fn cache_failures_fresh_winner_and_qualifying_negative_disposition_override_cache() {
    let (_ctx, state) = seeded(PROD_DB);
    let seed = read_production_hit(&state);
    let input = review_input(10);
    let profile = profile();
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let planned = tasks(&chunks, &profile, &routing, &decision).await;
    let plan = prepare_local_cache(
        &planned,
        &args(&input, &rules, &profile, &state, &cancel),
        |_| panic!(),
    )
    .unwrap();
    assert!(
        plan.hits.is_empty(),
        "historical policy cannot supply a winner"
    );
    let seed = bind_seed(seed, &plan.groups[0]);
    state.put_verified_chunk_result(&seed).unwrap();
    let plan = prepare_local_cache(
        &planned,
        &args(&input, &rules, &profile, &state, &cancel),
        |_| panic!(),
    )
    .unwrap();
    assert_eq!(plan.hits.len(), 1);
    let (review, mut verify) = stage_evidence(&planned, &seed);
    let fresh = merge_findings(&plan, &review, &verify, Default::default());
    assert_eq!(fresh.findings, verify.findings);
    assert!(fresh.cache_runs.is_empty() && fresh.equivalence.is_empty());
    assert_eq!(
        fresh.documentation[0].canonical_finding_id,
        verify.findings[0].id
    );
    let id = verify.findings.pop().unwrap().id;
    let disposition = verify.dispositions.get_mut(&id).unwrap();
    disposition.kind = VerifyKind::False;
    disposition.verdict = Some(Verdict::False);
    assert!(
        merge_findings(&plan, &review, &verify, Default::default())
            .findings
            .is_empty()
    );
    verify.dispositions.get_mut(&id).unwrap().successful = false;
    let cached = merge_findings(&plan, &review, &verify, Default::default());
    assert_eq!(cached.findings.len(), 1);
    assert_eq!(cached.cache_runs[&cached.findings[0].id], seed.run_id);
    let finding = &cached.findings[0];
    let record = &cached.documentation[0];
    assert_eq!(
        cached.attributions[&finding.id],
        planned.tasks[0].chunk.chunk.wire.id
    );
    assert_eq!(
        (&record.canonical_finding_id, &record.finding),
        (&finding.id, finding)
    );
    assert_eq!(
        record.occurrences[0].finding,
        seed.group.documentation.candidates[0].occurrences[0].finding
    );
}
