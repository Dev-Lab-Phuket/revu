use std::{
    cell::{Cell, RefCell},
    future::ready,
    sync::{Arc, Mutex},
};

use revu_core::{
    config::parse_config,
    types::{
        DiffHunk, EffectiveProfile, Finding, HasTest, Outcome, Reviewer, RiskEntry, RiskPriority,
        RiskReport, Severity, Status, Verdict,
    },
};
use revu_engine::{
    feedback::threads::{ReplyClassification, ReplySource, ThreadReplyContext, classify_thread},
    runner::{
        decision::{
            DecisionCancellation, DecisionClient, DecisionFuture, DecisionQuestions,
            DecisionResult, DecisionWarning,
        },
        decision_types::{DecisionAnswer, DecisionMode, DecisionQuestionId},
    },
    stages::{
        decision_coordinator::{
            DecisionCoordinator, DecisionRecorder, EffectiveMode, INSTRUCTIONS_VERSION,
            decision_question,
        },
        decision_state::DecisionCalibration,
        gate::{GateFile, GateSource, GateTreatment, run_gate},
        review::{
            CorrectnessSample, ReviewChunk, ReviewRouting, ReviewWorkKind, VerifiedSampleFinding,
            review_task_sample_count,
        },
        verify::{VerifyCandidate, VerifyRoute, verify_finding},
    },
    state::db::decisions::{DecisionError, DecisionInput},
};
use serde_json::{Map, Value, json};

struct Backend {
    available: bool,
    truncated: bool,
    p_true: f64,
    calls: Mutex<Vec<String>>,
}

impl Backend {
    fn new(available: bool) -> Self {
        Self {
            available,
            truncated: false,
            p_true: 0.001,
            calls: Mutex::default(),
        }
    }
}

impl DecisionClient for Backend {
    fn model(&self) -> &str {
        "test-model"
    }
    fn decide<'a>(
        &'a self,
        state: &'a Map<String, Value>,
        questions: &'a DecisionQuestions,
        _: &'a DecisionCancellation,
    ) -> DecisionFuture<'a> {
        Box::pin(async move {
            assert_eq!(questions.len(), 1);
            let (id, question) = questions.iter().next().unwrap();
            let question_id = id.parse().unwrap();
            assert_eq!(*question, decision_question(question_id));
            assert!(state.get("path").is_some_and(Value::is_string));
            self.calls.lock().unwrap().push(id.clone());
            self.available.then(|| {
                let answer = match question.criteria() {
                    None => DecisionAnswer::Noul {
                        p_true: self.p_true,
                    },
                    Some(criteria) => {
                        let winner = if question_id == DecisionQuestionId::Gate {
                            "skip"
                        } else {
                            "accepted"
                        };
                        DecisionAnswer::Choice {
                            probs: criteria
                                .keys()
                                .map(|key| (key.clone(), if key == winner { 1.0 } else { 0.0 }))
                                .collect(),
                        }
                    }
                };
                DecisionResult {
                    answers: [(id.clone(), answer)].into(),
                    latency_ms: 1.0,
                    model: Some(self.model().into()),
                    input_tokens: Some(5.0),
                    truncated: Some(self.truncated),
                }
            })
        })
    }
}

#[derive(Default)]
struct Recorder {
    attempted_inserts: Cell<usize>,
    rows: RefCell<Vec<DecisionInput>>,
    used: RefCell<Vec<String>>,
    labels: RefCell<Vec<(String, String, String)>>,
    insert_failure: bool,
    update_failure: bool,
}

impl DecisionRecorder for Recorder {
    fn insert_decision(&self, input: &DecisionInput) -> Result<String, DecisionError> {
        self.attempted_inserts.set(self.attempted_inserts.get() + 1);
        if self.insert_failure {
            return Err(DecisionError::Invalid("injected".into()));
        }
        let mut rows = self.rows.borrow_mut();
        rows.push(input.clone());
        Ok(rows.len().to_string())
    }
    fn mark_decision_used(&self, id: &str) -> Result<bool, DecisionError> {
        self.used.borrow_mut().push(id.into());
        if self.update_failure {
            return Err(DecisionError::Invalid("injected".into()));
        }
        Ok(true)
    }
    fn label_decision(&self, id: &str, label: &str, source: &str) -> Result<bool, DecisionError> {
        self.labels
            .borrow_mut()
            .push((id.into(), label.into(), source.into()));
        if self.update_failure {
            return Err(DecisionError::Invalid("injected".into()));
        }
        Ok(true)
    }
}

fn config(text: &str) -> Value {
    let cwd = tempfile::tempdir().unwrap();
    parse_config(text, None, cwd.path()).unwrap()["decisions"].clone()
}

fn active_config() -> Value {
    config(
        r#"
        [decisions]
        backend = "laya-http"
        gate.mode = "active"
        second_sample.mode = "active"
        verify_prefilter.mode = "active"
        reply.mode = "active"
    "#,
    )
}

fn calibrations() -> Vec<DecisionCalibration> {
    DecisionQuestionId::ALL
        .map(|id| DecisionCalibration {
            model: "test-model".into(),
            question: id.as_str().into(),
            options: decision_question(id)
                .criteria()
                .into_iter()
                .flat_map(|criteria| criteria.keys().cloned())
                .collect(),
            instructions_version: INSTRUCTIONS_VERSION.into(),
            temperature: 1.0,
        })
        .into()
}

fn finding() -> Finding {
    serde_json::from_value(json!({
        "id":"id", "source":"correctness", "kind":"bug", "severity":"medium",
        "file":"src/a.rs", "line":10, "title":"Example", "body":"example text", "confidence":0.6,
        "verdict":"n/a",
    }))
    .unwrap()
}

fn hunk() -> DiffHunk {
    DiffHunk {
        file: "src/a.rs".into(),
        new_start: 10,
        new_lines: 1,
        added_lines: vec![10],
        text: "@@ -10,0 +10 @@\n+example\n".into(),
    }
}

fn profile() -> EffectiveProfile {
    serde_json::from_value(json!({
        "name":"standard", "source":"cli", "reason":"test", "reviewers":["correctness"],
        "samples":{"correctness":1,"guidelines":1,"security":1}, "chunk_max_files":12,
        "chunk_max_lines":800, "max_tool_reads":25, "verifier_effort":"low",
        "correctness_model":"correctness", "verify":true, "max_parallel":1,
    }))
    .unwrap()
}

fn modeled() -> ReplyClassification {
    ReplyClassification {
        outcome: Outcome::Question,
        confidence: 0.9,
        note: "ordinary classifier".into(),
    }
}

fn risk_entry(file: &str, priority: RiskPriority) -> RiskEntry {
    RiskEntry {
        file: file.into(),
        symbol: "example".into(),
        fan_in: 0,
        flows: vec![],
        has_test: HasTest::Unknown,
        priority,
    }
}

#[tokio::test]
async fn decisions_workflows_gate_floor_overrides_skip_memo_and_active_decision() {
    let backend = Backend::new(true);
    let recorder = Recorder::default();
    let warn: DecisionWarning = Arc::new(|msg| panic!("unexpected warning: {msg}"));
    let coordinator = DecisionCoordinator {
        config: &active_config(),
        client: Some(&backend),
        calibration: &calibrations(),
        recorder: Some(&recorder),
        repo: "owner/repo",
        run_id: None,
        warn: &warn,
    };
    let cancel = DecisionCancellation::default();
    let risk = [risk_entry("src/a.rs", RiskPriority::High)];
    let regular = || GateFile {
        path: "src/a.rs",
        classification: "source",
        ..Default::default()
    };
    for (name, floor, file) in [
        ("upstream", true, regular()),
        (
            "security",
            false,
            GateFile {
                security: true,
                ..regular()
            },
        ),
        (
            "open finding",
            false,
            GateFile {
                open_finding: true,
                ..regular()
            },
        ),
        (
            "deletion only",
            false,
            GateFile {
                removed: 1,
                ..regular()
            },
        ),
        (
            "large new source",
            false,
            GateFile {
                new_source: true,
                added: 401,
                ..regular()
            },
        ),
        (
            "high risk",
            false,
            GateFile {
                risk: &risk,
                ..regular()
            },
        ),
    ] {
        for memo in [Some(GateTreatment::Skip), None] {
            assert_eq!(
                run_gate(&file, floor, memo, Some(&coordinator), &cancel, async {
                    panic!("floor must bypass the ordinary gate")
                })
                .await,
                (GateTreatment::Full, GateSource::Floor),
                "{name}, memo {memo:?}"
            );
        }
    }
    assert!(backend.calls.lock().unwrap().is_empty());
    assert_eq!(recorder.attempted_inserts.get(), 0);
}

#[tokio::test]
async fn decisions_workflows_matching_non_low_risk_protects_two_samples() {
    let backend = Backend::new(true);
    let warn: DecisionWarning = Arc::new(|msg| panic!("unexpected warning: {msg}"));
    let coordinator = DecisionCoordinator {
        config: &active_config(),
        client: Some(&backend),
        calibration: &calibrations(),
        recorder: None,
        repo: "owner/repo",
        run_id: None,
        warn: &warn,
    };
    let files = ["src/a.rs".into()];
    let chunk = ReviewChunk {
        id: "chunk",
        semantic_id: None,
        files: &files,
        hunks: &[hunk()],
        classification: Some("source"),
        classification_mix: &[],
        kind: ReviewWorkKind::Ordinary,
        light_gate: false,
    };
    let cancel = DecisionCancellation::default();
    for (file, priority, samples) in [
        ("src/a.rs", RiskPriority::Medium, 2),
        ("src/a.rs", RiskPriority::High, 2),
        ("src/a.rs", RiskPriority::Low, 1),
        ("src/other.rs", RiskPriority::High, 1),
    ] {
        let report = RiskReport {
            entries: vec![risk_entry(file, priority)],
            summary: String::new(),
            status: Status::Ok,
            notes: None,
        };
        let routing = ReviewRouting {
            risk: Some(&report),
            risk_only_second_sample: true,
            ..Default::default()
        };
        let before = backend.calls.lock().unwrap().len();
        assert_eq!(
            review_task_sample_count(
                &profile(),
                Reviewer::Correctness,
                &chunk,
                &routing,
                Some(&coordinator),
                &cancel
            )
            .await
            .samples,
            samples,
            "{file}: {priority:?}"
        );
        assert_eq!(
            backend.calls.lock().unwrap().len() - before,
            usize::from(samples == 1)
        );
    }
}

#[tokio::test]
async fn decisions_workflows_high_and_critical_findings_still_reach_verifier() {
    let backend = Backend::new(true);
    let recorder = Recorder::default();
    let warn: DecisionWarning = Arc::new(|msg| panic!("unexpected warning: {msg}"));
    let coordinator = DecisionCoordinator {
        config: &active_config(),
        client: Some(&backend),
        calibration: &calibrations(),
        recorder: Some(&recorder),
        repo: "owner/repo",
        run_id: None,
        warn: &warn,
    };
    for severity in [Severity::High, Severity::Critical] {
        let finding = Finding {
            severity,
            ..finding()
        };
        assert_eq!(
            verify_finding(
                VerifyCandidate {
                    finding: &finding,
                    hunks: &[hunk()],
                    already_posted: false,
                    source_available: true,
                    documentation_candidate: false,
                },
                Some(&coordinator),
                &DecisionCancellation::default(),
                ready(("kept", Some(Verdict::Real))),
            )
            .await,
            VerifyRoute::Verified("kept"),
            "{severity:?}"
        );
    }
    assert_eq!(
        *backend.calls.lock().unwrap(),
        [DecisionQuestionId::VerifyPrefilter.as_str(); 2]
    );
    assert!(recorder.used.borrow().is_empty());
    assert_eq!(recorder.labels.borrow().len(), 2);
}

#[tokio::test]
async fn decisions_workflows_explicit_rejection_bypasses_all_classifiers() {
    let backend = Backend::new(true);
    let recorder = Recorder::default();
    let warn: DecisionWarning = Arc::new(|msg| panic!("unexpected warning: {msg}"));
    let coordinator = DecisionCoordinator {
        config: &active_config(),
        client: Some(&backend),
        calibration: &calibrations(),
        recorder: Some(&recorder),
        repo: "owner/repo",
        run_id: None,
        warn: &warn,
    };
    let explicit = || ReplyClassification {
        outcome: Outcome::Rejected,
        confidence: 1.0,
        note: "maintainer rejected the finding".into(),
    };
    assert_eq!(
        classify_thread(
            &ThreadReplyContext {
                repo: "owner/repo",
                pr: 42,
                thread_id: "thread",
                finding: &finding(),
                thread_comment_count: 1,
                comments: &[],
            },
            Some(explicit()),
            Some(&coordinator),
            &DecisionCancellation::default(),
            async { panic!("explicit feedback must bypass the ordinary classifier") },
            async { panic!("explicit feedback must bypass line touch") },
        )
        .await,
        Some((explicit(), ReplySource::Explicit))
    );
    assert!(backend.calls.lock().unwrap().is_empty());
    assert_eq!(recorder.attempted_inserts.get(), 0);
}

#[tokio::test]
async fn decisions_workflows_active_and_missing_answers_drive_all_four_workflow_branches() {
    for available in [true, false] {
        let backend = Backend::new(available);
        let recorder = Recorder::default();
        let warn: DecisionWarning = Arc::new(|msg| panic!("unexpected warning: {msg}"));
        let coordinator = DecisionCoordinator {
            config: &active_config(),
            client: Some(&backend),
            calibration: &calibrations(),
            recorder: Some(&recorder),
            repo: "owner/repo",
            run_id: None,
            warn: &warn,
        };
        let cancel = DecisionCancellation::default();
        let (treatment, source) = run_gate(
            &GateFile {
                path: "src/a.rs",
                classification: "source",
                ..Default::default()
            },
            false,
            None,
            Some(&coordinator),
            &cancel,
            async {
                assert!(!available);
                Some(GateTreatment::Light)
            },
        )
        .await;
        assert_eq!(
            (treatment, source),
            if available {
                (GateTreatment::Skip, GateSource::Decision)
            } else {
                (GateTreatment::Light, GateSource::Model)
            }
        );

        let hunk = [hunk()];
        let files = ["src/a.rs".into()];
        let chunk = ReviewChunk {
            id: "chunk",
            semantic_id: None,
            files: &files,
            hunks: &hunk,
            classification: Some("source"),
            classification_mix: &[],
            kind: ReviewWorkKind::Ordinary,
            light_gate: false,
        };
        assert_eq!(
            review_task_sample_count(
                &profile(),
                Reviewer::Correctness,
                &chunk,
                &ReviewRouting::default(),
                Some(&coordinator),
                &cancel
            )
            .await
            .samples,
            if available { 1 } else { 2 }
        );

        let finding = finding();
        let route = verify_finding(
            VerifyCandidate {
                finding: &finding,
                hunks: &hunk,
                already_posted: false,
                source_available: true,
                documentation_candidate: false,
            },
            Some(&coordinator),
            &cancel,
            async {
                assert!(!available);
                ("kept", Some(Verdict::Real))
            },
        )
        .await;
        assert_eq!(
            route,
            if available {
                VerifyRoute::DecisionDrop
            } else {
                VerifyRoute::Verified("kept")
            }
        );

        let (reply, source) = classify_thread(
            &ThreadReplyContext {
                repo: "owner/repo",
                pr: 42,
                thread_id: "thread",
                finding: &finding,
                thread_comment_count: 1,
                comments: &[],
            },
            None,
            Some(&coordinator),
            &cancel,
            async {
                assert!(!available);
                Some(modeled())
            },
            async { panic!("line-touch fallback should not run") },
        )
        .await
        .unwrap();
        assert_eq!(
            (reply.outcome, source),
            if available {
                (Outcome::Accepted, ReplySource::Decision)
            } else {
                (Outcome::Question, ReplySource::Llm)
            }
        );
        assert_eq!(
            *backend.calls.lock().unwrap(),
            DecisionQuestionId::ALL.map(DecisionQuestionId::as_str)
        );
        assert_eq!(recorder.rows.borrow().len(), 4);
        if available {
            assert_eq!(*recorder.used.borrow(), ["1", "2", "3", "4"]);
            assert!(recorder.labels.borrow().is_empty());
        } else {
            assert!(recorder.used.borrow().is_empty());
            assert_eq!(
                recorder
                    .labels
                    .borrow()
                    .iter()
                    .map(|(_, label, source)| (label.as_str(), source.as_str()))
                    .collect::<Vec<_>>(),
                [
                    ("light", "model"),
                    ("real", "verifier"),
                    ("question", "llm")
                ]
            );
        }
    }
}

#[tokio::test]
async fn decisions_workflows_second_sample_adds_sample_only_for_eligible_low_risk_work() {
    let backend = Backend {
        p_true: 0.9,
        ..Backend::new(true)
    };
    let warn: DecisionWarning = Arc::new(|_| {});
    let recorder = Recorder::default();
    let coordinator = DecisionCoordinator {
        config: &active_config(),
        client: Some(&backend),
        calibration: &calibrations(),
        recorder: Some(&recorder),
        repo: "owner/repo",
        run_id: None,
        warn: &warn,
    };
    let report = RiskReport {
        entries: vec![],
        summary: String::new(),
        status: Status::Ok,
        notes: None,
    };
    let mut routing = ReviewRouting {
        risk: Some(&report),
        risk_only_second_sample: true,
        ..Default::default()
    };
    let files = ["src/a.rs".into()];
    let chunk = ReviewChunk {
        id: "chunk",
        semantic_id: None,
        files: &files,
        hunks: &[hunk()],
        classification: Some("source"),
        classification_mix: &[],
        kind: ReviewWorkKind::Ordinary,
        light_gate: false,
    };
    let cancel = DecisionCancellation::default();
    assert_eq!(
        review_task_sample_count(
            &profile(),
            Reviewer::Correctness,
            &chunk,
            &routing,
            None,
            &cancel
        )
        .await
        .samples,
        1
    );
    let plan = review_task_sample_count(
        &profile(),
        Reviewer::Correctness,
        &chunk,
        &routing,
        Some(&coordinator),
        &cancel,
    )
    .await;
    assert_eq!(plan.samples, 2);
    routing.security_paths.insert(files[0].clone());
    assert_eq!(
        review_task_sample_count(
            &profile(),
            Reviewer::Correctness,
            &chunk,
            &routing,
            Some(&coordinator),
            &cancel
        )
        .await
        .samples,
        2
    );
    assert_eq!(*recorder.used.borrow(), ["1"]);
    assert_eq!(backend.calls.lock().unwrap().len(), 1);

    let raw_a = [finding()];
    let mut raw_b = [finding()];
    raw_b[0].id = "raw-b".into();
    let mut final_a = raw_a[0].clone();
    final_a.fingerprint = Some("fingerprint-a".into());
    let mut final_b = raw_b[0].clone();
    final_b.fingerprint = Some("fingerprint-b".into());
    let mut observations = [
        CorrectnessSample {
            index: 0,
            attempted: true,
            skipped: false,
            successful: true,
            raw_findings: &raw_a,
        },
        CorrectnessSample {
            index: 1,
            attempted: true,
            skipped: false,
            successful: true,
            raw_findings: &raw_b,
        },
    ];
    let mut evidence = [
        VerifiedSampleFinding {
            finding: &final_a,
            raw_ids: &[raw_a[0].id.as_str()],
            verified_real: true,
        },
        VerifiedSampleFinding {
            finding: &final_b,
            raw_ids: &[raw_b[0].id.as_str()],
            verified_real: false,
        },
    ];
    plan.label_verified_samples(&coordinator, &observations, &evidence);
    assert!(recorder.labels.borrow().is_empty());
    evidence[1].verified_real = true;
    observations[1].skipped = true;
    plan.label_verified_samples(&coordinator, &observations, &evidence);
    assert!(recorder.labels.borrow().is_empty());
    observations[1].skipped = false;
    plan.label_verified_samples(&coordinator, &observations, &evidence);
    observations[1].raw_findings = &raw_a;
    plan.label_verified_samples(&coordinator, &observations, &evidence);
    assert_eq!(
        *recorder.labels.borrow(),
        [
            ("1".into(), "true".into(), "verified_samples".into()),
            ("1".into(), "false".into(), "verified_samples".into()),
        ]
    );
}

#[tokio::test]
async fn decisions_workflows_off_oversize_shadow_mismatched_and_truncated() {
    let warn: DecisionWarning = Arc::new(|msg| panic!("unexpected warning: {msg}"));
    let cancel = DecisionCancellation::default();
    for settings in [
        config(""),
        config("[decisions]\nbackend='off'\ngate.mode='active'"),
        config("[decisions]\nbackend='laya-http'\nreply.mode='active'"),
        active_config(),
    ] {
        let recorder = Recorder::default();
        let backend = Backend::new(true);
        let coordinator = DecisionCoordinator {
            config: &settings,
            client: Some(&backend),
            calibration: &calibrations(),
            recorder: Some(&recorder),
            repo: "owner/repo",
            run_id: None,
            warn: &warn,
        };
        let path = if settings["gate"]["mode"] == "active" && settings["backend"] != "off" {
            "💡".repeat(1000)
        } else {
            "src/a.rs".into()
        };
        let state = Map::from_iter([("path".into(), json!(path))]);
        let off = coordinator
            .ask(DecisionQuestionId::Gate, &path, &state, &cancel)
            .await;
        assert_eq!(
            (off.mode, off.answer, off.row_id),
            (EffectiveMode::Off, None, None)
        );
        assert_eq!(recorder.attempted_inserts.get(), 0);
        assert!(backend.calls.lock().unwrap().is_empty());
    }
    for (calibrated, truncated, shadow) in [
        (false, false, false),
        (true, true, false),
        (true, false, true),
    ] {
        let mut settings = active_config();
        if shadow {
            settings["gate"]["mode"] = json!("shadow");
        }
        let backend = Backend {
            truncated,
            ..Backend::new(true)
        };
        let recorder = Recorder::default();
        let all = calibrations();
        let coordinator = DecisionCoordinator {
            config: &settings,
            client: Some(&backend),
            calibration: if calibrated { &all } else { &[] },
            recorder: Some(&recorder),
            repo: "owner/repo",
            run_id: None,
            warn: &warn,
        };
        let (treatment, source) = run_gate(
            &GateFile {
                path: "src/a.rs",
                classification: "source",
                ..Default::default()
            },
            false,
            None,
            Some(&coordinator),
            &cancel,
            ready(Some(GateTreatment::Full)),
        )
        .await;
        assert_eq!(
            (treatment, source),
            (GateTreatment::Full, GateSource::Model)
        );
        let rows = recorder.rows.borrow();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].mode,
            if calibrated && !shadow {
                DecisionMode::Active
            } else {
                DecisionMode::Shadow
            }
        );
        assert!(rows[0].probs_json.is_some());
        assert!(recorder.used.borrow().is_empty());
    }
}

#[tokio::test]
async fn decisions_workflows_evidence_failures_warn_without_changing_workflow() {
    for insert_failure in [true, false] {
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let sink = warnings.clone();
        let warn: DecisionWarning = Arc::new(move |msg| sink.lock().unwrap().push(msg.to_owned()));
        let backend = Backend::new(true);
        let recorder = Recorder {
            insert_failure,
            update_failure: true,
            ..Default::default()
        };
        let coordinator = DecisionCoordinator {
            config: &active_config(),
            client: Some(&backend),
            calibration: &calibrations(),
            recorder: Some(&recorder),
            repo: "owner/repo",
            run_id: None,
            warn: &warn,
        };
        let file = GateFile {
            path: "src/a.rs",
            classification: "source",
            ..Default::default()
        };
        let cancel = DecisionCancellation::default();
        assert_eq!(
            run_gate(&file, false, None, Some(&coordinator), &cancel, async {
                panic!("active decision was lost on insert failure")
            })
            .await,
            (GateTreatment::Skip, GateSource::Decision)
        );
        let truncated = GateFile {
            truncated: true,
            ..file
        };
        assert_eq!(
            run_gate(
                &truncated,
                false,
                None,
                Some(&coordinator),
                &cancel,
                ready(Some(GateTreatment::Light))
            )
            .await,
            (GateTreatment::Light, GateSource::Model)
        );
        assert_eq!(recorder.attempted_inserts.get(), 2);
        if insert_failure {
            let state = Map::from_iter([("path".into(), json!(file.path))]);
            let observed = coordinator
                .ask(DecisionQuestionId::Gate, file.path, &state, &cancel)
                .await;
            assert_eq!(observed.mode, EffectiveMode::Active);
            assert!(observed.answer.is_some());
            assert_eq!(observed.row_id, None);
            assert!(recorder.used.borrow().is_empty());
            assert!(recorder.labels.borrow().is_empty());
            assert_eq!(*warnings.lock().unwrap(), ["decision record failed"; 3]);
        } else {
            assert_eq!(*recorder.used.borrow(), ["1"]);
            assert_eq!(
                *recorder.labels.borrow(),
                [("2".into(), "light".into(), "model".into())]
            );
            assert_eq!(
                *warnings.lock().unwrap(),
                ["decision record update failed"; 2]
            );
        }
    }
}
