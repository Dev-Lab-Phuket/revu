mod support {
    pub mod stages;
}

use revu_core::types::DiffHunk;
use revu_engine::{
    runner::{
        contracts::{
            BoxFuture, RunError, RunFailure, RunLimit, RunMeta, RunOptions, RunResult, RunUsage,
            Runner,
        },
        decision::DecisionCancellation,
    },
    stages::{
        delta::{DeltaClass, DeltaClassification},
        gate::*,
    },
    state::db::{
        StateDb,
        stages::{GateVerdictMemoEntry, GateVerdictMemoKey, StageStateError},
    },
};
use serde_json::{Value, json};
use std::{cell::Cell, time::Duration};
use support::stages::FakeRunner;

const TIMEOUT: Duration = Duration::from_secs(1);

use revu_engine::{
    runner::decision::{
        DecisionClient, DecisionFuture, DecisionQuestions, DecisionResult, DecisionWarning,
    },
    stages::{
        decision_coordinator::{DecisionCoordinator, INSTRUCTIONS_VERSION},
        decision_state::DecisionCalibration,
    },
};
use serde_json::Map;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

struct FakeDecision {
    calls: AtomicUsize,
    late: bool,
}
impl DecisionClient for FakeDecision {
    fn model(&self) -> &str {
        "fixture/decision"
    }
    fn decide<'a>(
        &'a self,
        _: &'a Map<String, Value>,
        _: &'a DecisionQuestions,
        cancellation: &'a DecisionCancellation,
    ) -> DecisionFuture<'a> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::Relaxed);
            if self.late {
                cancellation.cancel();
            }
            Some(DecisionResult {
                answers: serde_json::from_value(
                    json!({"gate":{"probs":{"skip":0.98,"full":0.01,"light":0.01}}}),
                )
                .unwrap(),
                latency_ms: 1.0,
                model: None,
                input_tokens: None,
                truncated: None,
            })
        })
    }
}

#[tokio::test]
async fn stages_gate_verify_decision_modes_and_memo_conflict() {
    let cancel = DecisionCancellation::default();
    let warn: DecisionWarning = Arc::new(|_| {});
    let calibration = [DecisionCalibration {
        model: "fixture/decision".into(),
        question: "gate".into(),
        options: ["full", "light", "skip"].map(str::to_owned).to_vec(),
        instructions_version: INSTRUCTIONS_VERSION.into(),
        temperature: 1.0,
    }];
    let client = FakeDecision {
        calls: AtomicUsize::new(0),
        late: false,
    };
    let temp = tempfile::tempdir().unwrap();
    let state = StateDb::open(temp.path().join("state.sqlite")).unwrap();
    for (mode, calls, source) in [
        ("off", 0, GateSource::Model),
        ("shadow", 1, GateSource::Model),
        ("active", 2, GateSource::Decision),
    ] {
        let config = json!({"backend":"laya-http","gate":{"mode":mode,"min_confidence":0.9}});
        let decision = DecisionCoordinator {
            config: &config,
            client: Some(&client),
            calibration: &calibration,
            recorder: None,
            repo: "fixture/revu",
            run_id: None,
            warn: &warn,
        };
        let opts = GateOptions {
            decision: Some(&decision),
            ..options(&cancel)
        };
        let mut runner = if mode == "active" {
            FakeRunner::default()
        } else {
            FakeRunner::new([FakeRunner::text(accepted("a", "light"))])
        };
        let plan = plan_gate(&[candidate("a")], &opts).await;
        let result = execute_gate(plan, &opts, &mut runner, TIMEOUT)
            .await
            .unwrap();
        assert_eq!(result.verdicts[0].source, source, "{mode}");
        assert_eq!(client.calls.load(Ordering::Relaxed), calls, "{mode}");
        assert_eq!(
            gate_treatments(&result.verdicts, false).contains_key("a"),
            mode == "active"
        );
        assert_eq!(gate_treatments(&result.verdicts, true).len(), 1);
        if mode == "active" {
            let result = &result.verdicts[0].entry;
            state
                .upsert_gate_verdict(&GateVerdictMemoEntry {
                    treatment: GateTreatment::Light,
                    reason: "memo light".into(),
                    ..result.clone()
                })
                .unwrap();
            let with_store = GateOptions {
                store: Some(&state),
                ..opts
            };
            let plan = plan_gate(&[candidate("a")], &with_store).await;
            assert_eq!(plan.result.verdicts[0].source, GateSource::Memo);
            assert_eq!(
                plan.result.verdicts[0].entry.treatment,
                GateTreatment::Light
            );
            assert_eq!(client.calls.load(Ordering::Relaxed), calls);
            let mut trunc = candidate("b");
            trunc.file.truncated = true;
            let plan = plan_gate(&[trunc], &with_store).await;
            assert_eq!(plan.batches().len(), 1);
            assert!(plan.result.verdicts.is_empty());
        }
    }
    let client = FakeDecision {
        calls: AtomicUsize::new(0),
        late: true,
    };
    let config = json!({"backend":"laya-http","gate":{"mode":"active"}});
    let decision = DecisionCoordinator {
        config: &config,
        client: Some(&client),
        calibration: &calibration,
        recorder: None,
        repo: "fixture/revu",
        run_id: None,
        warn: &warn,
    };
    let opts = GateOptions {
        decision: Some(&decision),
        ..options(&cancel)
    };
    let plan = plan_gate(&[candidate("a"), candidate("b")], &opts).await;
    assert_eq!(client.calls.load(Ordering::Relaxed), 1);
    assert!(plan.batches().is_empty());
    assert!(!plan.result.usage_complete);
    assert_eq!(
        plan.result
            .verdicts
            .iter()
            .map(|v| v.source)
            .collect::<Vec<_>>(),
        [GateSource::Unavailable, GateSource::Unavailable]
    );
}

fn options(cancel: &DecisionCancellation) -> GateOptions<'_> {
    GateOptions {
        mode: GateMode::On,
        profile: "standard",
        force: false,
        repo: "fixture/revu",
        model: "fixture/model",
        signature: Some("gate-fixture-v1"),
        available: true,
        decision: None,
        store: None,
        cancellation: cancel,
    }
}
fn candidate(path: &str) -> GateCandidate<'_> {
    GateCandidate {
        file: GateFile {
            path,
            classification: "source",
            added: 1,
            ..GateFile::default()
        },
        blob_id: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    }
}
fn accepted(path: &str, treatment: &str) -> String {
    json!([{ "path": path, "treatment": treatment, "reason": "local change" }]).to_string()
}
#[tokio::test]
async fn stages_gate_verify_rejects_execution_identity_mismatch_before_dispatch() {
    let cancel = DecisionCancellation::default();
    let temp = tempfile::tempdir().unwrap();
    let state = StateDb::open(temp.path().join("state.sqlite")).unwrap();
    let opts = GateOptions {
        store: Some(&state),
        ..options(&cancel)
    };
    for mismatched in [
        GateOptions {
            model: "fixture/other",
            ..opts
        },
        GateOptions {
            repo: "fixture/other",
            ..opts
        },
        GateOptions {
            signature: Some("other-route"),
            ..opts
        },
    ] {
        let plan = plan_gate(&[candidate("a")], &opts).await;
        assert_eq!(plan.batches().len(), 1);
        let mut runner = FakeRunner::new([FakeRunner::text(accepted("a", "skip"))]);
        let stopped = execute_gate(plan, &mismatched, &mut runner, TIMEOUT)
            .await
            .unwrap_err();
        assert!(matches!(stopped.cause, GateStopCause::PlanMismatch));
        assert!(stopped.result.verdicts.is_empty());
        assert!(runner.calls.is_empty());
    }
    let plan = plan_gate(&[candidate("a")], &opts).await;
    assert_eq!(plan.result.memo_hits, 0);
    assert_eq!(plan.batches().len(), 1);
    let mut runner = FakeRunner::new([FakeRunner::text(accepted("a", "light"))]);
    let result = execute_gate(plan, &opts, &mut runner, TIMEOUT)
        .await
        .unwrap();
    assert_eq!(runner.calls.len(), 1);
    assert_eq!(result.verdicts[0].entry.treatment, GateTreatment::Light);
    let replay = plan_gate(&[candidate("a")], &opts).await;
    assert_eq!(replay.result.verdicts[0].source, GateSource::Memo);
}

fn measured(text: String, complete: bool) -> Result<RunResult, RunFailure> {
    Ok(RunResult {
        text,
        meta: RunMeta {
            usage: RunUsage {
                input: 2,
                output: 3,
                turns: 1,
                ..RunUsage::default()
            },
            usage_complete: complete,
            ..RunMeta::default()
        },
    })
}
fn failed(kind: RunError) -> Result<RunResult, RunFailure> {
    Err(RunFailure {
        kind,
        meta: Box::new(RunMeta {
            usage: RunUsage {
                input: 7,
                turns: 1,
                ..RunUsage::default()
            },
            usage_complete: false,
            ..RunMeta::default()
        }),
    })
}

#[tokio::test]
async fn stages_gate_verify_type_script_hashes_payload_and_live_result() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../parity/stages/gate_verify/gate.json")).unwrap();
    let path = fixture["verdict"]["path"].as_str().unwrap();
    let input = GateFilesInput {
        paths: &[path.into()],
        hunks: &[DiffHunk {
            file: path.into(),
            text: "@@ -1 +1 @@\n-before\n+after é".into(),
            new_start: 1,
            new_lines: 1,
            added_lines: vec![1],
        }],
        classifications: [(
            path.into(),
            revu_engine::input::selection::FileClassification::Source,
        )]
        .into(),
        blobs: [(
            path.into(),
            fixture["verdict"]["blob_id"].as_str().unwrap().into(),
        )]
        .into(),
        rules: [(path.into(), vec!["no-plain".into()])].into(),
        ..GateFilesInput::default()
    };
    let files = gate_files(&input);
    let cancel = DecisionCancellation::default();
    let options = options(&cancel);
    let plan = plan_gate(&[files[0].candidate()], &options).await;
    assert_eq!(
        plan.prompt_hash.as_deref(),
        fixture["verdict"]["prompt_hash"].as_str()
    );
    assert_eq!(plan.batches()[0].task_id, fixture["taskId"]);
    let rendered = plan.batches()[0].prompt.clone();
    let mut runner = FakeRunner::new([measured(accepted(path, "light"), true)]);
    let result = execute_gate(plan, &options, &mut runner, TIMEOUT)
        .await
        .unwrap();
    assert_eq!(runner.calls[0].agent, "gate");
    assert_eq!(runner.calls[0].prompt, rendered);
    let payload: Value = serde_json::from_str(rendered.rsplit_once("\n\n").unwrap().1).unwrap();
    assert_eq!(payload, fixture["payload"]);
    let row = &result.verdicts[0];
    assert_eq!(row.source, GateSource::Model);
    assert_eq!(row.entry.key.diff_hash, fixture["verdict"]["diff_hash"]);
    assert_eq!(row.entry.treatment, GateTreatment::Light);
    assert_eq!(row.entry.reason, fixture["verdict"]["reason"]);
    assert_eq!(
        serde_json::to_value(result.usage).unwrap(),
        fixture["usage"]
    );
    assert_eq!(result.attempts[0].task_id, fixture["taskId"]);
    runner.assert_consumed();
}

#[derive(Default)]
struct BrokenStore {
    reads: Cell<usize>,
    writes: Cell<usize>,
}
impl GateStore for BrokenStore {
    fn lookup(
        &self,
        _: &GateVerdictMemoKey,
    ) -> Result<Option<GateVerdictMemoEntry>, StageStateError> {
        self.reads.set(self.reads.get() + 1);
        Err(rusqlite::Error::InvalidQuery.into())
    }
    fn upsert(&self, _: &GateVerdictMemoEntry) -> Result<(), StageStateError> {
        self.writes.set(self.writes.get() + 1);
        Err(rusqlite::Error::InvalidQuery.into())
    }
}

#[tokio::test]
async fn stages_gate_verify_safety_floors_and_bounds() {
    let huge = ["é".repeat(31_000)];
    let high: revu_core::types::RiskEntry = serde_json::from_value(json!({"file":"risk","symbol":"f","fan_in":10,"flows":[],"has_test":"unknown","priority":"high"})).unwrap();
    let [
        mut security,
        mut risk,
        mut open,
        mut removal,
        mut new,
        mut giant,
    ] = ["security", "risk", "open", "removal", "new", "giant"].map(candidate);
    security.file.security = true;
    risk.file.risk = std::slice::from_ref(&high);
    open.file.open_finding = true;
    removal.file.added = 0;
    removal.file.removed = 1;
    new.file.added = 401;
    new.file.new_source = true;
    giant.file.changed_lines = &huge;
    let cancel = DecisionCancellation::default();
    let store = BrokenStore::default();
    let opts = GateOptions {
        store: Some(&store),
        ..options(&cancel)
    };
    let plan = plan_gate(&[security, risk, open, removal, new, giant], &opts).await;
    assert_eq!(store.reads.get(), 0);
    assert!(plan.batches().is_empty());
    assert!(
        plan.result
            .verdicts
            .iter()
            .all(|v| v.source == GateSource::Floor && v.entry.treatment == GateTreatment::Full)
    );
    assert_eq!(
        plan.result
            .verdicts
            .iter()
            .map(|v| v.entry.reason.as_str())
            .collect::<Vec<_>>(),
        [
            "security path",
            "high risk",
            "open posted finding",
            "removal-only file",
            "new source >400 added lines",
            "gate payload exceeds byte limit"
        ]
    );

    let names: Vec<_> = (0..41).map(|i| format!("src/{i}.ts")).collect();
    let mut files: Vec<_> = names.iter().map(|name| candidate(name)).collect();
    let lines: Vec<_> = (0..61).map(|i| format!("line-{i}")).collect();
    files[0].file.changed_lines = &lines;
    files[0].file.total_changed_lines = 61;
    files[0].file.truncated = true;
    let plan = plan_gate(&files, &options(&cancel)).await;
    assert_eq!(
        plan.batches()
            .iter()
            .map(|p| p.paths().count())
            .collect::<Vec<_>>(),
        [40, 1]
    );
    let payload: Value =
        serde_json::from_str(plan.batches()[0].prompt.rsplit_once("\n\n").unwrap().1).unwrap();
    assert_eq!(payload[0]["changed_lines"].as_array().unwrap().len(), 60);
    assert_eq!(payload[0]["changed_line_count"], 61);
    let small = ["é".repeat(16_000)];
    for f in &mut files[..2] {
        f.file.changed_lines = &small;
    }
    let plan = plan_gate(&files[..2], &options(&cancel)).await;
    assert_eq!(plan.batches().len(), 2);
    assert!(plan.batches().iter().all(|b| b.prompt.len() <= 60 * 1024));
    let overhead = plan_gate(&[candidate("edge")], &options(&cancel))
        .await
        .batches()[0]
        .prompt
        .len()
        + 2;
    let exact = ["x".repeat(60 * 1024 - overhead)];
    let too_long = [format!("{}x", exact[0])];
    let mut edge = candidate("edge");
    edge.file.changed_lines = &exact;
    assert_eq!(
        plan_gate(&[edge.clone()], &options(&cancel))
            .await
            .batches()[0]
            .prompt
            .len(),
        60 * 1024
    );
    edge.file.changed_lines = &too_long;
    assert!(
        plan_gate(&[edge], &options(&cancel))
            .await
            .batches()
            .is_empty()
    );

    let delta = DeltaClassification {
        classes: vec![DeltaClass::FixLocal, DeltaClass::Substantive],
    };
    assert_eq!(
        hunk_treatment(None, false, Some(&delta), 0),
        GateTreatment::Light
    );
    assert_eq!(
        hunk_treatment(None, true, Some(&delta), 0),
        GateTreatment::Full
    );
    for i in [1, 2] {
        assert_eq!(
            hunk_treatment(None, false, Some(&delta), i),
            GateTreatment::Full
        );
        assert_eq!(
            hunk_treatment(Some(GateTreatment::Light), false, Some(&delta), i),
            GateTreatment::Light
        );
    }
}

#[tokio::test]
async fn stages_gate_verify_memo_correspondence_truncation_and_errors() {
    let temp = tempfile::tempdir().unwrap();
    let db = StateDb::open(temp.path().join("state.sqlite")).unwrap();
    let cancel = DecisionCancellation::default();
    let mut file = candidate("src/memo.ts");
    file.file.truncated = true;
    let opts = GateOptions {
        store: Some(&db),
        ..options(&cancel)
    };
    let first = plan_gate(&[file.clone()], &opts).await;
    let mut runner = FakeRunner::new([FakeRunner::text(accepted(file.file.path, "light"))]);
    let live = execute_gate(first, &opts, &mut runner, TIMEOUT)
        .await
        .unwrap();
    let plan = plan_gate(&[file.clone()], &opts).await;
    assert_eq!(plan.result.memo_hits, 1);
    assert_eq!(
        plan.result.verdicts[0].entry.treatment,
        GateTreatment::Light
    );
    assert!(plan.batches().is_empty());
    let mut stale = file.clone();
    stale.blob_id = Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    assert_eq!(plan_gate(&[stale], &opts).await.batches().len(), 1);
    let mut stale = file.clone();
    stale.file.added = 2;
    assert_eq!(plan_gate(&[stale], &opts).await.batches().len(), 1);
    for variant in [
        GateOptions {
            model: "fixture/other",
            ..opts
        },
        GateOptions {
            signature: Some("other"),
            ..opts
        },
    ] {
        assert_eq!(
            plan_gate(&[file.clone()], &variant).await.batches().len(),
            1
        );
    }
    let mut entry = live.verdicts[0].entry.clone();
    entry.treatment = GateTreatment::Skip;
    db.upsert_gate_verdict(&entry).unwrap();
    let plan = plan_gate(&[file.clone()], &opts).await;
    assert_eq!(plan.result.verdicts[0].entry.treatment, GateTreatment::Full);
    assert_eq!(
        db.lookup_gate_verdict(&entry.key)
            .unwrap()
            .unwrap()
            .treatment,
        GateTreatment::Full
    );
    let broken = BrokenStore::default();
    let opts = GateOptions {
        store: Some(&broken),
        ..opts
    };
    let plan = plan_gate(&[file.clone()], &opts).await;
    let mut runner = FakeRunner::new([measured(accepted(file.file.path, "skip"), true)]);
    let result = execute_gate(plan, &opts, &mut runner, TIMEOUT)
        .await
        .unwrap();
    assert_eq!(result.verdicts[0].source, GateSource::Model);
    assert_eq!(result.verdicts[0].entry.treatment, GateTreatment::Full);
    assert_eq!(
        result.verdicts[0].entry.reason,
        "skip not allowed on truncated diff"
    );
    assert_eq!(result.usage.input, 2);
    assert_eq!((broken.reads.get(), broken.writes.get()), (1, 1));
    assert_eq!(result.diagnostics.len(), 2);
}

#[tokio::test]
async fn stages_gate_verify_nonfatal_and_terminal_attempts_retain_partial_usage() {
    let content = ["a".repeat(40_000)];
    let [mut a, mut b, mut c] = ["a", "b", "c"].map(candidate);
    for f in [&mut a, &mut b, &mut c] {
        f.file.changed_lines = &content;
    }
    let files = [a, b, c];
    let cancel = DecisionCancellation::default();
    let store = BrokenStore::default();
    let opts = GateOptions {
        store: Some(&store),
        ..options(&cancel)
    };
    let plan = plan_gate(&files, &opts).await;
    let ids: Vec<_> = plan.batches().iter().map(|b| b.task_id.clone()).collect();
    let mut runner = FakeRunner::new([
        measured(accepted("a", "skip"), true),
        failed(RunError::Limit(RunLimit::Timeout)),
        measured(accepted("c", "light"), false),
    ]);
    let result = execute_gate(plan, &opts, &mut runner, TIMEOUT)
        .await
        .unwrap();
    assert_eq!(
        result
            .attempts
            .iter()
            .map(|a| &a.task_id)
            .collect::<Vec<_>>(),
        ids.iter().collect::<Vec<_>>()
    );
    assert_eq!(
        result.attempts[1].failure.as_ref().unwrap().reason_code,
        GateFailureReason::Timeout
    );
    assert_eq!(
        result.attempts[2].failure.as_ref().unwrap().reason_code,
        GateFailureReason::IncompleteUsage
    );
    assert_eq!(
        result.verdicts.iter().map(|v| v.source).collect::<Vec<_>>(),
        [
            GateSource::Model,
            GateSource::Unavailable,
            GateSource::Unavailable
        ]
    );
    assert!(!result.usage_complete);
    assert_eq!(result.usage.input, 11);
    assert_eq!(store.writes.get(), 1);
    use revu_engine::runner::codex_admission::Classification;
    for (error, code) in [
        (RunError::Authority, "policy"),
        (RunError::CodexAuth, "auth"),
        (RunError::CodexExhausted(Classification::Known), "exhausted"),
        (
            RunError::CodexExhausted(Classification::Uncertain),
            "quota_uncertain",
        ),
    ] {
        let plan = plan_gate(&files, &opts).await;
        let mut runner = FakeRunner::new([FakeRunner::text(accepted("a", "light")), failed(error)]);
        let stop = execute_gate(plan, &opts, &mut runner, TIMEOUT)
            .await
            .unwrap_err();
        assert_eq!(runner.calls.len(), 2);
        assert_eq!(stop.result.verdicts.len(), 1);
        assert_eq!(
            stop.result.verdicts[0].entry.treatment,
            GateTreatment::Light
        );
        assert_eq!(stop.result.usage.input, 7);
        let failure = stop.result.attempts[1].failure.as_ref().unwrap();
        assert_eq!(failure.fatal_code, Some(code));
        assert_eq!(failure.transport_code, None);
    }
}

struct CancellingRunner(DecisionCancellation, usize);
impl Runner for CancellingRunner {
    fn freeze_routes(
        &mut self,
        _: &[&str],
    ) -> Result<(), revu_engine::runner::routing::RouteError> {
        Ok(())
    }
    fn signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn billing_for_model(&self, _: &str) -> Option<revu_engine::runner::contracts::Billing> {
        None
    }
    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        Box::pin(async move {
            self.1 += 1;
            self.0.cancel();
            options.cancel.cancelled().await;
            measured(accepted("a", "light"), true)
        })
    }
}

#[tokio::test]
async fn stages_gate_verify_cancellation_discards_late_result_and_skips_unstarted_batch() {
    let content = ["a".repeat(40_000)];
    let [mut a, mut b] = ["a", "b"].map(candidate);
    for f in [&mut a, &mut b] {
        f.file.changed_lines = &content;
    }
    let cancel = DecisionCancellation::default();
    let store = BrokenStore::default();
    let opts = GateOptions {
        store: Some(&store),
        ..options(&cancel)
    };
    let plan = plan_gate(&[a, b], &opts).await;
    let mut runner = CancellingRunner(cancel.clone(), 0);
    let result = execute_gate(plan, &opts, &mut runner, TIMEOUT)
        .await
        .unwrap();
    assert_eq!(runner.1, 1);
    assert_eq!(result.attempts.len(), 1);
    assert_eq!(
        result.attempts[0].failure.as_ref().unwrap().reason_code,
        GateFailureReason::Aborted
    );
    assert_eq!(result.usage.input, 2);
    assert!(
        result.verdicts.iter().all(
            |v| v.source == GateSource::Unavailable && v.entry.treatment == GateTreatment::Full
        )
    );
    assert_eq!(result.verdicts.len(), 2);
    assert_eq!(store.writes.get(), 0);
}

#[tokio::test]
async fn stages_gate_verify_invalid_rows_reject_the_entire_batch() {
    let cancel = DecisionCancellation::default();
    let store = BrokenStore::default();
    let opts = GateOptions {
        store: Some(&store),
        ..options(&cancel)
    };
    let valid = json!({"path":"a","treatment":"light","reason":"valid"});
    for invalid in [
        json!({"path":"b","treatment":"light","reason":"bad\nreason"}),
        json!({"path":"b","treatment":"light","reason":"é".repeat(61)}),
        valid.clone(),
        json!({"path":"b","treatment":"invalid","reason":"reason"}),
        json!({"path":"b","treatment":"light","reason":"reason","extra":true}),
    ] {
        let plan = plan_gate(&[candidate("a"), candidate("b")], &opts).await;
        let mut runner = FakeRunner::new([FakeRunner::text(json!([valid, invalid]).to_string())]);
        let result = execute_gate(plan, &opts, &mut runner, TIMEOUT)
            .await
            .unwrap();
        assert_eq!(
            result.attempts[0].failure.as_ref().unwrap().reason_code,
            GateFailureReason::InvalidResponse
        );
        assert_eq!(
            result
                .verdicts
                .iter()
                .filter(|v| v.source == GateSource::Unavailable)
                .count(),
            2
        );
        assert_eq!(store.writes.get(), 0);
    }
}
