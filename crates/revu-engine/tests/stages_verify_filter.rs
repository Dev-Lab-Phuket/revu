use revu_core::types::{Finding, ReviewInput, Severity, Verdict};
use revu_engine::{
    runner::{
        contracts::{RunFailure, Runner},
        http::TransportError,
    },
    stages::{
        filter::{FilterError, FilterInput, filter_findings, location_key},
        verify::{
            VerifyKind, VerifyMemo, VerifyMemoContext, VerifyOptions, VerifySource,
            run_verify_stage, verify_task_id,
        },
    },
    state::db::stages::{StageStateError, VerdictMemoEntry, VerdictMemoKey},
};
use serde_json::json;
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    time::Duration,
};
use tokio_util::sync::CancellationToken;
mod support {
    pub mod stages;
}
use support::stages::{FakeRunner, foundation_fixture};

#[tokio::test]
async fn stages_gate_verify_reference_prompt_dispositions_and_filter() {
    use revu_engine::stages::verify::verifier_prompt_digest;
    let reference: serde_json::Value = serde_json::from_str(include_str!(
        "../../../parity/stages/verify_filter/reference.json"
    ))
    .unwrap();
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.rs"), "one\ntwo\nthree\n").unwrap();
    let input = review_input(root.path());
    let findings: Vec<Finding> = serde_json::from_value(reference["findings"].clone()).unwrap();
    let cancel = CancellationToken::new();
    let mut runner = FakeRunner::new([
        FakeRunner::text("[]"),
        FakeRunner::text(reference["verdicts"].to_string()),
    ]);
    let result = run_verify_stage(&input, &findings, &mut [&mut runner], &opts(&cancel))
        .await
        .unwrap();
    assert_eq!(
        verifier_prompt_digest(),
        "fc41d1f3ec82c9c20797f91de4124da8573af0489ba23e7496ff455481087cd6"
    );
    assert_eq!(
        result.attempts[0].task_id,
        reference["taskId"].as_str().unwrap()
    );
    let calls = runner
        .calls
        .iter()
        .map(|c| json!({"model":c.model,"agent":c.agent,"prompt":c.prompt}))
        .collect::<Vec<_>>();
    // Keep the historical capture immutable and account only for the new premise check.
    let mut expected = reference["calls"].clone();
    for call in expected.as_array_mut().unwrap() {
        let original = call["prompt"].as_str().unwrap();
        call["prompt"] = json!(original.replace("## Candidates\n", "When a finding depends on library, language or platform behaviour, test that premise against what you can read locally, including repository usage, pinned versions, vendored or installed source, types and tests. Answer \"unsure\" if the premise is doubtful and \"false\" if it is contradicted, but do not answer \"unsure\" just because documentation is unavailable.\n\n## Candidates\n"));
    }
    assert_eq!(json!(calls), expected);
    assert_eq!(json!(result.findings), reference["result"]["findings"]);
    for (id, disposition) in &result.dispositions {
        let kind = match disposition.kind {
            VerifyKind::Real => "real",
            VerifyKind::False => "false",
            VerifyKind::Unsure => "unsure",
            other => panic!("unexpected disposition: {other:?}"),
        };
        assert_eq!(
            json!({"source":"runner","kind":kind,"verdict":disposition.verdict,"line":disposition.line,"reason":disposition.reason,"successful":disposition.successful,"cache_eligible":disposition.cache_eligible}),
            reference["result"]["dispositions"][id]
        );
    }
    let filtered = filter_findings(FilterInput {
        repo_key: &input.repo,
        cwd: root.path(),
        findings: &result.findings,
        posted: &BTreeSet::new(),
        open_by_location: None,
        rejected: None,
        max_inline: Some(0),
        inline_min_severity: None,
        nitpicks: Some(false),
        risk: None,
        learnings: &[],
        in_diff: Some(&|f| f.id != "unsure"),
    })
    .unwrap();
    assert_eq!(json!(filtered.findings), reference["filtered"]["findings"]);
    assert_eq!(
        json!(filtered.outside_diff),
        reference["filtered"]["outsideDiff"]
    );
    assert_eq!(
        json!(filtered.inline_overflow),
        reference["filtered"]["inlineOverflow"]
    );
}

#[tokio::test(start_paused = true)]
async fn stages_gate_verify_four_batches_start_and_settle_in_reference_order() {
    use revu_engine::runner::{
        contracts::{Billing, BoxFuture, RunFailure, RunMeta, RunOptions, RunResult, RunUsage},
        routing::RouteError,
    };
    use std::sync::{Arc, Mutex};
    #[derive(Default)]
    struct Counts {
        active: usize,
        maximum: usize,
        starts: usize,
        completion: Vec<usize>,
    }
    struct Parallel {
        counts: Arc<Mutex<Counts>>,
        lane: usize,
    }
    impl Runner for Parallel {
        fn freeze_routes(&mut self, _: &[&str]) -> Result<(), RouteError> {
            Ok(())
        }
        fn signature(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn billing_for_model(&self, _: &str) -> Option<Billing> {
            None
        }
        fn run<'a>(
            &'a mut self,
            options: RunOptions<'a>,
        ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
            Box::pin(async move {
                let start = {
                    let mut m = self.counts.lock().unwrap();
                    let start = m.starts;
                    m.starts += 1;
                    m.active += 1;
                    m.maximum = m.maximum.max(m.active);
                    start
                };
                tokio::time::sleep(Duration::from_millis(10 * (4 - self.lane as u64))).await;
                {
                    let mut m = self.counts.lock().unwrap();
                    m.active -= 1;
                    m.completion.push(start);
                }
                let list = options
                    .prompt
                    .split_once("## Candidates\n")
                    .unwrap()
                    .1
                    .split_once("\n\n## Untrusted documentation evidence")
                    .unwrap()
                    .0;
                let candidates: Vec<serde_json::Value> = serde_json::from_str(list).unwrap();
                assert!(candidates.len() <= 5);
                let text = json!(
                    candidates
                        .iter()
                        .map(|f| verdict(
                            f["id"].as_str().unwrap(),
                            "real",
                            f["line"].as_u64().unwrap()
                        ))
                        .collect::<Vec<_>>()
                )
                .to_string();
                Ok(RunResult {
                    text,
                    meta: RunMeta {
                        usage: RunUsage {
                            input: 3,
                            turns: 1,
                            ..RunUsage::default()
                        },
                        ..RunMeta::default()
                    },
                })
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("a.rs"),
        (1..=23).map(|i| format!("line {i}\n")).collect::<String>(),
    )
    .unwrap();
    let input = review_input(root.path());
    let findings = (1..=23)
        .map(|line| finding(&line.to_string(), "a.rs", line))
        .collect::<Vec<_>>();
    let counts = Arc::new(Mutex::new(Counts::default()));
    let mut sessions = (0..5)
        .map(|lane| Parallel {
            counts: counts.clone(),
            lane,
        })
        .collect::<Vec<_>>();
    let mut runners = sessions
        .iter_mut()
        .map(|runner| runner as &mut dyn Runner)
        .collect::<Vec<_>>();
    let cancel = CancellationToken::new();
    let result = run_verify_stage(&input, &findings, &mut runners, &opts(&cancel))
        .await
        .unwrap();
    assert!(result.complete);
    assert_eq!(
        (
            result.attempts.len(),
            result.usage.input,
            result.task_counts.successful
        ),
        (5, 15, 5)
    );
    assert_eq!(
        result.findings.iter().map(|f| f.line).collect::<Vec<_>>(),
        (1..=23).collect::<Vec<_>>()
    );
    let counts = counts.lock().unwrap();
    assert_eq!(counts.maximum, 4);
    assert_eq!(counts.completion, [3, 2, 1, 0, 4]);
}

#[tokio::test]
async fn stages_gate_verify_terminal_stop_keeps_settled_sibling_and_measured_usage() {
    use revu_engine::runner::contracts::{RunError, RunFailure, RunMeta, RunUsage};
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("a.rs"),
        (1..=16).map(|i| format!("line {i}\n")).collect::<String>(),
    )
    .unwrap();
    let input = review_input(root.path());
    let findings = (1..=16)
        .map(|line| finding(&line.to_string(), "a.rs", line))
        .collect::<Vec<_>>();
    let cancel = CancellationToken::new();
    let mut first = FakeRunner::new([FakeRunner::text(
        json!(
            (1..=5)
                .map(|line| verdict(&line.to_string(), "real", line))
                .collect::<Vec<_>>()
        )
        .to_string(),
    )]);
    let mut stop = FakeRunner::new([Err(RunFailure {
        kind: RunError::Authority,
        meta: Box::new(RunMeta {
            usage: RunUsage {
                input: 7,
                ..RunUsage::default()
            },
            cost_reported: Some(0.25),
            ..RunMeta::default()
        }),
    })]);
    let mut never = FakeRunner::default();
    let stopped = run_verify_stage(
        &input,
        &findings,
        &mut [&mut first, &mut stop, &mut never],
        &opts(&cancel),
    )
    .await
    .unwrap_err();
    assert!(matches!(stopped.error, RunError::Authority));
    assert_eq!(stopped.partial.findings.len(), 5);
    assert_eq!(stopped.partial.usage.input, 7);
    assert_eq!(stopped.partial.known_cost, Some(0.25));
    assert_eq!(stopped.partial.cost_reported, None);
    assert_eq!(stopped.partial.attempts.len(), 2);
    assert_eq!(stopped.partial.task_counts.planned, 4);
    assert!(never.calls.is_empty());
    assert_eq!(stopped.partial.dispositions["6"].kind, VerifyKind::Failure);
    assert!(!stopped.partial.dispositions.contains_key("11"));
}

#[tokio::test]
async fn stages_gate_verify_docs_memo_binds_repository_receipts_and_bypasses_external() {
    use revu_engine::output::documentation::{
        DocumentationCandidateKind, DocumentationCandidateRecord, DocumentationHttpCounts,
        DocumentationInventoryResult,
    };
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.rs"), "one\ntwo\nthree\n").unwrap();
    let input = review_input(root.path());
    let finding = finding("repo-doc", "a.rs", 1);
    let record = DocumentationCandidateRecord {
        candidate_id: "candidate".into(),
        group_id: "group".into(),
        digest: "placeholder".into(),
        receipt_digest: None,
        canonical_finding_id: finding.id.clone(),
        finding: finding.clone(),
        occurrences: vec![],
        kind: DocumentationCandidateKind::RepositoryOnly,
        claims: vec![],
        complete: true,
        suppression_reason: None,
        suppression_diagnostic_reason: None,
    };
    let task_count = revu_core::types::TaskCounts {
        planned: 0,
        completed: 0,
        successful: 0,
        failed: 0,
    };
    let inv = DocumentationInventoryResult {
        candidates: vec![record],
        claims: vec![],
        evidence: vec![],
        links: vec![],
        assessments: vec![],
        conflicting_evidence_ids: vec![],
        task_counts: task_count,
        http: DocumentationHttpCounts::default(),
        complete: true,
        suppression_reasons: vec![],
    };
    let mut answer = verdict(&finding.id, "false", 1);
    answer["documentation"] = json!({"candidate_id":"candidate","group_id":"group","reason_source":"repository","evidence_claims":[],"claims":[]});
    let memo = Memo::default();
    let cancel = CancellationToken::new();
    let options = |documentation| VerifyOptions {
        documentation: Some(documentation),
        memo: Some(VerifyMemoContext {
            store: &memo,
            repo: &input.repo,
            model: "frozen",
        }),
        ..opts(&cancel)
    };
    let mut live = FakeRunner::new([FakeRunner::text(json!([answer]).to_string())]);
    let recorded = run_verify_stage(
        &input,
        std::slice::from_ref(&finding),
        &mut [&mut live],
        &options(&inv),
    )
    .await
    .unwrap();
    assert!(recorded.complete);
    assert_eq!(memo.writes.borrow().len(), 1);
    let mut replay = FakeRunner::default();
    let reused = run_verify_stage(
        &input,
        std::slice::from_ref(&finding),
        &mut [&mut replay],
        &options(&inv),
    )
    .await
    .unwrap();
    assert_eq!(reused.reused, 1);
    assert_eq!(
        reused.documentation.candidates,
        recorded.documentation.candidates
    );
    assert!(replay.calls.is_empty());
    memo.writes.borrow_mut()[0].final_receipt_digest = Some("changed".into());
    let mut live = FakeRunner::new([FakeRunner::text(json!([answer]).to_string())]);
    let refreshed = run_verify_stage(
        &input,
        std::slice::from_ref(&finding),
        &mut [&mut live],
        &options(&inv),
    )
    .await
    .unwrap();
    assert_eq!(refreshed.reused, 0);
    assert_eq!(live.calls.len(), 1);
    let mut external = inv.clone();
    external.candidates[0].kind = DocumentationCandidateKind::External;
    answer["documentation"]["reason_source"] = json!("documentation");
    let mut live = FakeRunner::new([FakeRunner::text(json!([answer]).to_string())]);
    let before = (memo.reads.get(), memo.writes.borrow().len());
    let external_result =
        run_verify_stage(&input, &[finding], &mut [&mut live], &options(&external))
            .await
            .unwrap();
    assert!(external_result.complete);
    assert_eq!(before, (memo.reads.get(), memo.writes.borrow().len()));

    let ordinary = Finding {
        id: "ordinary".into(),
        title: "Unrelated ordinary bug".into(),
        body: "Not a documentation claim".into(),
        ..inv.candidates[0].finding.clone()
    };
    let mut live = FakeRunner::new([FakeRunner::text(
        json!([verdict("ordinary", "real", 1)]).to_string(),
    )]);
    let ordinary_result = run_verify_stage(
        &input,
        &[ordinary],
        &mut [&mut live],
        &VerifyOptions {
            documentation: None,
            ..options(&inv)
        },
    )
    .await
    .unwrap();
    assert_eq!(live.calls.len(), 1);
    assert_eq!(ordinary_result.reused, 0);
    assert_eq!(ordinary_result.findings[0].id, "ordinary");
}

fn finding(id: &str, path: &str, line: u64) -> Finding {
    serde_json::from_value(json!({"id":id,"source":"correctness","kind":"bug","severity":"medium","file":path,"line":line,"title":"Issue","body":"Evidence","confidence":0.9,"verdict":"n/a"})).unwrap()
}

fn review_input(root: &Path) -> ReviewInput {
    let mut input: ReviewInput =
        serde_json::from_value(foundation_fixture()["pack"]["input"].clone()).unwrap();
    input.cwd = root.to_str().unwrap().into();
    input
}

fn opts(cancel: &CancellationToken) -> VerifyOptions<'_> {
    VerifyOptions {
        model: "fixture/model",
        enabled: true,
        timeout: Duration::from_secs(2),
        max_parallel: None,
        cancel,
        learnings: &[],
        tool_hints: None,
        documentation: None,
        memo: None,
        decision: None,
        open_posted_fingerprints: None,
    }
}

fn verdict(id: &str, verdict: &str, line: u64) -> serde_json::Value {
    json!({"id":id,"verdict":verdict,"line":line,"reason":"fixed evidence"})
}

#[derive(Default)]
struct Memo {
    reads: Cell<usize>,
    writes: RefCell<Vec<VerdictMemoEntry>>,
}
impl VerifyMemo for Memo {
    fn lookup(&self, key: &VerdictMemoKey) -> Result<Option<VerdictMemoEntry>, StageStateError> {
        self.reads.set(self.reads.get() + 1);
        Ok(self
            .writes
            .borrow()
            .iter()
            .find(|row| row.key == *key)
            .cloned())
    }
    fn store(&self, row: &VerdictMemoEntry) -> Result<(), StageStateError> {
        self.writes.borrow_mut().push(row.clone());
        Ok(())
    }
}

#[tokio::test]
async fn stages_gate_verify_hash_repair_and_exact_memo_replay() {
    let fixture = foundation_fixture();
    assert_eq!(
        verify_task_id("fixture/model", &["finding-b", "finding-a"]),
        fixture["task"]["id"].as_str().unwrap()
    );
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.rs"), "one\ntwo\nthree\n").unwrap();
    let input = review_input(root.path());
    let findings = vec![
        finding("false", "a.rs", 1),
        finding("unsure", "a.rs", 2),
        finding("changed", "a.rs", 3),
    ];
    let memo = Memo::default();
    let cancel = CancellationToken::new();
    let options = VerifyOptions {
        memo: Some(VerifyMemoContext {
            store: &memo,
            repo: &input.repo,
            model: "frozen-verifier",
        }),
        ..opts(&cancel)
    };
    let mut runner = FakeRunner::new([
        FakeRunner::text("[]"),
        FakeRunner::text(
            json!([
                verdict("false", "false", 1),
                verdict("unsure", "unsure", 2),
                verdict("changed", "real", 1)
            ])
            .to_string(),
        ),
    ]);
    let result = run_verify_stage(&input, &findings, &mut [&mut runner], &options)
        .await
        .unwrap();
    assert!(result.complete);
    assert_eq!(
        result
            .findings
            .iter()
            .map(|f| f.id.as_str())
            .collect::<Vec<_>>(),
        ["unsure", "changed"]
    );
    assert_eq!(result.findings[0].severity, Severity::Low);
    assert_eq!(result.findings[1].line, 1);
    assert_eq!(result.attempts.len(), 2);
    let hash = verify_task_id(options.model, &["false", "unsure", "changed"]);
    assert!(
        result
            .attempts
            .iter()
            .all(|attempt| attempt.task_id == hash)
    );
    assert_eq!(memo.writes.borrow().len(), 2);
    assert!(runner.calls[1].prompt.contains("missing verifier id"));
    let mut replay = FakeRunner::default();
    let result = run_verify_stage(&input, &findings[..2], &mut [&mut replay], &options)
        .await
        .unwrap();
    assert_eq!(result.reused, 2);
    assert_eq!(result.dispositions["false"].source, VerifySource::Memo);
    assert_eq!(result.dispositions["false"].kind, VerifyKind::False);
    assert_eq!(result.findings[0].verdict, Verdict::Unsure);
    assert!(replay.calls.is_empty());
    let too_long = Finding {
        end_line: Some(7),
        ..findings[1].clone()
    };
    let invalid = run_verify_stage(&input, &[too_long], &mut [&mut replay], &options)
        .await
        .unwrap();
    assert!(invalid.findings.is_empty());
    assert_eq!(invalid.dispositions["unsure"].kind, VerifyKind::Invalid);
    assert_eq!(invalid.dispositions["unsure"].source, VerifySource::Memo);
    assert!(replay.calls.is_empty());
}

#[tokio::test]
async fn stages_gate_verify_invalid_paths_never_lookup_and_disabled_never_runs() {
    let root = tempfile::tempdir().unwrap();
    let input = review_input(root.path());
    let findings = [
        "../outside",
        "..\\outside",
        "/tmp/file",
        "C:relative",
        "C:/absolute",
        "\\\\server\\share",
        "~/outside",
    ]
    .iter()
    .enumerate()
    .map(|(n, path)| finding(&n.to_string(), path, 1))
    .collect::<Vec<_>>();
    let memo = Memo::default();
    let cancel = CancellationToken::new();
    let options = VerifyOptions {
        memo: Some(VerifyMemoContext {
            store: &memo,
            repo: &input.repo,
            model: "frozen",
        }),
        ..opts(&cancel)
    };
    let mut runner = FakeRunner::default();
    let result = run_verify_stage(&input, &findings, &mut [&mut runner], &options)
        .await
        .unwrap();
    assert_eq!(result.dispositions.len(), findings.len());
    assert!(
        result
            .dispositions
            .values()
            .all(|v| v.kind == VerifyKind::Invalid)
    );
    assert_eq!(memo.reads.get(), 0);
    assert!(memo.writes.borrow().is_empty());
    assert!(runner.calls.is_empty());
    let disabled = VerifyOptions {
        enabled: false,
        ..options
    };
    let result = run_verify_stage(&input, &findings, &mut [&mut runner], &disabled)
        .await
        .unwrap();
    assert!(result.complete);
    assert_eq!(result.task_counts.planned, 0);
    assert!(result.findings.iter().all(|f| f.verdict == Verdict::NA));
    assert!(runner.calls.is_empty());
}

#[tokio::test]
async fn stages_gate_verify_invalid_batch_does_not_discard_valid_sibling() {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("a.rs"),
        "one\ntwo\nthree\nfour\nfive\nsix\n",
    )
    .unwrap();
    let input = review_input(root.path());
    let findings = (1..=6)
        .map(|line| finding(&line.to_string(), "a.rs", line))
        .collect::<Vec<_>>();
    let mut a = FakeRunner::new([FakeRunner::text("[]"), FakeRunner::text("[]")]);
    let mut b = FakeRunner::new([FakeRunner::text(
        json!([verdict("6", "real", 6)]).to_string(),
    )]);
    let cancel = CancellationToken::new();
    let mut runners: [&mut dyn Runner; 2] = [&mut a, &mut b];
    let result = run_verify_stage(&input, &findings, &mut runners, &opts(&cancel))
        .await
        .unwrap();
    assert!(!result.complete);
    assert_eq!(
        (
            result.task_counts.planned,
            result.task_counts.completed,
            result.task_counts.successful,
            result.task_counts.failed
        ),
        (2, 2, 1, 1)
    );
    assert_eq!(result.findings.len(), 6);
    assert_eq!(result.findings[5].verdict, Verdict::Real);
    assert_eq!(result.dispositions["1"].kind, VerifyKind::Missing);
    assert_eq!(a.calls.len(), 2);
    assert_eq!(b.calls.len(), 1);
}

#[tokio::test]
async fn stages_gate_verify_salvages_only_unique_valid_objects_from_final_response() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.rs"), "one\ntwo\nthree\nfour\nfive\n").unwrap();
    let input = review_input(root.path());
    let findings: Vec<_> = (1..=5)
        .map(|line| finding(&line.to_string(), "a.rs", line))
        .collect();
    let cancel = CancellationToken::new();
    let mut invalid = verdict("5", "real", 5);
    invalid["reason"] = json!("");
    let objects = json!([
        verdict("1", "real", 1),
        verdict("2", "real", 99),
        verdict("4", "real", 4),
        verdict("4", "false", 4),
        invalid
    ]);
    let mut mixed = objects.clone();
    mixed.as_array_mut().unwrap().push(json!(7));
    for (repair, resolved, unresolved_ids) in [
        (
            FakeRunner::text(objects.to_string()),
            Some("1"),
            &["2", "3", "4", "5"][..],
        ),
        (
            FakeRunner::text(mixed.to_string()),
            Some("1"),
            &["2", "3", "4", "5"][..],
        ),
        (
            Err(RunFailure {
                kind: TransportError::Network.into(),
                meta: Default::default(),
            }),
            None,
            &["1", "2", "3", "4", "5"][..],
        ),
    ] {
        let repair_failed = repair.is_err();
        let memo = Memo::default();
        let mut runner = FakeRunner::new([
            FakeRunner::text(json!([verdict("3", "real", 3)]).to_string()),
            repair,
        ]);
        let result = run_verify_stage(
            &input,
            &findings,
            &mut [&mut runner],
            &VerifyOptions {
                memo: Some(VerifyMemoContext {
                    store: &memo,
                    repo: &input.repo,
                    model: "frozen-verifier",
                }),
                ..opts(&cancel)
            },
        )
        .await
        .unwrap();
        let unresolved: Vec<_> = result
            .failures
            .iter()
            .flat_map(|f| f.ids.iter().map(String::as_str))
            .collect();
        assert_eq!(unresolved, unresolved_ids);
        assert!(!result.complete);
        assert_eq!(result.task_counts.failed, 1);
        if let Some(id) = resolved {
            assert_eq!(result.dispositions[id].kind, VerifyKind::Real);
        }
        if resolved == Some("1") {
            assert_eq!(
                result.failures[0].message,
                "invalid verifier location: line beyond EOF"
            );
        }
        if repair_failed {
            assert_eq!(result.failures[0].message, "network request failed");
            assert!(!result.usage_complete);
        }
        for id in unresolved {
            let disposition = &result.dispositions[id];
            assert_eq!(disposition.source, VerifySource::FailOpen);
            assert!(disposition.verdict.is_none() && !disposition.cache_eligible);
        }
        assert!(memo.writes.borrow().is_empty());
    }
}

#[tokio::test]
async fn stages_gate_verify_rejected_repair_is_partial_even_when_all_findings_resolve() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.rs"), "one\n").unwrap();
    let findings = [finding("1", "a.rs", 1)];
    let mut runner = FakeRunner::new([
        FakeRunner::text("[]"),
        FakeRunner::text(
            json!([verdict("1", "real", 1), verdict("foreign", "real", 1)]).to_string(),
        ),
    ]);
    let cancel = CancellationToken::new();
    let result = run_verify_stage(
        &review_input(root.path()),
        &findings,
        &mut [&mut runner],
        &opts(&cancel),
    )
    .await
    .unwrap();
    assert_eq!(result.dispositions["1"].kind, VerifyKind::Real);
    assert!(!result.complete);
    assert_eq!(result.task_counts.failed, 1);
    assert_eq!(result.failures.len(), 1);
    assert!(result.failures[0].ids.is_empty());
}

#[tokio::test]
async fn stages_gate_verify_keeps_original_order_and_file_specific_location_bounds() {
    let root = tempfile::tempdir().unwrap();
    // Mixed terminators, a long first line, and no trailing empty line.
    fs::write(
        root.path().join("large.rs"),
        format!("{}\r\ntwo\rthree\n", "x".repeat(1_500_000)),
    )
    .unwrap();
    fs::write(root.path().join("short.rs"), "one\n").unwrap();
    let input = review_input(root.path());
    let findings = [
        finding("move", "large.rs", 2),
        finding("short", "short.rs", 1),
        finding("eof", "large.rs", 3),
    ];
    let mut runner = FakeRunner::new([FakeRunner::text(
        json!([
            verdict("move", "real", 3),
            verdict("short", "real", 2),
            verdict("eof", "real", 4),
        ])
        .to_string(),
    )]);
    let cancel = CancellationToken::new();
    let result = run_verify_stage(&input, &findings, &mut [&mut runner], &opts(&cancel))
        .await
        .unwrap();
    assert_eq!(result.findings.len(), 1);
    assert_eq!(
        (result.findings[0].id.as_str(), result.findings[0].line),
        ("move", 3)
    );
    assert_eq!(result.dispositions["short"].kind, VerifyKind::Invalid);
    assert_eq!(result.dispositions["eof"].kind, VerifyKind::Invalid);
    let prompt = &runner.calls[0].prompt;
    let list = prompt
        .split_once("## Candidates\n")
        .unwrap()
        .1
        .split_once("\n\n## Untrusted documentation evidence")
        .unwrap()
        .0;
    let rows: Vec<serde_json::Value> = serde_json::from_str(list).unwrap();
    assert_eq!(
        rows.iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["move", "short", "eof"]
    );
}

#[test]
fn stages_gate_verify_filter_reuses_requested_lines_without_changing_deduplication() {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("large.rs"),
        format!("{}\nnear end\r\nlast line\n", "x".repeat(900_000)),
    )
    .unwrap();
    let findings: Vec<_> = (0..1000)
        .map(|i| finding(&i.to_string(), "large.rs", 2 + (i % 2)))
        .collect();
    let output = filter_findings(FilterInput {
        repo_key: "fixture/revu",
        cwd: root.path(),
        findings: &findings,
        posted: &BTreeSet::new(),
        open_by_location: None,
        rejected: None,
        max_inline: None,
        inline_min_severity: None,
        nitpicks: None,
        risk: None,
        learnings: &[],
        in_diff: None,
    })
    .unwrap();
    assert_eq!(output.findings.len(), 2);
    for (line, line_text) in [(2, "near end"), (3, "last line")] {
        let actual = output.findings.iter().find(|f| f.line == line).unwrap();
        assert_eq!(
            actual.fingerprint.as_deref(),
            Some(
                revu_core::state::finding_fingerprint(revu_core::state::FingerprintInput {
                    repo: "fixture/revu",
                    file: "large.rs",
                    rule_id: None,
                    kind: "bug",
                    line_text
                })
                .unwrap()
                .as_str()
            )
        );
    }
}

#[test]
fn stages_gate_verify_filter_preserves_outside_routes_and_known_identities() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.rs"), "one\ntwo\nthree\n").unwrap();
    fs::create_dir(root.path().join("directory")).unwrap();
    fs::write(root.path().join("large.rs"), vec![b'x'; 1024 * 1024 + 1]).unwrap();
    std::os::unix::fs::symlink(root.path().join("a.rs"), root.path().join("internal")).unwrap();
    std::os::unix::fs::symlink("/outside/unreadable", root.path().join("external")).unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("real.rs"), "outside contents\n").unwrap();
    std::os::unix::fs::symlink(outside.path(), root.path().join("linked-parent")).unwrap();
    let issues = vec![
        Finding {
            severity: Severity::Low,
            verdict: Verdict::Unsure,
            ..finding("outside", "a.rs", 1)
        },
        Finding {
            severity: Severity::Low,
            verdict: Verdict::Unsure,
            ..finding("inside-low", "a.rs", 2)
        },
        finding("inline", "a.rs", 3),
        finding("directory", "directory", 1),
        finding("large", "large.rs", 1),
        finding("external", "external", 1),
        finding("parent-link", "linked-parent/real.rs", 1),
        Finding {
            fingerprint: Some("already-posted".into()),
            ..finding("internal", "internal", 1)
        },
        finding("open", "missing.rs", 1),
    ];
    let posted = BTreeSet::from(["already-posted".to_owned()]);
    let open = BTreeMap::from([(location_key("missing.rs", 1, None), "open-fp".to_owned())]);
    let config = |findings| FilterInput {
        repo_key: "fixture/revu",
        cwd: root.path(),
        findings,
        posted: &posted,
        open_by_location: Some(&open),
        rejected: None,
        max_inline: Some(0),
        inline_min_severity: None,
        nitpicks: Some(false),
        risk: None,
        learnings: &[],
        in_diff: Some(&|f| f.id != "outside"),
    };
    let output = filter_findings(config(&issues)).unwrap();
    assert_eq!(output.inline_overflow[0].id, "inline");
    assert!(output.inline_overflow[0].fingerprint.is_some());
    assert_eq!(output.dropped_low, 1);
    assert_eq!(output.outside_diff.len(), 5);
    assert!(
        output
            .outside_diff
            .iter()
            .any(|f| f.id == "parent-link" && f.fingerprint.is_none())
    );
    assert!(
        output
            .outside_diff
            .iter()
            .filter(|f| f.id != "outside")
            .all(|f| f.fingerprint.is_none())
    );
    assert_eq!(
        output
            .suppressed_by_outcome
            .iter()
            .map(|issue| issue.fingerprint.as_str())
            .collect::<Vec<_>>(),
        ["already-posted", "open-fp"]
    );
    let unsafe_path = [finding("unsafe", "C:relative", 1)];
    assert!(matches!(
        filter_findings(config(&unsafe_path)),
        Err(FilterError::InvalidPath)
    ));
}
