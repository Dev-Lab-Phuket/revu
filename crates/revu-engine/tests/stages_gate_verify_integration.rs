mod support {
    pub mod stages;
}

use std::{
    cell::RefCell,
    collections::BTreeSet,
    fs,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use revu_core::types::{DiffHunk, Finding, ReviewInput, ReviewMode, Verdict};
use revu_engine::{
    runner::{
        contracts::Runner,
        decision::{
            DecisionCancellation, DecisionClient, DecisionFuture, DecisionQuestions,
            DecisionResult, DecisionWarning,
        },
    },
    stages::{
        decision_coordinator::{DecisionCoordinator, DecisionRecorder, INSTRUCTIONS_VERSION},
        decision_state::DecisionCalibration,
        filter::{FilterInput, filter_findings},
        verify::*,
    },
    state::db::{
        StateDb,
        decisions::{DecisionError, DecisionInput},
        stages::{StageStateError, VerdictMemoEntry, VerdictMemoKey},
    },
};
use serde_json::{Map, Value, json};
use support::stages::FakeRunner;
use tokio_util::sync::CancellationToken;

fn input(root: &Path, text: &str) -> ReviewInput {
    fs::write(root.join("example.ts"), text).unwrap();
    let lines = text.lines().count() as u64;
    ReviewInput {
        repo: "fixture/revu".into(),
        cwd: root.to_str().unwrap().into(),
        mode: ReviewMode::Branch,
        pr: None,
        base_sha: "a".repeat(40),
        head_sha: "b".repeat(40),
        changed_files: vec!["example.ts".into()],
        hunks: vec![DiffHunk {
            file: "example.ts".into(),
            text: format!(
                "@@ -0,0 +1,{lines} @@\n{}",
                text.lines()
                    .map(|line| format!("+{line}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
            new_start: 1,
            new_lines: lines,
            added_lines: (1..=lines).collect(),
        }],
        author_instructions: None,
        source_snapshot: None,
    }
}
fn finding(id: &str, line: u64) -> Finding {
    serde_json::from_value(json!({"id":id,"source":"correctness","kind":"bug","severity":"medium","file":"example.ts","line":line,"title":id,"body":id,"confidence":0.8,"verdict":"n/a"})).unwrap()
}
fn verify_opts(cancel: &CancellationToken) -> VerifyOptions<'_> {
    VerifyOptions {
        model: "fixture/model",
        enabled: true,
        timeout: Duration::from_secs(1),
        max_parallel: Some(1),
        cancel,
        learnings: &[],
        tool_hints: None,
        documentation: None,
        memo: None,
        decision: None,
        open_posted_fingerprints: None,
    }
}
fn reply(rows: &[(&str, &str, u64)]) -> String {
    Value::Array(rows.iter().map(|(id,verdict,line)|json!({"id":id,"verdict":verdict,"line":line,"reason":"fixture verdict"})).collect()).to_string()
}
fn projected(rows: &[Finding]) -> Value {
    Value::Array(
        rows.iter()
            .map(|f| json!({"id":f.id,"fingerprint":f.fingerprint,"verdict":f.verdict}))
            .collect(),
    )
}

#[tokio::test]
async fn stages_gate_verify_reference_verifier_task_hashes_and_public_filter_placement() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../parity/stages/gate_verify/placement.json"
    ))
    .unwrap();
    for batch in fixture["batches"].as_array().unwrap() {
        let ids: Vec<_> = batch["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| id.as_str().unwrap())
            .collect();
        assert_eq!(verify_task_id("fixture/model", &ids), batch["taskId"]);
    }
    let temp = tempfile::tempdir().unwrap();
    let review = input(
        temp.path(),
        "export const unsure = 1;\nexport const outside = 2;\n",
    );
    let findings = [finding("unsure", 1), finding("outside", 2)];
    let mut runner = FakeRunner::new([FakeRunner::text(reply(&[
        ("unsure", "unsure", 1),
        ("outside", "real", 2),
    ]))]);
    let cancel = CancellationToken::new();
    let verified = run_verify_stage(
        &review,
        &findings,
        &mut [&mut runner],
        &verify_opts(&cancel),
    )
    .await
    .unwrap();
    assert_eq!(verified.dispositions["unsure"].kind, VerifyKind::Unsure);
    assert_eq!(verified.dispositions["outside"].kind, VerifyKind::Real);
    let filtered = filter_findings(FilterInput {
        repo_key: &review.repo,
        cwd: temp.path(),
        findings: &verified.findings,
        posted: &BTreeSet::new(),
        open_by_location: None,
        rejected: None,
        max_inline: None,
        inline_min_severity: None,
        nitpicks: Some(true),
        risk: None,
        learnings: &[],
        in_diff: Some(&|f| f.line == 1),
    })
    .unwrap();
    assert_eq!(projected(&filtered.nitpicks), fixture["nitpicks"]);
    assert_eq!(projected(&filtered.outside_diff), fixture["outside"]);
    assert!(filtered.inline.is_empty());

    let review = input(temp.path(), "a\nb\nc\nd\ne\nf\n");
    let findings: Vec<_> = ["a", "b", "c", "d", "e", "f"]
        .iter()
        .enumerate()
        .map(|(i, id)| finding(id, i as u64 + 1))
        .collect();
    let mut runner = FakeRunner::new([
        FakeRunner::text(reply(&[
            ("a", "real", 1),
            ("b", "real", 2),
            ("c", "real", 3),
            ("d", "real", 4),
            ("e", "real", 5),
        ])),
        FakeRunner::text(reply(&[("f", "real", 6)])),
    ]);
    let verified = run_verify_stage(
        &review,
        &findings,
        &mut [&mut runner],
        &verify_opts(&cancel),
    )
    .await
    .unwrap();
    assert_eq!(verified.task_counts.completed, 2);
    assert_eq!(
        verified.attempts[0].task_id,
        fixture["batches"][1]["taskId"]
    );
    assert_eq!(
        verified.attempts[1].task_id,
        fixture["batches"][2]["taskId"]
    );
    assert_eq!(runner.calls.len(), 2);
    assert_eq!(verified.findings.len(), 6);
    assert!(
        runner.calls[0].prompt.contains("\"id\":\"e\"")
            || runner.calls[0].prompt.contains("\"id\": \"e\"")
    );
    assert!(
        !runner.calls[1].prompt.contains("\"id\":\"e\"")
            && !runner.calls[1].prompt.contains("\"id\": \"e\"")
    );
}

#[derive(Default)]
struct DecisionProbe(Mutex<Vec<String>>);
impl DecisionClient for DecisionProbe {
    fn model(&self) -> &str {
        "fixture/decision"
    }
    fn decide<'a>(
        &'a self,
        state: &'a Map<String, Value>,
        _: &'a DecisionQuestions,
        _: &'a DecisionCancellation,
    ) -> DecisionFuture<'a> {
        Box::pin(async move {
            let title = state
                .get("title")
                .and_then(Value::as_str)
                .expect("prefilter title");
            self.0.lock().unwrap().push(title.into());
            let p = if title == "drop" { 0.001 } else { 0.9 };
            Some(DecisionResult {
                answers: serde_json::from_value(json!({"verify_prefilter":{"p_true":p}})).unwrap(),
                latency_ms: 1.0,
                model: None,
                input_tokens: None,
                truncated: None,
            })
        })
    }
}

#[derive(Default)]
struct Recorder {
    subjects: RefCell<Vec<String>>,
    used: RefCell<Vec<String>>,
    labels: RefCell<Vec<(String, String, String)>>,
}
impl DecisionRecorder for Recorder {
    fn insert_decision(&self, input: &DecisionInput) -> Result<String, DecisionError> {
        let value: Value = serde_json::from_str(&input.state_json).unwrap();
        let subject = value["title"].as_str().unwrap().to_owned();
        self.subjects.borrow_mut().push(subject.clone());
        Ok(subject)
    }
    fn mark_decision_used(&self, id: &str) -> Result<bool, DecisionError> {
        self.used.borrow_mut().push(id.into());
        Ok(true)
    }
    fn label_decision(&self, id: &str, label: &str, source: &str) -> Result<bool, DecisionError> {
        self.labels
            .borrow_mut()
            .push((id.into(), label.into(), source.into()));
        Ok(true)
    }
}

#[tokio::test]
async fn stages_gate_verify_prefilter_after_memo_misses_docs_bypass_and_live_teachers_only() {
    let temp = tempfile::tempdir().unwrap();
    let review = input(
        temp.path(),
        "const memo = true;\nconst drop = true;\nconst docs = true;\nconst live = true;\n",
    );
    let mut findings = [
        finding("memo", 1),
        finding("drop", 2),
        finding("docs", 3),
        finding("live", 4),
    ];
    findings[2].rule_id = Some("docs:fixture".into());
    let db = StateDb::open(temp.path().join("state.sqlite")).unwrap();
    let cancel = CancellationToken::new();
    let mut opts = verify_opts(&cancel);
    opts.memo = Some(VerifyMemoContext {
        store: &db,
        repo: &review.repo,
        model: "fixture/verify-signature",
    });
    let mut seed = FakeRunner::new([FakeRunner::text(reply(&[("memo", "real", 1)]))]);
    let initial = run_verify_stage(&review, &findings[..1], &mut [&mut seed], &opts)
        .await
        .unwrap();
    assert!(initial.dispositions["memo"].cache_eligible);

    let config =
        json!({"backend":"laya-http","verify_prefilter":{"mode":"active","drop_below":0.03}});
    let calibration = [DecisionCalibration {
        model: "fixture/decision".into(),
        question: "verify_prefilter".into(),
        options: vec![],
        instructions_version: INSTRUCTIONS_VERSION.into(),
        temperature: 1.0,
    }];
    let probe = DecisionProbe::default();
    let recorder = Recorder::default();
    let warn: DecisionWarning = Arc::new(|note| panic!("{note}"));
    let coordinator = DecisionCoordinator {
        config: &config,
        client: Some(&probe),
        calibration: &calibration,
        recorder: Some(&recorder),
        repo: &review.repo,
        run_id: None,
        warn: &warn,
    };
    opts.decision = Some(&coordinator);
    let mut runner = FakeRunner::new([FakeRunner::text(reply(&[
        ("docs", "real", 3),
        ("live", "real", 4),
    ]))]);
    let result = run_verify_stage(&review, &findings, &mut [&mut runner], &opts)
        .await
        .unwrap();
    assert_eq!(*probe.0.lock().unwrap(), ["drop", "live"]);
    assert_eq!(*recorder.subjects.borrow(), ["drop", "live"]);
    assert_eq!(*recorder.used.borrow(), ["drop"]);
    assert_eq!(
        *recorder.labels.borrow(),
        [("live".into(), "real".into(), "verifier".into())]
    );
    assert_eq!(result.reused, 1);
    assert_eq!(result.dispositions["memo"].source, VerifySource::Memo);
    assert_eq!(result.dispositions["drop"].source, VerifySource::Decision);
    assert_eq!(result.dispositions["docs"].source, VerifySource::Runner);
    assert_eq!(result.dispositions["live"].source, VerifySource::Runner);
    assert_eq!(
        result.attempts[0].task_id,
        verify_task_id("fixture/model", &["docs", "live"])
    );
    assert_eq!(
        result
            .findings
            .iter()
            .filter(|f| f.verdict == Verdict::Real)
            .count(),
        3
    );
    runner.assert_consumed();
}

struct BrokenMemo;
impl VerifyMemo for BrokenMemo {
    fn lookup(&self, _: &VerdictMemoKey) -> Result<Option<VerdictMemoEntry>, StageStateError> {
        Err(rusqlite::Error::InvalidQuery.into())
    }
    fn store(&self, _: &VerdictMemoEntry) -> Result<(), StageStateError> {
        Err(rusqlite::Error::InvalidQuery.into())
    }
}

#[tokio::test]
async fn stages_gate_verify_verifier_memo_io_errors_keep_accepted_live_result() {
    let temp = tempfile::tempdir().unwrap();
    let review = input(temp.path(), "export const fixture = 1;\n");
    let cancel = CancellationToken::new();
    let mut opts = verify_opts(&cancel);
    opts.memo = Some(VerifyMemoContext {
        store: &BrokenMemo,
        repo: &review.repo,
        model: "fixture/signature",
    });
    let mut runner = FakeRunner::new([FakeRunner::text(reply(&[("finding", "real", 1)]))]);
    let result = run_verify_stage(
        &review,
        &[finding("finding", 1)],
        &mut [&mut runner as &mut dyn Runner],
        &opts,
    )
    .await
    .unwrap();
    assert_eq!(result.findings[0].verdict, Verdict::Real);
    assert_eq!(result.dispositions["finding"].source, VerifySource::Runner);
    assert_eq!(result.warnings.len(), 1);
    assert_eq!(result.attempts.len(), 1);
}
