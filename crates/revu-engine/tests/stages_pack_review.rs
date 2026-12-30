use revu_core::types::{DiffHunk, FindingSource, ReviewInput, StaticResult};
use revu_engine::{
    input::{
        chunk::{ChunkMeta, ChunkWork, ReviewChunk, RuntimeChunkMeta},
        pack::{
            InputPackContext, assemble_input_pack, input_pack_cache_parts,
            input_pack_prompt_digest, prepare_input_pack, prompt_digest, whole_comparison_pack,
        },
    },
    memory::hindsight::{HindsightStatus, RecallResult},
    runner::contracts::{RunLimit, RunMeta, RunResult},
    stages::{
        delta::{DeltaClass, FixLocation, classify_delta_hunks, classify_scoped_delta_hunks},
        review::{ReviewAttemptOutcome, ReviewExecution, parse_findings, run_review_task},
    },
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};
use tokio_util::sync::CancellationToken;
mod support {
    pub mod stages;
}
use support::stages::{FakeRunner, foundation_fixture};

#[tokio::test]
async fn stages_pack_review_integrated_reference_routing_bytes_and_provenance() {
    use revu_core::types::{Billing, EffectiveProfile, Effort, ReviewTestsPolicy, Reviewer};
    use revu_engine::{
        input::{
            chunk::{ChunkLimits, ChunkOptions, RulesByFile, chunk_review_input},
            pack::InputPackCacheParts,
        },
        runner::{contracts::RunUsage, decision::DecisionCancellation},
        stages::review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, cache_affinity_key,
            plan_review_tasks, run_configured_reviews,
        },
        state::db::{
            StateDb,
            transactions::{RunMetrics, StartRun},
        },
    };
    let reference: Value = serde_json::from_str(include_str!(
        "../../../parity/stages/pack_review/reference.json"
    ))
    .unwrap();
    let input: ReviewInput = serde_json::from_value(reference["input"].clone()).unwrap();
    let rules: RulesByFile =
        serde_json::from_value::<Vec<(String, Vec<_>)>>(reference["rules"].clone())
            .unwrap()
            .into_iter()
            .collect();
    let baseline = InputPackContext::default();
    let stable = InputPackContext {
        tool_hints: Some("Read-only fixture tools."),
        ..baseline
    };
    let recall = RecallResult {
        status: HindsightStatus::Partial,
        hits: vec![],
        notes: vec!["unavailable provider".into()],
    };
    let volatile = InputPackContext {
        author_instructions: Some("Check the comparison carefully."),
        recall: Some(&recall),
        ..baseline
    };
    let prepared = prepare_input_pack(&input, &rules, &baseline);
    assert_eq!(
        prepared.prefix,
        reference["baseline"]["prefix"].as_str().unwrap()
    );
    assert_eq!(
        prepare_input_pack(&input, &rules, &stable).prefix,
        reference["stable"]["prefix"].as_str().unwrap()
    );
    let cache_json = |parts: InputPackCacheParts| json!({"rules":parts.rules,"agents":parts.agents,"learnings":parts.learnings,"policy":parts.policy,"policy_parts":parts.policy_parts});
    for (key, context) in [
        ("baseline", baseline),
        ("stable", stable),
        ("volatile", volatile),
    ] {
        assert_eq!(
            assemble_input_pack(&input, &rules, &context),
            reference[key]["text"].as_str().unwrap(),
            "{key} pack"
        );
        assert_eq!(
            cache_json(input_pack_cache_parts(&input, &rules, &context)),
            reference[key]["cache"],
            "{key} cache"
        );
    }
    let chunks = chunk_review_input(
        &input,
        &rules,
        ChunkLimits {
            max_files: 1,
            max_diff_lines: 100,
        },
        ChunkOptions::default(),
    );
    let classifications = BTreeMap::from([
        ("src/example.ts".into(), "source".into()),
        ("test/example.test.ts".into(), "test".into()),
    ]);
    for (index, chunk) in chunks.iter().enumerate() {
        let text = prepared.render(&InputPackContext {
            chunk: Some(chunk),
            reviewer: Some(FindingSource::Correctness),
            classifications: Some(&classifications),
            ..baseline
        });
        assert_eq!(text, reference["chunks"][index]["text"].as_str().unwrap());
    }
    let broken = ["[".to_owned()];
    let context = InputPackContext {
        reviewer: Some(FindingSource::Correctness),
        classifications: Some(&classifications),
        full_hunks: Some(&broken),
        ..baseline
    };
    assert_eq!(
        prepared.render(&context),
        reference["malformedFullHunks"].as_str().unwrap()
    );
    let missing = InputPackContext {
        classifications: None,
        full_hunks: None,
        ..context
    };
    assert_eq!(
        prepared.render(&missing),
        reference["missingClassifications"].as_str().unwrap()
    );
    let mut wide = input.clone();
    wide.hunks[0].text = "界".repeat(70_000);
    let whole = whole_comparison_pack(&wide);
    assert_eq!(whole.text, reference["whole"]["text"].as_str().unwrap());
    assert_eq!(
        whole.omitted_files as u64,
        reference["whole"]["omitted_files"].as_u64().unwrap()
    );
    assert_eq!(
        cache_affinity_key("fixture-run", Some("fixture/reviewer"), Some("medium")),
        reference["affinity"].as_str().unwrap()
    );
    let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness","guidelines"],"samples":{"correctness":2,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let c = ReviewConfig {
        reviewer: Reviewer::Correctness,
        model: "fixture/reviewer",
        effort: Some(Effort::Medium),
        required: true,
        timeout: None,
        max_turns: None,
    };
    let g = ReviewConfig {
        reviewer: Reviewer::Guidelines,
        model: "fixture/guidelines",
        effort: Some(Effort::Low),
        required: false,
        ..c
    };
    let routing = ReviewRouting {
        rules: rules.clone(),
        ..ReviewRouting::default()
    };
    let decision_cancel = DecisionCancellation::default();
    let reviewers = [c, g];
    let plan = plan_review_tasks(&ReviewPlanInput {
        chunks: &chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: ReviewTestsPolicy::Skip,
        correctness_tests_model: "fixture/light",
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
    let actual=plan.tasks.iter().map(|task|json!({"id":task.task_id,"reviewer":task.config.reviewer,"model":task.config.model,"variant":task.config.effort,"chunk":task.chunk_index,"sample":task.sample_index,"skip":task.skip_reason.map(|r|r.as_str())})).collect::<Vec<_>>();
    assert_eq!(json!(actual), reference["routing"]);
    let mut runner = FakeRunner::new((0..3).map(|_| {
        Ok(RunResult {
            text: "```json\n[]\n```".into(),
            meta: RunMeta {
                steps: 1,
                usage: RunUsage {
                    input: 3,
                    output: 2,
                    turns: 1,
                    ..RunUsage::default()
                },
                cost_reported: Some(0.125),
                endpoint: Some("fixture-endpoint".into()),
                provider: Some("fixture-provider".into()),
                billing: Some(Billing::Api),
                ..RunMeta::default()
            },
        })
    }));
    let cancel = CancellationToken::new();
    let result = run_configured_reviews(
        plan,
        &mut [&mut runner],
        &ReviewRunOptions {
            input: &input,
            rules: &rules,
            profile: &profile,
            pack: baseline,
            run_id: Some("fixture-run"),
            cancel: &cancel,
            timeout: Duration::from_secs(2),
            max_parallel: Some(1),
            reused: None,
            build_pack: None,
            on_reviewer_output: None,
        },
    )
    .await
    .unwrap();
    runner.assert_consumed();
    let calls = runner
        .calls
        .iter()
        .map(|call| {
            let role = call
                .prompt
                .split_once("## Role instructions: ")
                .unwrap()
                .1
                .lines()
                .next()
                .unwrap();
            json!({"agent":call.agent,"role":role,"model":call.model,"variant":call.variant})
        })
        .collect::<Vec<_>>();
    assert_eq!(json!(calls), reference["calls"]);
    assert_eq!(json!(result.task_counts), reference["taskCounts"]);
    assert_eq!(
        result.reviewer_instances.len() as u64,
        reference["instanceCount"].as_u64().unwrap()
    );
    assert_eq!(result.attempts, 3);
    assert_eq!(result.cost_reported, Some(0.375));
    assert_eq!(result.usage.input, 9);
    assert!(
        result
            .observations
            .iter()
            .any(|row| !row.attempted && row.skip_reason.is_some())
    );
    let root = tempfile::tempdir().unwrap();
    let mut state = StateDb::open(root.path().join("stage.db")).unwrap();
    state
        .start_run(StartRun {
            id: "fixture-run",
            repo: &input.repo,
            pr: None,
            mode: "branch",
            started_at: Some("2026-01-01T00:00:00.000Z"),
            pid: None,
            metrics: RunMetrics::default(),
        })
        .unwrap();
    state
        .replace_reviewer_instances("fixture-run", &result.reviewer_instances)
        .unwrap();
    let saved: String = state
        .connection()
        .query_row(
            "SELECT provenance_json FROM reviewer_instances WHERE task_id = ?1",
            [result.reviewer_instances[0].task_id.as_deref().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    let expected =
        serde_json::to_value(result.reviewer_instances[0].provenance.as_ref().unwrap()).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&saved).unwrap(), expected);
}

#[tokio::test]
async fn stages_pack_review_calibrated_sample_decision_controls_dispatch_and_preserves_row() {
    use revu_core::types::{
        EffectiveProfile, Effort, ReviewTestsPolicy, Reviewer, RiskReport, Status,
    };
    use revu_engine::{
        runner::{
            decision::{
                DecisionCancellation, DecisionClient, DecisionFuture, DecisionQuestions,
                DecisionResult, DecisionWarning,
            },
            decision_types::{DecisionAnswer, DecisionQuestionId},
        },
        stages::{
            decision_coordinator::{DecisionCoordinator, DecisionRecorder, INSTRUCTIONS_VERSION},
            decision_state::DecisionCalibration,
            review::{
                CorrectnessSample, ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions,
                plan_review_tasks, run_configured_reviews,
            },
        },
        state::db::decisions::{DecisionError, DecisionInput},
    };
    use std::{cell::RefCell, sync::Arc};
    struct Model(f64);
    impl DecisionClient for Model {
        fn model(&self) -> &str {
            "sample-fixture"
        }
        fn decide<'a>(
            &'a self,
            _: &'a serde_json::Map<String, Value>,
            questions: &'a DecisionQuestions,
            _: &'a DecisionCancellation,
        ) -> DecisionFuture<'a> {
            Box::pin(async move {
                let key = DecisionQuestionId::SecondSample.as_str();
                assert!(questions.contains_key(key));
                Some(DecisionResult {
                    answers: [(key.into(), DecisionAnswer::Noul { p_true: self.0 })].into(),
                    latency_ms: 1.0,
                    model: Some(self.model().into()),
                    input_tokens: None,
                    truncated: Some(false),
                })
            })
        }
    }
    #[derive(Default)]
    struct Record {
        used: RefCell<Vec<String>>,
        labels: RefCell<Vec<(String, String, String)>>,
    }
    impl DecisionRecorder for Record {
        fn insert_decision(&self, _: &DecisionInput) -> Result<String, DecisionError> {
            Ok("stored-row".into())
        }
        fn mark_decision_used(&self, id: &str) -> Result<bool, DecisionError> {
            self.used.borrow_mut().push(id.into());
            Ok(true)
        }
        fn label_decision(
            &self,
            id: &str,
            label: &str,
            source: &str,
        ) -> Result<bool, DecisionError> {
            self.labels
                .borrow_mut()
                .push((id.into(), label.into(), source.into()));
            Ok(true)
        }
    }
    let (_, input, _) = fixture();
    let chunks = [chunk(input.clone())];
    let profile:EffectiveProfile=serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness"],"samples":{"correctness":2,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let rules = BTreeMap::new();
    let risk = RiskReport {
        entries: vec![],
        summary: String::new(),
        status: Status::Ok,
        notes: None,
    };
    let routing = ReviewRouting {
        risk: Some(&risk),
        risk_only_second_sample: true,
        ..ReviewRouting::default()
    };
    let reviewers = [ReviewConfig {
        reviewer: Reviewer::Correctness,
        model: "fixture/reviewer",
        effort: Some(Effort::Medium),
        required: true,
        timeout: None,
        max_turns: None,
    }];
    let config = json!({"backend":"laya-http","second_sample":{"mode":"active"}});
    let calibration = [DecisionCalibration {
        model: "sample-fixture".into(),
        question: DecisionQuestionId::SecondSample.as_str().into(),
        options: vec![],
        instructions_version: INSTRUCTIONS_VERSION.into(),
        temperature: 1.0,
    }];
    let warn: DecisionWarning = Arc::new(|_| {});
    let decision_cancel = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    for (p, expected) in [(0.9, 2), (0.1, 1)] {
        let recorder = Record::default();
        let model = Model(p);
        let coordinator = DecisionCoordinator {
            config: &config,
            client: Some(&model),
            calibration: &calibration,
            recorder: Some(&recorder),
            repo: &input.repo,
            run_id: None,
            warn: &warn,
        };
        let plan = plan_review_tasks(&ReviewPlanInput {
            chunks: &chunks,
            reviewers: &reviewers,
            profile: &profile,
            routing: &routing,
            review_tests: ReviewTestsPolicy::Full,
            correctness_tests_model: "fixture/light",
            security_lens: false,
            learnings: &[],
            documentation: None,
            docs_contract: None,
            custom_agents: &[],
            custom_reviewer: None,
            decisions: Some(&coordinator),
            cancellation: &decision_cancel,
        })
        .await;
        assert_eq!(plan.tasks.len(), expected);
        let mut runner =
            FakeRunner::new((0..expected).map(|_| FakeRunner::text("```json\n[]\n```")));
        let result = run_configured_reviews(
            plan,
            &mut [&mut runner],
            &ReviewRunOptions {
                input: &input,
                rules: &rules,
                profile: &profile,
                pack: InputPackContext::default(),
                run_id: None,
                cancel: &cancel,
                timeout: Duration::from_secs(1),
                max_parallel: None,
                reused: None,
                build_pack: None,
                on_reviewer_output: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(runner.calls.len(), expected);
        assert_eq!(
            result
                .observations
                .iter()
                .map(|row| row.sample)
                .collect::<Vec<_>>(),
            (0..expected).collect::<Vec<_>>()
        );
        if expected == 2 {
            let observations = result
                .observations
                .iter()
                .map(|row| CorrectnessSample {
                    index: row.sample,
                    attempted: row.attempted,
                    skipped: false,
                    successful: row.successful,
                    raw_findings: &[],
                })
                .collect::<Vec<_>>();
            result.sample_plans[&0].label_verified_samples(&coordinator, &observations, &[]);
            assert_eq!(recorder.used.borrow().as_slice(), ["stored-row"]);
            assert_eq!(
                recorder.labels.borrow().as_slice(),
                [(
                    "stored-row".to_owned(),
                    "false".to_owned(),
                    "verified_samples".to_owned()
                )]
            );
        } else {
            assert!(recorder.used.borrow().is_empty());
            assert!(recorder.labels.borrow().is_empty());
        }
    }
}

#[test]
fn stages_pack_review_overlapping_body_and_file_tasks_enforce_reportable_spans() {
    use revu_core::test_support::{ChildLimits, TestContext};
    use std::ffi::OsStr;

    let context = TestContext::new().unwrap();
    let exe = std::env::current_exe().unwrap();
    let args = ["--ignored", "--exact", "overlapping_tasks_probe"].map(OsStr::new);
    let output = context
        .spawn(exe, &args, ChildLimits::default())
        .unwrap()
        .output()
        .unwrap();
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{output:?}"
    );
}

#[tokio::test]
#[ignore = "launched by the isolated finding-grouping fixture"]
async fn overlapping_tasks_probe() {
    use revu_core::types::{EffectiveProfile, Effort, LineRange, ReviewTestsPolicy, Reviewer};
    use revu_engine::{
        input::chunk::{CallerContext, CallerStatus, SourceSlice},
        runner::decision::DecisionCancellation,
        stages::review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, plan_review_tasks,
            run_configured_reviews,
        },
    };
    let (_, mut input, _) = fixture();
    let sandbox = revu_core::test_support::TestContext::new().unwrap();
    std::fs::create_dir(sandbox.repo.join("src")).unwrap();
    std::fs::write(sandbox.repo.join("src/example.ts"), "context\nnew\n").unwrap();
    input.cwd = sandbox.repo.to_string_lossy().into_owned();
    // Prepared PRs carry the canonical Git root here, not the GitHub slug.
    input.repo = input.cwd.clone();
    input.mode = revu_core::types::ReviewMode::Pr;
    sandbox.git(&["init", "-q"]).unwrap();
    sandbox
        .git(&[
            "config",
            "remote.origin.url",
            "https://github.com/fixture/revu.git",
        ])
        .unwrap();
    let file = "src/example.ts".to_owned();
    input.hunks[0] = DiffHunk {
        file: file.clone(),
        text: "@@ -1,2 +1,2 @@\n context\n-old\n+new".into(),
        new_start: 1,
        new_lines: 2,
        added_lines: vec![2],
    };
    let mut body = chunk(input.clone());
    body.work = ChunkWork::Body {
        semantic_id: "body".into(),
        file: file.clone(),
        declarations: vec![],
        ranges: vec![LineRange { start: 1, end: 2 }],
        file_end: 2,
        owned_added: vec![LineRange { start: 2, end: 2 }],
        header: SourceSlice {
            file: file.clone(),
            start: 1,
            end: 1,
            text: "context".into(),
        },
    };
    let mut file_level = chunk(input.clone());
    file_level.chunk.wire.id = "chunk-2".into();
    file_level.work = ChunkWork::FileLevel {
        semantic_id: "file".into(),
        file: file.clone(),
        file_end: 2,
        exports: vec![],
        callers: CallerContext {
            status: CallerStatus::Ok,
            callers: vec![],
        },
    };
    let chunks = [file_level, body];
    let reviewers = [ReviewConfig {
        reviewer: Reviewer::Correctness,
        model: "fixture/reviewer",
        effort: Some(Effort::Medium),
        required: true,
        timeout: None,
        max_turns: None,
    }];
    let profile:EffectiveProfile=serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness"],"samples":{"correctness":1,"guidelines":1,"security":1},"samples_explicit":true,"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let decisions = DecisionCancellation::default();
    let routing = ReviewRouting::default();
    let plan = ReviewPlanInput {
        chunks: &chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: ReviewTestsPolicy::Full,
        correctness_tests_model: "fixture/light",
        security_lens: false,
        learnings: &[],
        documentation: None,
        docs_contract: None,
        custom_agents: &[],
        custom_reviewer: None,
        decisions: None,
        cancellation: &decisions,
    };
    let make_response = |title: &str| {
        let mut valid = serde_json::from_str::<Vec<Value>>(&row(&file, "correctness", "bug"))
            .unwrap()
            .remove(0);
        valid["line"] = json!(2);
        valid["title"] = json!(title);
        let mut out = valid.clone();
        out["line"] = json!(1);
        out["end_line"] = json!(2);
        out["id"] = json!("e247d7da-a690-4446-a599-d9e61c83ddcb");
        format!("{}```json\n{}\n```", wrapper(""), json!([valid, out]))
    };
    let mut runner = FakeRunner::new([
        FakeRunner::text(make_response("File finding")),
        FakeRunner::text(make_response("Body finding")),
    ]);
    let cancel = CancellationToken::new();
    let rules = BTreeMap::new();
    let options = ReviewRunOptions {
        input: &input,
        rules: &rules,
        profile: &profile,
        pack: InputPackContext::default(),
        run_id: None,
        cancel: &cancel,
        timeout: Duration::from_secs(1),
        max_parallel: None,
        reused: None,
        build_pack: None,
        on_reviewer_output: None,
    };
    let result =
        run_configured_reviews(plan_review_tasks(&plan).await, &mut [&mut runner], &options)
            .await
            .unwrap();
    assert_eq!(result.attempts, 2);
    assert_eq!(result.findings.len(), 1);
    let finding = &result.findings[0];
    assert_eq!(finding.line, 2);
    assert_eq!(finding.title, "Body finding");
    assert_eq!(
        finding.fingerprint.as_deref(),
        Some(
            revu_core::state::finding_fingerprint(revu_core::state::FingerprintInput {
                repo: "fixture/revu",
                file: &file,
                rule_id: None,
                kind: "bug",
                line_text: "new"
            })
            .unwrap()
            .as_str()
        )
    );
    assert_eq!(finding.seen_in.as_ref().unwrap().count, 1);
    assert_eq!(result.contributors[&finding.id].len(), 2);
    assert!(
        result
            .observations
            .iter()
            .all(|row| row.raw_findings.len() == 1)
    );
    assert!(
        runner.calls[0]
            .prompt
            .contains("File-level contract review")
    );
    assert!(!runner.calls[0].prompt.contains("+new"));
    assert!(runner.calls[1].prompt.contains("Body target projection"));

    // A direct caller still accounts for completed attempts if finding identity fails.
    let mut runner = FakeRunner::new(["File finding", "Body finding"].map(|title| {
        Ok(RunResult {
            text: make_response(title),
            meta: RunMeta {
                usage: revu_engine::runner::contracts::RunUsage {
                    input: 12,
                    ..Default::default()
                },
                ..Default::default()
            },
        })
    }));
    let bad_input = ReviewInput {
        repo: sandbox.repo.join("missing").to_string_lossy().into_owned(),
        ..input.clone()
    };
    let stopped = run_configured_reviews(
        plan_review_tasks(&plan).await,
        &mut [&mut runner],
        &ReviewRunOptions {
            input: &bad_input,
            ..options
        },
    )
    .await
    .unwrap_err();
    assert!(
        stopped
            .message
            .starts_with("cannot resolve repository identity: ")
    );
    assert!(!stopped.partial.complete);
    assert!(stopped.partial.findings.is_empty());
    assert_eq!(stopped.partial.attempts, 2);
    assert_eq!(stopped.partial.usage.input, 24);
}

#[tokio::test]
async fn stages_pack_review_policy_docs_and_custom_agents_are_task_scoped() {
    use revu_core::types::{EffectiveProfile, Effort, ReviewTestsPolicy, Reviewer};
    use revu_engine::{
        input::docs_drift::{
            ChunkDocumentation, DocumentationClaim, DocumentationOmission, DocumentationProjection,
        },
        rules::custom_agents::ResolvedCustomAgent,
        runner::decision::DecisionCancellation,
        stages::review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, plan_review_tasks,
            run_configured_reviews,
        },
    };
    let (_, input, _) = fixture();
    let mut other = input.clone();
    other.changed_files = vec!["other.md".into()];
    let owned: Vec<_> = (1..=257).step_by(2).collect();
    other.hunks = vec![DiffHunk {
        file: "other.md".into(),
        text: format!(
            "@@ -1,128 +1,257 @@\n{}+last",
            "+addition\n context\n".repeat(128)
        ),
        new_start: 1,
        new_lines: 257,
        added_lines: owned.clone(),
    }];
    let mut other = chunk(other);
    other.chunk.wire.id = "other".into();
    let chunks = [chunk(input.clone()), other];
    let docs = BTreeMap::from([(
        chunks[1].chunk.wire.id.clone(),
        ChunkDocumentation {
            owned_added_by_file: BTreeMap::from([(
                "other.md".into(),
                owned
                    .into_iter()
                    .map(|line| revu_core::types::LineRange {
                        start: line,
                        end: line,
                    })
                    .collect(),
            )]),
            projection: DocumentationProjection {
                selector_version: "fixture",
                base_sha: input.base_sha.clone(),
                claims: vec![DocumentationClaim {
                    id: "docs:one".into(),
                    base_sha: input.base_sha.clone(),
                    path: "docs.md".into(),
                    start: 1,
                    end: 1,
                    text: "Scoped claim".into(),
                }],
                omissions: DocumentationOmission::default(),
                digest: "fixture-docs".into(),
                block: "## Scoped documentation block".into(),
            },
        },
    )]);
    let agent = [ResolvedCustomAgent {
        name: "Custom".into(),
        identity: "custom-fixture".into(),
        instructions: "Inspect the source.".into(),
        include: vec!["src/**".into()],
        exclude: vec![],
        custom_agents_hash: "fixture".into(),
    }];
    let g = ReviewConfig {
        reviewer: Reviewer::Guidelines,
        model: "fixture/guidelines",
        effort: Some(Effort::Low),
        required: false,
        timeout: None,
        max_turns: None,
    };
    let reviewers = [g];
    let profile:EffectiveProfile=serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["guidelines"],"samples":{"correctness":1,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let routing = ReviewRouting::default();
    let decisions = DecisionCancellation::default();
    let plan = plan_review_tasks(&ReviewPlanInput {
        chunks: &chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &routing,
        review_tests: ReviewTestsPolicy::Full,
        correctness_tests_model: "fixture/light",
        security_lens: false,
        learnings: &[],
        documentation: Some(&docs),
        docs_contract: None,
        custom_agents: &agent,
        custom_reviewer: Some(ReviewConfig {
            model: "fixture/custom",
            ..g
        }),
        decisions: None,
        cancellation: &decisions,
    })
    .await;
    assert_eq!(plan.tasks.len(), 3);
    assert!(plan.tasks[0].skip_reason.is_some());
    assert!(plan.tasks[1].documentation.is_some() && plan.tasks[1].skip_reason.is_none());
    assert_eq!(plan.tasks[2].chunk_index, 0);
    let cancel = CancellationToken::new();
    let mut claims: Vec<Value> =
        serde_json::from_str(&row("other.md", "guidelines", "bug")).unwrap();
    claims[0]["line"] = json!(257);
    claims[0]["rule_id"] = json!("docs:one");
    claims[0]["body"] = json!("Claim: \"Scoped claim\"\nThe implementation disagrees.");
    let mut runner = FakeRunner::new([
        FakeRunner::text(json!(claims).to_string()),
        FakeRunner::text("[]"),
    ]);
    let rules = BTreeMap::new();
    let result = run_configured_reviews(
        plan,
        &mut [&mut runner],
        &ReviewRunOptions {
            input: &input,
            rules: &rules,
            profile: &profile,
            pack: InputPackContext::default(),
            run_id: None,
            cancel: &cancel,
            timeout: Duration::from_secs(1),
            max_parallel: None,
            reused: None,
            build_pack: None,
            on_reviewer_output: None,
        },
    )
    .await
    .unwrap();
    assert!(result.complete);
    assert_eq!(runner.calls.len(), 2);
    assert_eq!(
        result.findings.iter().map(|f| f.line).collect::<Vec<_>>(),
        [257]
    );
    assert!(
        runner.calls[0]
            .prompt
            .contains("## Scoped documentation block")
    );
    assert!(!runner.calls[0].prompt.contains("Inspect the source."));
    assert!(runner.calls[1].prompt.contains("Inspect the source."));
    assert!(
        !runner.calls[1]
            .prompt
            .contains("## Scoped documentation block")
    );
}

#[tokio::test]
async fn stages_pack_review_optional_pack_failure_and_required_fresh_failure_keep_accounting_distinct()
 {
    use revu_core::types::{EffectiveProfile, Effort, Reviewer};
    use revu_engine::{
        runner::{
            contracts::{RunError, RunFailure, RunUsage},
            http::TransportError,
        },
        stages::review::{
            PlannedReviewTask, PlannedReviews, ReviewConfig, ReviewRunOptions,
            run_configured_reviews,
        },
    };
    let (_, input, _) = fixture();
    let chunk = chunk(input.clone());
    let profile:EffectiveProfile=serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness"],"samples":{"correctness":2,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let required = ReviewConfig {
        reviewer: Reviewer::Correctness,
        model: "fixture/reviewer",
        effort: Some(Effort::Medium),
        required: true,
        timeout: None,
        max_turns: None,
    };
    let make = |ids: &[(&str, ReviewConfig<'static>)]| PlannedReviews {
        tasks: ids
            .iter()
            .enumerate()
            .map(|(index, (id, config))| PlannedReviewTask {
                config: *config,
                chunk: std::borrow::Cow::Borrowed(&chunk),
                task_id: (*id).into(),
                task_index: index,
                chunk_index: 0,
                sample_index: index,
                skip_reason: None,
                custom_agent: None,
                documentation: None,
                docs_contract: None,
                security_lens: false,
            })
            .collect(),
        sample_plans: BTreeMap::new(),
    };
    let optional = ReviewConfig {
        reviewer: Reviewer::Guidelines,
        model: "fixture/optional",
        required: false,
        ..required
    };
    let cancel = CancellationToken::new();
    let rules = BTreeMap::new();
    let base = ReviewRunOptions {
        input: &input,
        rules: &rules,
        profile: &profile,
        pack: InputPackContext::default(),
        run_id: None,
        cancel: &cancel,
        timeout: Duration::from_secs(1),
        max_parallel: None,
        reused: None,
        build_pack: None,
        on_reviewer_output: None,
    };
    let build = |task: &PlannedReviewTask<'_>, _: &InputPackContext<'_>| {
        if task.config.required {
            Ok("test pack".into())
        } else {
            Err("pack unavailable".into())
        }
    };
    let mut runner = FakeRunner::new([Ok(RunResult {
        text: "```json\n[]\n```".into(),
        meta: RunMeta {
            limit: Some(RunLimit::Timeout),
            ..RunMeta::default()
        },
    })]);
    let result = run_configured_reviews(
        make(&[("required", required), ("optional", optional)]),
        &mut [&mut runner],
        &ReviewRunOptions {
            build_pack: Some(&build),
            ..base
        },
    )
    .await
    .unwrap();
    assert!(result.complete);
    assert_eq!(runner.calls.len(), 1);
    assert_eq!(result.task_counts.planned, 2);
    assert_eq!(result.task_counts.completed, 2);
    assert_eq!(result.task_counts.successful, 1);
    assert_eq!(result.task_counts.failed, 1);
    assert_eq!(result.reviewer_instances[0].timed_out, Some(true));
    assert!(!result.observations[1].attempted);
    assert_eq!(
        result.observations[1].diagnostic.as_deref(),
        Some("pack unavailable")
    );
    let reused = BTreeSet::from(["cached".to_owned()]);
    let mut runner = FakeRunner::new([
        Ok(RunResult {
            text: "invalid".into(),
            meta: RunMeta {
                limit: Some(RunLimit::Timeout),
                cost_reported: Some(0.125),
                ..RunMeta::default()
            },
        }),
        Err(RunFailure {
            kind: RunError::Transport(TransportError::Timeout),
            meta: Box::new(RunMeta {
                steps: 1,
                usage: RunUsage {
                    input: 10,
                    ..RunUsage::default()
                },
                ..RunMeta::default()
            }),
        }),
    ]);
    let result = run_configured_reviews(
        make(&[("cached", required), ("fresh", required)]),
        &mut [&mut runner],
        &ReviewRunOptions {
            reused: Some(&reused),
            ..base
        },
    )
    .await
    .unwrap_err();
    assert!(
        result.error.is_none(),
        "ordinary exhausted attempts are recoverable"
    );
    let result = result.partial;
    assert!(!result.complete);
    assert_eq!(result.attempts, 2);
    assert_eq!(result.reviewer_instances.len(), 1);
    assert!(result.observations.iter().all(|row| row.task_id == "fresh"));
    assert_eq!(result.cost_reported, None);
    assert_eq!(result.known_cost, Some(0.125));
    assert_eq!(result.usage.input, 10);
    let attempts = result.reviewer_instances[0]
        .provenance
        .as_ref()
        .unwrap()
        .attempts
        .as_ref()
        .unwrap();
    assert_eq!(
        attempts[0].outcome,
        revu_core::types::AttemptOutcome::InvalidResponse
    );
    assert_eq!(
        attempts[1].outcome,
        revu_core::types::AttemptOutcome::Timeout
    );
    assert!(attempts[1].usage.is_some());
    assert!(attempts[1].session_id.is_none());
}

async fn stages_pack_review_scheduler_case(terminal: bool) {
    use revu_core::types::{EffectiveProfile, Reviewer};
    use revu_engine::{
        runner::{
            admission::AdmissionError,
            contracts::{Billing, BoxFuture, RunError, RunFailure, RunOptions, RunUsage, Runner},
            routing::RouteError,
        },
        stages::review::{
            PlannedReviewTask, PlannedReviews, ReviewConfig, ReviewRunOptions,
            run_configured_reviews,
        },
    };
    use std::sync::{Arc, Mutex};
    use tokio::sync::Notify;

    #[derive(Default)]
    struct State {
        calls: Mutex<Vec<usize>>,
        late_started: Notify,
        refill_started: Notify,
    }
    struct Session(Arc<State>, bool);
    impl Runner for Session {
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
                let index: usize = options.prompt.split_once('\n').unwrap().0.parse().unwrap();
                self.0.calls.lock().unwrap().push(index);
                let meta = RunMeta {
                    usage: RunUsage {
                        input: index as u64 + 1,
                        ..RunUsage::default()
                    },
                    cost_reported: Some(0.25),
                    ..RunMeta::default()
                };
                if self.1 {
                    match index {
                        0 | 1 => {
                            self.0.late_started.notified().await;
                            self.0.late_started.notify_one();
                            if index == 1 {
                                return Err(RunFailure {
                                    kind: RunError::Policy(AdmissionError::Budget),
                                    meta: Box::new(meta),
                                });
                            }
                        }
                        2 => {
                            self.0.late_started.notify_one();
                            options.cancel.cancelled().await;
                        }
                        _ => panic!("queued work started after terminal failure"),
                    }
                    return Ok(RunResult {
                        text: row(
                            if index == 0 { "settled.rs" } else { "late.rs" },
                            "guidelines",
                            "bug",
                        ),
                        meta,
                    });
                }
                if index == 1 {
                    self.0.refill_started.notified().await;
                } else if index == 3 {
                    self.0.refill_started.notify_one();
                }
                Ok(RunResult {
                    text: "[]".into(),
                    meta,
                })
            })
        }
    }

    let (_, input, _) = fixture();
    let chunks: Vec<_> = (0..4)
        .map(|index| {
            let mut chunk = chunk(input.clone());
            chunk.chunk.wire.id = format!("chunk-{index}");
            chunk
        })
        .collect();
    let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["guidelines"],"samples":{"correctness":1,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":3})).unwrap();
    let plan = PlannedReviews {
        tasks: chunks
            .iter()
            .enumerate()
            .map(|(index, chunk)| PlannedReviewTask {
                config: ReviewConfig {
                    reviewer: Reviewer::Guidelines,
                    model: "fixture/shared",
                    effort: None,
                    required: false,
                    timeout: None,
                    max_turns: None,
                },
                chunk: std::borrow::Cow::Borrowed(chunk),
                task_id: index.to_string(),
                task_index: index,
                chunk_index: index,
                sample_index: 0,
                skip_reason: None,
                custom_agent: None,
                documentation: None,
                docs_contract: None,
                security_lens: false,
            })
            .collect(),
        sample_plans: BTreeMap::new(),
    };
    let state = Arc::new(State::default());
    let mut a = Session(state.clone(), terminal);
    let mut b = Session(state.clone(), terminal);
    let mut c = Session(state.clone(), terminal);
    let mut runners: Vec<&mut dyn Runner> = vec![&mut a, &mut b];
    if terminal {
        runners.push(&mut c);
    }
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        run_configured_reviews(
            plan,
            &mut runners,
            &ReviewRunOptions {
                input: &input,
                rules: &BTreeMap::new(),
                profile: &profile,
                pack: InputPackContext::default(),
                run_id: (!terminal).then_some("warm-cache"),
                cancel: &CancellationToken::new(),
                timeout: Duration::from_secs(1),
                max_parallel: None,
                reused: None,
                build_pack: Some(&|task, _| Ok(task.task_index.to_string())),
                on_reviewer_output: None,
            },
        ),
    )
    .await
    .expect("idle reviewer slot must refill without waiting for siblings");
    if terminal {
        let stopped = result.unwrap_err();
        assert!(matches!(
            stopped.error,
            Some(RunError::Policy(AdmissionError::Budget))
        ));
        let partial = stopped.partial;
        assert!(!partial.complete);
        assert_eq!(
            partial
                .findings
                .iter()
                .map(|f| f.file.as_str())
                .collect::<Vec<_>>(),
            ["settled.rs"]
        );
        assert_eq!(partial.attempts, 3);
        assert_eq!(partial.usage.input, 6);
        assert_eq!(partial.known_cost, Some(0.75));
        assert!(!partial.usage_complete);
        assert_eq!(partial.task_counts.completed, 2);
        assert_eq!(partial.task_counts.planned, 4);
        assert_eq!(*state.calls.lock().unwrap(), [0, 1, 2]);
    } else {
        assert_eq!(result.unwrap().task_counts.successful, 4);
        assert_eq!(*state.calls.lock().unwrap(), [0, 1, 2, 3]);
    }
}

#[tokio::test]
async fn stages_pack_review_refills_a_warm_route_while_a_sibling_runs() {
    stages_pack_review_scheduler_case(false).await;
}

#[tokio::test]
async fn stages_pack_review_terminal_failure_drains_late_usage_without_accepting_findings() {
    stages_pack_review_scheduler_case(true).await;
}

#[tokio::test]
async fn stages_pack_review_docs_contract_is_a_single_validated_owned_task() {
    use revu_core::types::{EffectiveProfile, ReviewTestsPolicy, Reviewer};
    use revu_engine::{
        input::docs_contract::{ContractClaim, DOCS_CONTRACT_VERSION, DocsContract},
        runner::decision::DecisionCancellation,
        stages::review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, plan_review_tasks,
            run_configured_reviews,
        },
    };
    let (_, input, _) = fixture();
    let file = "docs/API.md";
    let contract = DocsContract {
        version: DOCS_CONTRACT_VERSION,
        digest: "fixture-contract".into(),
        claims: vec![ContractClaim {
            file: file.into(),
            line: 1,
            text: "Example returns a result.".into(),
            identifiers: vec![],
            prose: vec![],
        }],
        evidence: vec![],
        structure: vec![],
        omissions: Default::default(),
        status: "complete",
        stopwords: vec![],
        hunks: vec![DiffHunk {
            file: file.into(),
            text: "@@ -0,0 +1,2 @@\n+Example returns a result.\n+Other line".into(),
            new_start: 1,
            new_lines: 2,
            added_lines: vec![1, 2],
        }],
        block: "Fixture docs contract block".into(),
    };
    let chunks = [chunk(input.clone())];
    let reviewers = [ReviewConfig {
        reviewer: Reviewer::Correctness,
        model: "fixture/reviewer",
        effort: None,
        required: true,
        timeout: None,
        max_turns: None,
    }];
    let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness"],"samples":{"correctness":2,"guidelines":1,"security":1},"samples_explicit":true,"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let plan_input = ReviewPlanInput {
        chunks: &chunks,
        reviewers: &reviewers,
        profile: &profile,
        routing: &ReviewRouting::default(),
        review_tests: ReviewTestsPolicy::Skip,
        correctness_tests_model: "fixture/light",
        security_lens: false,
        learnings: &[],
        documentation: None,
        docs_contract: Some(&contract),
        custom_agents: &[],
        custom_reviewer: None,
        decisions: None,
        cancellation: &DecisionCancellation::default(),
    };
    let mut plan = plan_review_tasks(&plan_input).await;
    assert_eq!(
        plan.tasks
            .iter()
            .filter(|t| t.docs_contract.is_some())
            .count(),
        1
    );
    let mut task = plan.tasks.pop().unwrap();
    assert!(task.docs_contract.is_some());
    assert_eq!(task.sample_index, 0);
    assert_eq!(task.config.model, reviewers[0].model);
    task.task_index = 0;
    plan.tasks = vec![task];
    let mut rows: Vec<Value> = serde_json::from_str(&row(file, "correctness", "bug")).unwrap();
    let mut other = rows[0].clone();
    other["id"] = json!("e247d7da-a690-4446-a599-d9e61c83ddcb");
    other["line"] = json!(2);
    rows.push(other);
    let mut runner = FakeRunner::new([FakeRunner::text(format!(
        "{}```json\n{}\n```",
        wrapper(""),
        json!(rows)
    ))]);
    let options = ReviewRunOptions {
        input: &input,
        rules: &BTreeMap::new(),
        profile: &profile,
        pack: InputPackContext::default(),
        run_id: None,
        cancel: &CancellationToken::new(),
        timeout: Duration::from_secs(1),
        max_parallel: None,
        reused: None,
        build_pack: None,
        on_reviewer_output: None,
    };
    let result = run_configured_reviews(plan, &mut [&mut runner], &options)
        .await
        .unwrap();
    assert_eq!(
        result.findings.iter().map(|f| f.line).collect::<Vec<_>>(),
        [1]
    );
    assert!(runner.calls[0].prompt.contains(&contract.block));

    let mut plan = plan_review_tasks(&plan_input).await;
    let mut task = plan.tasks.pop().unwrap();
    task.task_index = 0;
    task.task_id.push_str("-invalid");
    plan.tasks = vec![task];
    let mut runner = FakeRunner::default();
    let stopped = run_configured_reviews(plan, &mut [&mut runner], &options)
        .await
        .unwrap_err();
    assert!(runner.calls.is_empty());
    assert_eq!(
        stopped.partial.observations[0].diagnostic.as_deref(),
        Some("invalid docsContract task")
    );
}

#[tokio::test]
async fn stages_pack_review_missing_ids_repair_except_in_scan() {
    use revu_core::types::{EffectiveProfile, ReviewMode, Reviewer};
    use revu_engine::stages::review::{
        PlannedReviewTask, PlannedReviews, ReviewConfig, ReviewRunOptions, run_configured_reviews,
    };
    let (_, mut input, _) = fixture();
    let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["guidelines"],"samples":{"correctness":1,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let valid = row("src/example.ts", "guidelines", "bug");
    let mut missing: Vec<Value> = serde_json::from_str(&valid).unwrap();
    missing[0].as_object_mut().unwrap().remove("id");
    for (mode, attempts) in [
        (ReviewMode::Pr, 2),
        (ReviewMode::Scan, 1),
        (ReviewMode::Staged, 2),
    ] {
        input.mode = mode;
        let chunk = chunk(input.clone());
        let plan = PlannedReviews {
            tasks: vec![PlannedReviewTask {
                config: ReviewConfig {
                    reviewer: Reviewer::Guidelines,
                    model: "fixture/reviewer",
                    effort: None,
                    required: true,
                    timeout: None,
                    max_turns: None,
                },
                chunk: std::borrow::Cow::Borrowed(&chunk),
                task_id: "fixture".into(),
                task_index: 0,
                chunk_index: 0,
                sample_index: 0,
                skip_reason: None,
                custom_agent: None,
                documentation: None,
                docs_contract: None,
                security_lens: false,
            }],
            sample_plans: BTreeMap::new(),
        };
        let mut runner = FakeRunner::new([
            FakeRunner::text(json!(missing).to_string()),
            FakeRunner::text(&valid),
        ]);
        let result = run_configured_reviews(
            plan,
            &mut [&mut runner],
            &ReviewRunOptions {
                input: &input,
                rules: &BTreeMap::new(),
                profile: &profile,
                pack: InputPackContext::default(),
                run_id: None,
                cancel: &CancellationToken::new(),
                timeout: Duration::from_secs(1),
                max_parallel: None,
                reused: None,
                build_pack: None,
                on_reviewer_output: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(runner.calls.len(), attempts);
        assert_eq!(result.findings.len(), 1);
        assert!(!result.findings[0].id.is_empty());
    }
}

fn fixture() -> (Value, ReviewInput, Vec<StaticResult>) {
    let fixture = foundation_fixture();
    let input = serde_json::from_value(fixture["pack"]["input"].clone()).unwrap();
    let tools = serde_json::from_value(fixture["static"]["results"].clone()).unwrap();
    (fixture, input, tools)
}

fn chunk(input: ReviewInput) -> ReviewChunk {
    ReviewChunk {
        chunk: RuntimeChunkMeta::new(ChunkMeta {
            id: "chunk-1".into(),
            index: 0,
            total: 1,
            files: input.changed_files.clone(),
            other_files: vec![],
        }),
        work: ChunkWork::ordinary("chunk-1"),
        input,
        target_base_sha: None,
    }
}

#[test]
fn stages_pack_review_public_pack_matches_shared_capture() {
    let (fixture, input, tools) = fixture();
    let rules = BTreeMap::new();
    let base = InputPackContext {
        static_results: Some(&tools),
        ..InputPackContext::default()
    };
    let prepared = prepare_input_pack(&input, &rules, &base);
    assert_eq!(prepared.prefix, fixture["pack"]["prefix"].as_str().unwrap());
    let original = prepared.render(&base);
    assert_eq!(original, fixture["pack"]["text"].as_str().unwrap());
    assert_eq!(
        input_pack_prompt_digest(),
        fixture["pack"]["promptDigest"].as_str().unwrap()
    );
    assert_eq!(
        prompt_digest([original.as_str()]),
        fixture["pack"]["textDigest"].as_str().unwrap()
    );
    let recall = RecallResult {
        status: HindsightStatus::Partial,
        hits: vec![],
        notes: vec!["provider unavailable".into()],
    };
    let changed = InputPackContext {
        recall: Some(&recall),
        ..base
    };
    let later = prepared.render(&changed);
    assert!(later.starts_with(&prepared.prefix));
    assert!(later.contains("partial/unavailable; do not infer zero history"));
    assert_ne!(original, later);
    let old_cache = input_pack_cache_parts(&input, &rules, &base);
    let new_cache = input_pack_cache_parts(&input, &rules, &changed);
    assert_ne!(old_cache.policy, new_cache.policy);
    let changed_parts = old_cache
        .policy_parts
        .iter()
        .filter(|(key, digest)| new_cache.policy_parts[*key] != **digest)
        .map(|(key, _)| *key)
        .collect::<Vec<_>>();
    assert_eq!(changed_parts, ["recall"]);
    let stable = InputPackContext {
        tool_hints: Some("different stable hints"),
        ..base
    };
    assert_ne!(
        prepare_input_pack(&input, &rules, &stable).prefix,
        prepared.prefix
    );
    let _ = whole_comparison_pack(&input);
    assert_eq!(assemble_input_pack(&input, &rules, &base), original);
}

#[test]
fn stages_pack_review_whole_comparison_drops_only_oversized_diff_blocks() {
    let (_, mut input, _) = fixture();
    let small = input.hunks[0].clone();
    input.changed_files.push("wide.md".into());
    input.hunks.insert(
        0,
        DiffHunk {
            file: "wide.md".into(),
            text: "界".repeat(70_000),
            ..small.clone()
        },
    );
    let pack = whole_comparison_pack(&input);
    assert!(pack.truncated);
    assert_eq!(pack.omitted_files, 1);
    assert!(pack.text.len() <= 200_000);
    assert!(pack.text.contains("- wide.md"));
    assert!(!pack.text.contains("## wide.md"));
    assert!(pack.text.contains(&small.text));
}

fn row(path: &str, source: &str, kind: &str) -> String {
    json!([{"id":"d247d7da-a690-4446-a599-d9e61c83ddcb","source":source,"kind":kind,"severity":"high","file":path,"line":1,"title":"Title","body":"Body","confidence":0.9,"verdict":"n/a"}]).to_string()
}

fn wrapper(extra: &str) -> String {
    format!(
        "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n{extra}<!-- /lenses -->\n"
    )
}

#[tokio::test]
async fn stages_pack_review_defaults_missing_fields_without_repair() {
    use revu_core::types::Verdict;

    let (_, input, _) = fixture();
    let chunk = chunk(input);
    let mut rows: Vec<Value> =
        serde_json::from_str(&row("src/example.ts", "maintainability", "bug")).unwrap();
    rows[0]["severity"] = json!("medium");
    let mut stated = rows[0].clone();
    stated["id"] = json!("d247d7da-a690-4446-a599-d9e61c83ddcc");
    stated["line"] = json!(2);
    stated["verdict"] = json!("unsure");
    let omitted = rows[0].as_object_mut().unwrap();
    omitted.remove("confidence");
    omitted.remove("verdict");
    rows.push(stated);

    let mut runner = FakeRunner::new([FakeRunner::text(json!(rows).to_string())]);
    let result = run_review_task(
        &mut runner,
        ReviewExecution {
            chunk: &chunk,
            source: FindingSource::Maintainability,
            model: "maintainability/model",
            variant: None,
            timeout: Duration::from_secs(1),
            max_turns: None,
            tool_budget: None,
            cache_key: None,
            allow_missing_ids: false,
            security_lens: false,
            cancel: &CancellationToken::new(),
            on_output: None,
        },
        "review pack",
    )
    .await;
    assert!(result.complete, "{:?}", result.diagnostic);
    assert_eq!(runner.calls.len(), 1);
    assert_eq!(result.findings.len(), 2);
    assert_eq!(result.findings[0].confidence, 0.5);
    assert_eq!(result.findings[0].verdict, Verdict::NA);
    assert_eq!(result.findings[1].confidence, 0.9);
    assert_eq!(result.findings[1].verdict, Verdict::Unsure);
}

#[test]
fn stages_pack_review_specific_field_diagnostics() {
    const PRIVATE: &str = "model-controlled-sentinel";
    let valid: Value =
        serde_json::from_str::<Vec<Value>>(&row("src/example.ts", "guidelines", "bug"))
            .unwrap()
            .remove(0);
    for (field, value, expected) in [
        ("id", None, "required UUIDv4"),
        (
            "source",
            Some(json!(PRIVATE)),
            "expected static, risk, correctness, guidelines, security or maintainability",
        ),
        (
            "source",
            Some(json!("security")),
            "must match reviewer source guidelines",
        ),
        (
            "kind",
            Some(json!(PRIVATE)),
            "expected bug, rule-violation, test-gap, security or lint",
        ),
        (
            "severity",
            Some(json!(PRIVATE)),
            "expected critical, high, medium or low",
        ),
        (
            "verdict",
            Some(json!(PRIVATE)),
            "expected real, false, unsure or n/a",
        ),
        (
            "file",
            Some(json!(format!("../{PRIVATE}"))),
            "file must be repo-relative",
        ),
        ("file", None, "required string"),
        ("line", Some(json!(0)), "expected positive integer"),
        ("line", Some(json!(-1)), "expected positive integer"),
        ("line", Some(json!(1.5)), "expected positive integer"),
        ("end_line", Some(json!(0)), "must be >= line"),
        (
            "end_line",
            Some(json!(PRIVATE)),
            "expected positive integer",
        ),
        ("title", None, "required non-empty string"),
        ("title", Some(json!("")), "expected non-empty string"),
        (
            "body",
            Some(json!({"private": PRIVATE})),
            "expected non-empty string",
        ),
        ("body", Some(json!("")), "expected non-empty string"),
        ("confidence", Some(json!(-0.01)), "expected number in 0..=1"),
        ("confidence", Some(json!(1.01)), "expected number in 0..=1"),
        (
            "confidence",
            Some(json!(PRIVATE)),
            "expected number in 0..=1",
        ),
        ("confidence", Some(Value::Null), "expected number in 0..=1"),
        (
            "verdict",
            Some(Value::Null),
            "expected real, false, unsure or n/a",
        ),
        ("end_line", Some(Value::Null), "expected positive integer"),
        ("rule_id", Some(Value::Null), "expected string"),
        ("suggestion", Some(Value::Null), "expected string"),
        ("fingerprint", Some(Value::Null), "expected string"),
        (
            "seen_in",
            Some(Value::Null),
            "expected object with count and total",
        ),
        (
            "seen_in",
            Some(json!({"count": 1, "total": PRIVATE})),
            "total: expected positive integer",
        ),
        (
            "seen_in",
            Some(json!({"count": 0, "total": 1})),
            "count: expected positive integer",
        ),
        (
            "seen_in",
            Some(json!({"count": 1, "total": 0})),
            "total: expected positive integer",
        ),
        (
            "seen_in",
            Some(json!({"total": 1})),
            "count: required positive integer",
        ),
    ] {
        let mut bad = valid.clone();
        if let Some(value) = value {
            bad[field] = value;
        } else {
            bad.as_object_mut().unwrap().remove(field);
        }
        let message = parse_findings(
            &json!([valid, bad]).to_string(),
            FindingSource::Guidelines,
            false,
            false,
        )
        .unwrap_err()
        .to_string();
        assert!(
            message.starts_with(&format!("finding[1].{field}")),
            "{message}"
        );
        assert!(message.contains(expected), "{field}: {message}");
        assert!(!message.contains(PRIVATE), "{message}");
        assert!(message.len() < 200);
    }
}

#[test]
fn stages_pack_review_malformed_ids_and_lens_references() {
    let mut finding =
        serde_json::from_str::<Vec<Value>>(&row("src/example.ts", "correctness", "bug"))
            .unwrap()
            .remove(0);
    let sibling = finding.clone();
    let known = sibling["id"].as_str().unwrap();
    let unknown = "1ce50c58-b637-4ab4-89a9-e73fd65c8f4d";
    let replaced = "1ce50c58-b637-5ab4-89a9-e73fd65c8f4d";
    let parse = |rows: Value, references: &str| {
        let fence = "```";
        let text = format!(
            "{}{fence}json\n{rows}\n{fence}",
            wrapper(&format!("security: checked, {references}\n"))
        );
        parse_findings(&text, FindingSource::Correctness, true, true)
    };
    for (id, references, accepted) in [
        (Some(json!("bad,id")), format!("unmatched, {known}"), true),
        (Some(json!([1, 2])), String::new(), true),
        (Some(Value::Null), unknown.into(), false),
        (Some(json!(7)), replaced.into(), false),
        (
            Some(json!(replaced.to_ascii_uppercase())),
            replaced.into(),
            true,
        ),
        (Some(json!(replaced)), replaced.to_ascii_uppercase(), true),
        (Some(json!(unknown)), known.into(), true),
        (Some(json!(unknown)), "unmatched".into(), false),
        (None, String::new(), false),
    ] {
        if let Some(id) = id {
            finding["id"] = id;
        } else {
            finding.as_object_mut().unwrap().remove("id");
        }
        let rows = json!([finding, sibling]);
        let result = parse(rows.clone(), &references);
        assert_eq!(result.is_ok(), accepted, "{references:?}: {result:?}");
        if let Ok(result) = result {
            assert_eq!(result.len(), 2);
            assert_eq!(result[1].id, known);
            let id = &result[0].id;
            assert_ne!(id, known);
            assert_eq!(*id, parse(rows, &references).unwrap()[0].id);
            assert_eq!(*id, parse(json!(result), id).unwrap()[0].id);
        }
    }
    finding["id"] = json!("bad");
    let lenses = wrapper("").replace(
        "contracts: checked, none",
        &format!("contracts: checked, {unknown}"),
    );
    let body = format!("{lenses}```json\n{}\n```", json!([finding]));
    assert!(matches!(
        parse_findings(&body, FindingSource::Correctness, false, false),
        Err(revu_engine::stages::review::ReviewFormatError::LensId)
    ));
    finding["id"] = json!(known);
    let body = format!("{lenses}```json\n{}\n```\nTrailing note.", json!([finding]));
    assert!(parse_findings(&body, FindingSource::Correctness, false, false).is_ok());
}

#[test]
fn stages_pack_review_specific_mode_and_framing_diagnostics() {
    use FindingSource::*;
    let valid: Value =
        serde_json::from_str::<Vec<Value>>(&row("src/example.ts", "guidelines", "bug"))
            .unwrap()
            .remove(0);
    for (source, field, value, expected) in [
        (
            Correctness,
            "kind",
            json!("security"),
            "security kind requires the security lens",
        ),
        (
            Security,
            "source",
            json!("guidelines"),
            "must match reviewer source security",
        ),
        (
            Maintainability,
            "severity",
            json!("high"),
            "maintainability requires medium or low severity",
        ),
        (
            Maintainability,
            "kind",
            json!("lint"),
            "maintainability requires bug kind",
        ),
        (
            Maintainability,
            "rule_id",
            json!("model-controlled-sentinel"),
            "maintainability forbids rule_id",
        ),
    ] {
        let mut good = valid.clone();
        good["source"] = json!(source);
        good["severity"] = json!("medium");
        let mut bad = good.clone();
        bad[field] = value;
        let wrap = |rows: Value| {
            format!(
                "{}```json\n{rows}\n```",
                if source == Correctness {
                    wrapper("")
                } else {
                    String::new()
                }
            )
        };
        assert!(parse_findings(&wrap(json!([good])), source, false, false).is_ok());
        let message = parse_findings(&wrap(json!([good, bad])), source, false, false)
            .unwrap_err()
            .to_string();
        assert_eq!(message, format!("finding[1].{field}: {expected}"));
    }
    for (text, expected) in [
        ("model-controlled-sentinel", "no JSON fence"),
        ("```json []``` ```json []```", "multiple JSON fences"),
        (
            "model-controlled-sentinel ```json []```",
            "surrounding prose",
        ),
        (r#"```json [{"title":"cut off"#, "unclosed JSON fence"),
        ("```json []``", "unclosed JSON fence"),
        (r#"```json [{"details":[]"#, "malformed JSON"),
        ("```json [] []", "malformed JSON"),
        ("[model-controlled-sentinel]", "malformed JSON"),
        (
            "```json {\"model-controlled-sentinel\": 1}```",
            "expected JSON array",
        ),
        (
            "[\"model-controlled-sentinel\"]",
            "finding[0]: expected object",
        ),
    ] {
        let message = parse_findings(text, Guidelines, false, false)
            .unwrap_err()
            .to_string();
        assert!(message.contains(expected), "{message}");
        assert!(!message.contains("model-controlled-sentinel"));
    }
}

#[test]
fn stages_pack_review_accepts_complete_arrays_without_closing_fence() {
    use FindingSource::*;
    let count = |source, prefix: &str, payload: &str| {
        parse_findings(
            &format!("{prefix}```json\n{payload}\n"),
            source,
            false,
            false,
        )
        .map(|findings| findings.len())
        .map_err(|error| error.to_string())
    };
    let lenses = wrapper("");
    assert_eq!(
        [
            count(Guidelines, "", "[]"),
            count(Guidelines, "", &row("src/example.ts", "guidelines", "bug")),
            count(Correctness, &lenses, "[]"),
            count(
                Correctness,
                &lenses,
                &row("src/example.ts", "correctness", "bug")
            ),
        ],
        [Ok(0), Ok(1), Ok(0), Ok(1)],
    );
}

#[tokio::test]
async fn stages_pack_review_specific_repair_and_failure_accounting() {
    use revu_core::types::{AttemptOutcome, AttemptPurpose, EffectiveProfile, Reviewer};
    use revu_engine::{
        runner::contracts::RunUsage,
        stages::review::{
            PlannedReviewTask, PlannedReviews, ReviewConfig, ReviewRunOptions,
            run_configured_reviews,
        },
    };
    let (_, input, _) = fixture();
    let chunk = chunk(input.clone());
    let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["guidelines"],"samples":{"correctness":1,"guidelines":1,"security":1},"chunk_max_files":1,"chunk_max_lines":100,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let good: Value =
        serde_json::from_str::<Vec<Value>>(&row("src/example.ts", "guidelines", "bug"))
            .unwrap()
            .remove(0);
    let mut bad_source = good.clone();
    bad_source["source"] = json!("correctness");
    let mut bad_line = good.clone();
    bad_line["line"] = json!(0);
    let mut repaired = good.clone();
    repaired["id"] = json!("d247d7da-a690-4446-a599-d9e61c83ddcc");
    repaired["title"] = json!("Repaired finding");
    let reply = |rows: Value| {
        Ok(RunResult {
            text: rows.to_string(),
            meta: RunMeta {
                usage: RunUsage {
                    input: 10,
                    output: 4,
                    cache_read: 3,
                    turns: 1,
                    ..RunUsage::default()
                },
                usage_complete: true,
                usage_details_complete: Some(true),
                cost_reported: Some(0.125),
                session_id: Some("fixture-session".into()),
                ..RunMeta::default()
            },
        })
    };
    for success in [true, false] {
        let plan = PlannedReviews {
            tasks: vec![PlannedReviewTask {
                config: ReviewConfig {
                    reviewer: Reviewer::Guidelines,
                    model: "fixture/reviewer",
                    effort: None,
                    required: true,
                    timeout: None,
                    max_turns: None,
                },
                chunk: std::borrow::Cow::Borrowed(&chunk),
                task_id: "fixture-task".into(),
                task_index: 0,
                chunk_index: 0,
                sample_index: 0,
                skip_reason: None,
                custom_agent: None,
                documentation: None,
                docs_contract: None,
                security_lens: false,
            }],
            sample_plans: BTreeMap::new(),
        };
        let mut runner = FakeRunner::new([
            reply(json!([good, bad_source])),
            reply(if success {
                json!([repaired])
            } else {
                json!([good, bad_line])
            }),
        ]);
        let result = run_configured_reviews(
            plan,
            &mut [&mut runner],
            &ReviewRunOptions {
                input: &input,
                rules: &BTreeMap::new(),
                profile: &profile,
                pack: InputPackContext::default(),
                run_id: Some("fixture-run"),
                cancel: &CancellationToken::new(),
                timeout: Duration::from_secs(1),
                max_parallel: None,
                reused: None,
                build_pack: None,
                on_reviewer_output: None,
            },
        )
        .await;
        let result = if success {
            result.unwrap()
        } else {
            *result.unwrap_err().partial
        };
        runner.assert_consumed();
        assert_eq!(runner.calls.len(), 2);
        assert!(
            runner.calls[1]
                .prompt
                .contains("finding[1].source: must match reviewer source guidelines")
        );
        assert_eq!(runner.calls[0].cache_key, runner.calls[1].cache_key);
        assert_eq!(result.attempts, 2);
        assert_eq!(result.task_counts.planned, 1);
        assert_eq!(result.task_counts.completed, 1);
        assert_eq!(result.task_counts.successful, u64::from(success));
        assert_eq!(result.task_counts.failed, u64::from(!success));
        assert_eq!(result.complete, success);
        assert_eq!(result.usage.input, 20);
        assert_eq!(result.usage.output, 8);
        assert_eq!(result.usage.cache_read, 6);
        assert_eq!(result.usage.turns, 2);
        assert!(result.usage_complete);
        assert_eq!(result.cost_reported, Some(0.25));
        assert_eq!(result.reviewer_instances.len(), 1);
        let instance = &result.reviewer_instances[0];
        assert_eq!(instance.usage.as_ref(), Some(&result.usage));
        assert_eq!(instance.cached_input_tokens, Some(6));
        let attempts = instance
            .provenance
            .as_ref()
            .unwrap()
            .attempts
            .as_ref()
            .unwrap();
        assert_eq!(attempts.len(), 2);
        for (i, attempt) in attempts.iter().enumerate() {
            assert_eq!(attempt.ordinal, i as u64 + 1);
            assert_eq!(
                attempt.purpose,
                if i == 0 {
                    AttemptPurpose::Initial
                } else {
                    AttemptPurpose::FormatRepair
                }
            );
            assert_eq!(
                attempt.outcome,
                if i == 1 && success {
                    AttemptOutcome::Success
                } else {
                    AttemptOutcome::InvalidResponse
                }
            );
            assert_eq!(attempt.usage.as_ref().unwrap().input, 10);
            assert_eq!(attempt.cost_reported, Some(0.125));
            assert_eq!(attempt.usage_complete, Some(true));
        }
        assert_eq!(result.observations.len(), 1);
        let observation = &result.observations[0];
        assert!(observation.attempted);
        assert_eq!(observation.successful, success);
        if success {
            assert_eq!(result.findings.len(), 1);
            assert_eq!(result.findings[0].title, "Repaired finding");
            assert_eq!(observation.raw_findings.len(), 1);
            assert_eq!(
                observation.raw_findings[0].id,
                repaired["id"].as_str().unwrap()
            );
            assert_eq!(
                observation.raw_findings[0].source,
                FindingSource::Guidelines
            );
            assert_eq!(observation.diagnostic, None);
        } else {
            assert!(result.findings.is_empty());
            assert!(observation.raw_findings.is_empty());
            assert_eq!(
                observation.diagnostic.as_deref(),
                Some("finding[1].line: expected positive integer")
            );
        }
    }
}

#[tokio::test]
async fn stages_pack_review_rejects_unsafe_paths_and_repairs_once() {
    let (_, input, _) = fixture();
    let chunk = chunk(input);
    for path in [
        "../outside",
        "..\\outside",
        "/tmp/file",
        "C:relative",
        "C:/absolute",
        "\\\\server\\share",
        "~/outside",
    ] {
        assert!(
            parse_findings(
                &row(path, "guidelines", "bug"),
                FindingSource::Guidelines,
                false,
                false
            )
            .is_err()
        );
    }
    let mut runner = FakeRunner::new([
        FakeRunner::text(row("C:relative", "guidelines", "bug")),
        FakeRunner::text(row("src/example.ts", "guidelines", "bug")),
    ]);
    let cancel = CancellationToken::new();
    let options = || ReviewExecution {
        chunk: &chunk,
        source: FindingSource::Guidelines,
        model: "guidelines/model",
        variant: Some("low"),
        timeout: Duration::from_secs(1),
        max_turns: Some(3),
        tool_budget: Some(1),
        cache_key: None,
        allow_missing_ids: false,
        security_lens: false,
        cancel: &cancel,
        on_output: None,
    };
    let result = run_review_task(&mut runner, options(), "review pack").await;
    assert!(result.complete);
    assert_eq!(result.findings[0].file, "src/example.ts");
    assert!(matches!(
        result.attempts[0].outcome,
        ReviewAttemptOutcome::InvalidResponse
    ));
    assert_eq!(runner.calls.len(), 2);
    assert!(
        runner.calls[1]
            .prompt
            .contains("file must be repo-relative")
    );
    let mut twice = FakeRunner::new([FakeRunner::text("wrong"), FakeRunner::text("still wrong")]);
    let failed = run_review_task(&mut twice, options(), "review pack").await;
    assert!(!failed.complete);
    assert!(failed.findings.is_empty());
    assert_eq!(failed.attempts.len(), 2);
    assert!(failed.diagnostic.is_some());
}

#[tokio::test]
async fn stages_pack_review_security_lens_capped_finalizer_is_not_repaired() {
    let (_, input, _) = fixture();
    let chunk = chunk(input);
    let text = format!(
        "{}```json\n{}\n```",
        wrapper("security: checked, d247d7da-a690-4446-a599-d9e61c83ddcb\n"),
        row("src/example.ts", "correctness", "security")
    );
    assert!(parse_findings(&text, FindingSource::Correctness, false, true).is_ok());
    assert!(parse_findings(&text, FindingSource::Correctness, false, false).is_err());
    let mut runner = FakeRunner::new([Ok(RunResult {
        text,
        meta: RunMeta {
            limit: Some(RunLimit::Cap),
            cost_reported: Some(0.4),
            ..RunMeta::default()
        },
    })]);
    let cancel = CancellationToken::new();
    let result = run_review_task(
        &mut runner,
        ReviewExecution {
            chunk: &chunk,
            source: FindingSource::Correctness,
            model: "review/test",
            variant: Some("high"),
            timeout: Duration::from_secs(2),
            max_turns: None,
            tool_budget: None,
            cache_key: None,
            allow_missing_ids: false,
            security_lens: true,
            cancel: &cancel,
            on_output: None,
        },
        "pack",
    )
    .await;
    assert!(result.complete);
    assert_eq!(result.findings[0].source, FindingSource::Security);
    assert_eq!(result.attempts.len(), 1);
    let attempt = result.attempts[0].provenance();
    assert_eq!(attempt.cost_reported, Some(0.4));
    assert_eq!(runner.calls[0].agent, "reviewer");
    assert_eq!(runner.calls[0].variant.as_deref(), Some("high"));
}

#[test]
fn stages_pack_review_delta_indexes_disjoint_hunks_and_keeps_input_order() {
    let make = |line| DiffHunk {
        file: "src/example.ts".into(),
        text: format!("@@ -0,0 +{line} @@\n+change"),
        new_start: line,
        new_lines: 1,
        added_lines: vec![line],
    };
    let delta: Vec<_> = (1..=20_000).step_by(2).map(make).collect();
    let mut scoped: Vec<_> = delta.iter().rev().cloned().collect();
    scoped.insert(1, make(20_000));
    let ranges = [FixLocation {
        new_path: "src/example.ts",
        next_start: 1,
        next_end: 20_000,
    }];
    let out = classify_scoped_delta_hunks(&scoped, &delta, &ranges, &BTreeSet::new());
    assert_eq!(out.classes.len(), scoped.len());
    assert!(!out.light_override(1));
    assert!(
        out.classes
            .iter()
            .enumerate()
            .all(|(i, class)| i == 1 || *class == DeltaClass::FixLocal)
    );
}

#[test]
fn stages_pack_review_delta_needs_verified_bounded_overlap() {
    let (_, input, _) = fixture();
    let fixes = [FixLocation {
        new_path: "src/example.ts",
        next_start: 1,
        next_end: 1,
    }];
    assert_eq!(
        classify_delta_hunks(&input.hunks, &fixes).classes,
        [DeltaClass::FixLocal]
    );
    let unknown = BTreeSet::from(["src/example.ts".into()]);
    assert!(
        !classify_scoped_delta_hunks(&input.hunks, &input.hunks, &fixes, &unknown)
            .light_override(0)
    );
    assert!(
        !classify_scoped_delta_hunks(&input.hunks, &[], &fixes, &BTreeSet::new()).light_override(0)
    );
    assert!(!classify_delta_hunks(&input.hunks, &fixes).light_override(1));
    let oversized = DiffHunk {
        new_lines: 21,
        text: format!("@@ -0,0 +1,21 @@\n{}", "+row\n".repeat(21)),
        ..input.hunks[0].clone()
    };
    assert!(
        !classify_delta_hunks(
            &[oversized],
            &[FixLocation {
                next_end: 40,
                ..fixes[0]
            }]
        )
        .light_override(0)
    );
}
