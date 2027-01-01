//! Offline replay against captures from the pinned TypeScript CLI.

use std::{
    ffi::OsStr,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use revu_core::{
    config::parse_config,
    test_support::{ChildLimits, TestChild, TestContext},
};
use revu_engine::{
    ask::service::{AskOptions, ask_with_runner},
    output::protocol::MAX_OUTPUT_EVENT_BYTES,
    runner::{
        admission::{AdmissionError, AdmissionGuards, AdmittedRunner},
        contracts::{Billing, BoxFuture, RunFailure, RunOptions, RunResult, Runner},
        routing::RouteError,
    },
    state::StateDb,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Scenario {
    name: String,
    scenario: String,
    format: String,
    model: String,
    response: Option<String>,
    requests: usize,
    exit: i32,
}

fn parity() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull/ask_offline")
}

fn replay(names: &[&str]) {
    let vectors: Vec<Scenario> = serde_json::from_str(include_str!(
        "../../../../parity/pull/ask_offline/scenarios.json"
    ))
    .unwrap();
    let captures: Value =
        serde_json::from_str(include_str!("../golden/ask_offline/captures.json")).unwrap();
    for name in names {
        let spec = vectors.iter().find(|item| item.name == *name).unwrap();
        run(spec, &captures[name]);
    }
}

#[test]
fn ask_offline_empty_question() {
    let _slot = super::fixture_slot();
    crate::golden_harness::run_pull_case("ask_offline_empty_question").unwrap();
}

#[test]
fn ask_offline_router_and_question_limits() {
    replay(&["invalid", "nonpositive", "empty", "whitespace", "too-long"]);
}

#[test]
fn ask_offline_runner_request_model_precedence_and_output_modes() {
    replay(&["text", "json", "stream"]);
}

#[test]
fn ask_offline_invalid_responses_and_truncated_comparison() {
    replay(&[
        "invalid-json",
        "bad-answer",
        "bad-citations",
        "unknown-response-key",
        "wide",
    ]);
}

#[test]
fn ask_offline_citation_path_quote_and_read_budgets() {
    replay(&["bounds", "bytes"]);
}

#[test]
fn ask_offline_rejected_citation_reads_and_canonical_path_controls() {
    let sandbox = TestContext::new().unwrap();
    let candidates = json!([
        {"path":"control-alias", "line":1},
        {"path":"..\\source.txt", "line":1},
        {"path":"bytes-0", "line":2},
        {"path":"bytes-1", "line":1, "quote":"not present"},
        {"path":"bytes-2", "line":2},
        {"path":"bytes-3", "line":2},
        {"path":"bytes-0", "line":1},
        {"path":"bytes-4", "line":1}
    ]);
    let spec = Scenario {
        name: "citation-safety".into(),
        scenario: "citation-safety".into(),
        format: "json".into(),
        model: "configured".into(),
        response: Some(json!({"answer":"evidence", "citations":candidates}).to_string()),
        requests: 1,
        exit: 0,
    };
    let (output, requests, _child) = exchange(&spec, &sandbox);
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert_eq!(requests.len(), 1);
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    // The four rejected first reads exhausted the budget; only the cached file
    // can be cited now. The canonical control-bearing target must never escape.
    assert_eq!(answer["citations"], json!([{"path":"bytes-0", "line":1}]));
    assert_eq!(answer["dropped_citations"], 7);
}

#[test]
fn ask_offline_git_comparison_input_limit() {
    let sandbox = TestContext::new().unwrap();
    let spec = Scenario {
        name: "raw-limit".into(),
        scenario: "raw-limit".into(),
        format: "json".into(),
        model: "configured".into(),
        response: Some(r#"{"answer":"bounded comparison"}"#.into()),
        requests: 1,
        exit: 0,
    };
    let (output, requests, _child) = exchange(&spec, &sandbox);
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert_eq!(requests.len(), 1);
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(answer["limitations"], json!(["comparison truncated"]));
    let comparison = requests[0]["messages"][1]["content"]
        .as_str()
        .unwrap()
        .split_once("# Comparison")
        .unwrap()
        .1;
    assert!(comparison.len() + "# Comparison".len() <= 200_000);
    assert!(comparison.contains("- huge.txt"));
    assert!(comparison.contains("Git comparison output exceeded the input limit"));
    assert!(!comparison.contains("oversized Git comparison input"));
    assert!(!comparison.contains("pinned evidence"));
}

fn bounded_response(name: &str) -> Option<String> {
    let input: Value = serde_json::from_str(include_str!(
        "../../../../parity/pull/ask_offline/bounds.json"
    ))
    .unwrap();
    let mut vector = input.get(name)?.clone();
    if let Some(answer) = vector["answer"].as_object() {
        let text = answer["repeat"]
            .as_str()
            .unwrap()
            .repeat(answer["count"].as_u64().unwrap() as usize)
            + answer["suffix"].as_str().unwrap();
        vector["answer"] = json!(text);
    }
    let mut response = vector.to_string();
    for n in [19, 20, 21] {
        let path = format!("{}deep{}", "./".repeat(509), "x".repeat(n - 18));
        response = response.replace(&format!("<deep{n}>"), &path);
    }
    for n in 499..=501 {
        response = response.replace(&format!("<emoji{n}>"), &"😀".repeat(n));
    }
    Some(response)
}

#[test]
fn ask_offline_cancellation_and_finalization_receipts() {
    replay(&["abort", "receipt", "cleanup"]);
}

#[test]
fn ask_offline_abort_preserves_incomplete_prior_usage() {
    let sandbox = TestContext::new().unwrap();
    let spec = Scenario {
        name: "abort-incomplete".into(),
        scenario: "abort-incomplete".into(),
        format: "json".into(),
        model: "configured".into(),
        response: None,
        requests: 2,
        exit: 130,
    };
    let (output, requests, child) = exchange(&spec, &sandbox);
    assert_eq!(output.status.code(), Some(130));
    assert_eq!(requests.len(), 2);
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(answer["status"], "aborted");
    assert_eq!(answer["usage"]["turns"], 1);
    assert_eq!(answer["usage"]["input"], 8);
    assert_eq!(answer["usage_detail_complete"], false);
    assert_eq!(answer["cost_complete"], false);
    let db = StateDb::open(child.root().join("state.db")).unwrap();
    let row = db
        .get_run(answer["run_id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(row.status, "aborted");
    assert_eq!(row.metrics.cost_complete, Some(false));
}

#[test]
fn ask_offline_cost_refusal_unavailable_input_and_timeout() {
    replay(&["cost", "unavailable", "timeout"]);
}

#[test]
fn ask_offline_metered_fallback_obeys_cost_guard() {
    use std::os::unix::fs::DirBuilderExt;

    use revu_engine::state::{
        db::transactions::{FinishRun, RunMetrics, RunStatus},
        subscription::{Classification, SubscriptionCoordinator, unix_ms},
    };
    use tokio_util::sync::CancellationToken;

    let sandbox = TestContext::new().unwrap();
    let env = setup_fixture(&sandbox);
    let models = "fixture/ask";
    let mut db = StateDb::open(&sandbox.state).unwrap();
    db.start_ask_run("paid-ask", "owner/repo", 7, models)
        .unwrap();
    db.finish_run(
        "paid-ask",
        FinishRun {
            status: RunStatus::Completed,
            metrics: RunMetrics {
                cost_usd: Some(0.75),
                cost_complete: Some(true),
                ..RunMetrics::default()
            },
            ..FinishRun::default()
        },
    )
    .unwrap();
    assert_eq!(
        db.estimated_ask_cost("owner/repo", models).unwrap(),
        Some(0.75)
    );
    drop(db);

    let auth_context = TestContext::new_private_ancestors().unwrap();
    let auth_dir = auth_context.home.join("auth-owner");
    fs::DirBuilder::new().mode(0o700).create(&auth_dir).unwrap();
    let auth_file = auth_dir.join("codex.json");
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let config = parse_config(
        &format!(
            r#"
[models]
ask = "fixture/ask"
[review]
max_cost_usd = 0.50
[engine]
task_timeout_ms = 1500
[engine.direct.models]
"fixture/ask" = "codex"
[engine.direct.fallback]
codex = "api"
[engine.direct.endpoints.codex]
transport = "openai-codex"
auth_file = {:?}
[engine.direct.endpoints.codex.model_map]
"fixture/ask" = "gpt-5.1-codex-mini"
[engine.direct.endpoints.api]
transport = "openai-compatible"
base_url = "http://{}/v1"
"#,
            auth_file,
            listener.local_addr().unwrap()
        ),
        Some(&sandbox.home),
        &sandbox.repo,
    )
    .unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let cancel = CancellationToken::new();
    let coordinator = SubscriptionCoordinator::new(&auth_file, 2).unwrap();
    let now = unix_ms();
    let outcome = runtime.block_on(async {
        let mut lease = coordinator.admit(Duration::ZERO, &cancel).await.unwrap();
        let known = lease
            .observe_exhaustion(Classification::Known, None, now, Duration::ZERO, &cancel)
            .await
            .unwrap();
        lease.release().unwrap();
        assert_eq!(
            coordinator
                .cooldown(unix_ms(), Duration::ZERO, &cancel)
                .await,
            Ok(Some(known))
        );
        ask_with_runner(
            AskOptions {
                number: 7,
                question: "What changed?",
                config: &config,
                model_overrides: &Default::default(),
                cwd: &sandbox.repo,
                home: Some(&sandbox.home),
                tmp: &sandbox.root().join("tmp"),
                env: &env,
                cancel: &cancel,
                diagnostic: &|error| panic!("{error}"),
            },
            None,
        )
        .await
    });
    assert_eq!(outcome.result.exit_code, 2, "{:?}", outcome.result.message);
    assert!(outcome.result.message.unwrap().contains("$0.75"));
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    let db = StateDb::open(&sandbox.state).unwrap();
    let row = db.get_run(&outcome.run_id.unwrap()).unwrap().unwrap();
    assert_eq!(row.status, "refused");
    assert_eq!(row.metrics.completed, Some(0));
    assert!(row.metrics.stage_attempts_json.is_none());
}

#[test]
fn ask_offline_runner_limits_and_predispatch_refusal() {
    use tokio_util::sync::CancellationToken;

    use revu_engine::runner::contracts::{RunError, RunMeta, RunUsage};
    use revu_tui::actions::ask_lines;

    struct BoundedRunner(Option<RunMeta>);
    impl Runner for BoundedRunner {
        fn freeze_routes(&mut self, models: &[&str]) -> Result<(), RouteError> {
            assert_eq!(models, ["fixture/check"]);
            Ok(())
        }
        fn signature(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn billing_for_model(&self, _: &str) -> Option<Billing> {
            Some(Billing::Api)
        }
        fn run<'a>(
            &'a mut self,
            options: RunOptions<'a>,
        ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
            assert_eq!(options.timeout, Duration::from_millis(1_731));
            assert_eq!(options.max_turns, Some(20));
            assert_eq!(options.agent, "ask");
            assert!(options.write_scope.is_none());
            assert!(options.prompt.contains(&"😀".repeat(2_000)));
            Box::pin(async {
                if let Some(meta) = self.0.take() {
                    return Err(RunFailure {
                        kind: RunError::Aborted,
                        meta: Box::new(meta),
                    });
                }
                Ok(RunResult {
                    text: r#"{"answer":"verified limits"}"#.into(),
                    meta: Default::default(),
                })
            })
        }
    }

    let sandbox = TestContext::new().unwrap();
    let env = setup_fixture(&sandbox);
    let question = "😀".repeat(2_000);
    let config = parse_config(
        "[models]\nask = 'fixture/check'\n[engine]\ntask_timeout_ms = 1731\n",
        None,
        &sandbox.repo,
    )
    .unwrap();
    let cancel = CancellationToken::new();
    let overrides = Default::default();
    let tmp = sandbox.root().join("tmp");
    let options = || AskOptions {
        number: 7,
        question: &question,
        config: &config,
        model_overrides: &overrides,
        cwd: &sandbox.repo,
        home: Some(sandbox.root()),
        tmp: &tmp,
        env: &env,
        cancel: &cancel,
        diagnostic: &|error| panic!("{error}"),
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let result = runtime.block_on(ask_with_runner(options(), Some(&mut BoundedRunner(None))));
    assert_eq!(result.result.answer, "verified limits");
    assert_eq!(result.result.exit_code, 0);
    assert!(result.usage_complete);

    for (usage, expected) in [
        (RunUsage::default(), "usage: unavailable"),
        (
            RunUsage {
                input: 10,
                output: 20,
                ..Default::default()
            },
            "usage: unavailable; partial measured subtotals: prompt 10 completion 20",
        ),
    ] {
        let mut runner = BoundedRunner(Some(RunMeta {
            usage,
            usage_complete: false,
            usage_details_complete: Some(false),
            ..Default::default()
        }));
        let result = runtime.block_on(ask_with_runner(options(), Some(&mut runner)));
        assert_eq!(result.result.exit_code, 130);
        assert!(!result.usage_complete);
        let rows = ask_lines(&result.result, result.usage_complete);
        assert_eq!(
            rows.iter()
                .find(|row| row.text.starts_with("usage:"))
                .unwrap()
                .text,
            expected
        );
        assert!(
            serde_json::to_value(&result.result)
                .unwrap()
                .get("usage_complete")
                .is_none()
        );
    }
    let refuse = || Err(AdmissionError::Once);
    let mut refused = AdmittedRunner::new(
        BoundedRunner(None),
        AdmissionGuards {
            once: Some(&refuse),
            on_dispatch: Some(&|| panic!("refused Ask dispatched")),
            ..AdmissionGuards::default()
        },
    );
    let result = runtime.block_on(ask_with_runner(options(), Some(&mut refused)));
    assert_eq!(result.result.exit_code, 2);
    assert_eq!(
        result.result.message.as_deref(),
        Some("Model execution admission failed")
    );
    assert_eq!(result.result.repo, None);
    assert!(result.result.base_sha.is_some() && result.result.head_sha.is_some());
    assert_eq!(result.result.usage, Default::default());
    assert!(result.usage_complete);
    let rows = ask_lines(&result.result, result.usage_complete);
    assert_eq!(
        rows.iter()
            .find(|row| row.text.starts_with("usage:"))
            .unwrap()
            .text,
        "usage: in 0 cache 0/0 out 0 reasoning 0 turns 0"
    );
    assert!(result.result.cost_complete);
    assert_eq!(result.result.cost_usd, 0.0);
    let db = StateDb::open(&sandbox.state).unwrap();
    let row = db.get_run(&result.run_id.unwrap()).unwrap().unwrap();
    assert_eq!(row.status, "refused");
    assert_eq!(row.metrics.completed, Some(0));
    assert_eq!(row.metrics.tokens_input, Some(0));
    assert_eq!(row.metrics.cost_complete, Some(true));
    assert!(row.metrics.stage_attempts_json.is_none());
}

fn setup_fixture(sandbox: &TestContext) -> revu_core::child_env::ChildEnv {
    let _slot = super::fixture_slot();
    let scripts = parity();
    let fixture = scripts.join("fixture.sh");
    let support = scripts.join("../support");
    let output = sandbox
        .spawn_in(
            "/bin/sh",
            &[
                fixture.as_os_str(),
                support.as_os_str(),
                sandbox.repo.as_os_str(),
                sandbox.root().as_os_str(),
            ],
            ChildLimits {
                timeout: Duration::from_secs(45),
                ..ChildLimits::default()
            },
            &sandbox.repo,
        )
        .unwrap()
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    [
        (
            "PATH".into(),
            format!("{}:/usr/bin:/bin", sandbox.root().join("bin").display()).into(),
        ),
        ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
        ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
        ("GIT_ALLOW_PROTOCOL".into(), "".into()),
        ("PULL_FIXTURE".into(), sandbox.root().as_os_str().into()),
        ("REVU_STATE_PATH".into(), sandbox.state.as_os_str().into()),
    ]
    .into_iter()
    .collect()
}

fn exchange<'a>(
    spec: &Scenario,
    sandbox: &'a TestContext,
) -> (std::process::Output, Vec<Value>, TestChild<'a>) {
    let _slot = super::fixture_slot();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    let parity = parity();
    let launcher = parity.join("run.sh");
    let args = [
        launcher.as_os_str(),
        parity.as_os_str(),
        OsStr::new(&port),
        OsStr::new(&spec.format),
        OsStr::new(&spec.scenario),
        OsStr::new(&spec.model),
        OsStr::new(env!("CARGO_BIN_EXE_revu")),
    ];
    let mut child = sandbox
        .spawn_in(
            "/bin/sh",
            &args,
            ChildLimits {
                timeout: Duration::from_secs(45),
                ..ChildLimits::default()
            },
            &sandbox.repo,
        )
        .unwrap();
    let response = bounded_response(&spec.name);
    let answer = spec.response.as_deref().or(response.as_deref());
    let requests = thread::scope(|scope| {
        let (done, stop) = std::sync::mpsc::channel();
        let pid = child.id();
        let state_root = child.root().to_owned();
        let repo = &sandbox.repo;
        let model = scope.spawn(move || {
            record(
                listener,
                answer,
                &spec.scenario,
                stop,
                pid,
                &state_root,
                repo,
            )
        });
        let output = child.wait_output();
        let _ = done.send(());
        (output.unwrap(), model.join().unwrap())
    });
    let (output, requests) = requests;
    (output, requests, child)
}

fn run(spec: &Scenario, capture: &Value) {
    let sandbox = TestContext::new().unwrap();
    let (output, requests, child) = exchange(spec, &sandbox);
    let home = child.root();
    let name = &spec.name;
    assert_eq!(
        output.status.code(),
        Some(spec.exit),
        "{name}: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(requests.len(), spec.requests, "{name}");
    let meta: Value = serde_json::from_slice(&fs::read(home.join("pr.json")).unwrap()).unwrap();
    let normalize = |text: &str| {
        text.replace(&*sandbox.repo.to_string_lossy(), "<repo>")
            .replace(meta["baseRefOid"].as_str().unwrap(), "<base>")
            .replace(meta["headRefOid"].as_str().unwrap(), "<head>")
            .replace(
                "SQLite failure: fixture completion receipt failure",
                "fixture completion receipt failure",
            )
    };
    let mut stdout = normalize(&String::from_utf8(output.stdout).unwrap());
    let mut id = None;
    if spec.format != "text" && !stdout.is_empty() {
        let value: Value = serde_json::from_str(&stdout).unwrap();
        if spec.format == "stream-json" {
            assert_eq!(stdout.lines().count(), 1, "{name}");
            assert_eq!(value["type"], "ask.completed", "{name}");
            assert!(stdout.trim_end_matches('\n').len() <= MAX_OUTPUT_EVENT_BYTES);
            let stamp = value["ts"].as_str().unwrap();
            assert!(chrono::DateTime::parse_from_rfc3339(stamp).is_ok());
            stdout = stdout.replace(stamp, "<timestamp>");
        }
        if let Some(run_id) = value["run_id"].as_str().filter(|id| *id != "ask") {
            id = Some(run_id.to_owned());
            assert_eq!(run_id.len(), 36);
            stdout = stdout.replace(run_id, "<run-id>");
        }
    }
    assert_eq!(stdout, capture["stdout"].as_str().unwrap(), "{name}");
    assert_eq!(
        normalize(&String::from_utf8(output.stderr).unwrap()),
        capture["stderr"].as_str().unwrap(),
        "{name}"
    );
    let reads = fs::read_to_string(home.join("reads")).unwrap_or_default();
    // TypeScript delegates checkout to gh; Rust uses the shared exact-object Git path.
    assert_eq!(
        reads,
        capture["reads"]
            .as_str()
            .unwrap()
            .replace("pr checkout\n", ""),
        "{name}"
    );
    assert!(!home.join("unexpected").exists(), "{name}");
    let worktrees = fs::read_to_string(home.join("worktrees")).unwrap_or_default();
    assert_eq!(
        worktrees.matches("worktree add").count(),
        usize::from(reads.contains("pr view") && spec.scenario != "unavailable"),
        "{name} unexpected worktree activity"
    );
    assert_eq!(
        fs::read_to_string(sandbox.repo.join("source.txt")).unwrap(),
        "dirty caller contents\n"
    );
    if spec.scenario != "cleanup" {
        assert_eq!(
            String::from_utf8(
                sandbox
                    .git(&["worktree", "list", "--porcelain"])
                    .unwrap()
                    .stdout
            )
            .unwrap()
            .matches("worktree ")
            .count(),
            1
        );
    }
    let state_path = home.join("state.db");
    if capture["receipt"].is_null() {
        assert!(!state_path.exists(), "{name} should not open state");
    } else {
        let state = StateDb::open(state_path).unwrap();
        let id = id.unwrap_or_else(|| {
            state
                .connection()
                .query_row(
                    "SELECT id FROM runs WHERE mode = 'ask' ORDER BY started_at DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap()
        });
        let row = serde_json::to_value(state.get_run(&id).unwrap().unwrap()).unwrap();
        for (key, expected) in capture["receipt"].as_object().unwrap() {
            if key == "cost_complete" {
                assert_eq!(
                    row[key].as_bool().map(i64::from),
                    expected.as_i64(),
                    "{name} receipt {key}"
                );
            } else if expected.is_number() {
                assert_eq!(row[key].as_f64(), expected.as_f64(), "{name} receipt {key}");
            } else if key.ends_with("_json") && !expected.is_null() {
                let decoded: Value = serde_json::from_str(row[key].as_str().unwrap()).unwrap();
                let mut expected = expected.clone();
                // The timeout scenario's exploration and finalization bodies both include the fixture path.
                let estimated_input = || {
                    requests
                        .iter()
                        .map(|request| request.to_string().len().div_ceil(3))
                        .sum::<usize>()
                };
                if let Some(input) = expected.pointer_mut("/0/usage_gaps/estimated_input_tokens")
                    && input.as_str() == Some("<request-input-token-sum>")
                {
                    *input = json!(estimated_input());
                }
                if let Some(estimate) = expected.pointer_mut("/api/cost_estimated_usd")
                    && estimate.as_str() == Some("<request-sum-estimated-usd>")
                {
                    // Use the loopback fixture's $2 input and $4 output per million tokens.
                    let input = estimated_input();
                    let output = capture["receipt"]["stage_attempts_json"][0]["usage_gaps"]
                        ["estimated_output_tokens"]
                        .as_u64()
                        .unwrap();
                    *estimate = json!((input as f64 * 2.0 + output as f64 * 4.0) / 1_000_000.0);
                }
                assert_eq!(decoded, expected, "{name} receipt {key}");
            } else {
                assert_eq!(&row[key], expected, "{name} receipt {key}");
            }
        }
        let mutations: i64 = state
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM prs WHERE repo = 'owner/repo'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(mutations, 0, "{name} changed PR continuity");
    }
    for (actual, expected) in requests.iter().zip(capture["requests"].as_array().unwrap()) {
        assert_eq!(actual["model"], expected["model"], "{name}");
        assert_eq!(
            actual["messages"][0], expected["messages"][0],
            "{name} system prompt"
        );
        assert_eq!(
            normalize(actual["messages"][1]["content"].as_str().unwrap()),
            expected["messages"][1]["content"].as_str().unwrap(),
            "{name} user prompt"
        );
        assert_eq!(
            actual["tools"], expected["tools"],
            "{name} tool definitions"
        );
    }
}

fn record(
    listener: TcpListener,
    answer: Option<&str>,
    scenario: &str,
    stop: std::sync::mpsc::Receiver<()>,
    pid: u32,
    state_root: &Path,
    repo: &Path,
) -> Vec<Value> {
    let mut requests = Vec::new();
    let mut held = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if stop.try_recv().is_ok() || Instant::now() > deadline {
                    break;
                }
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            Err(error) => panic!("fixture accept: {error}"),
        };
        // A pooled HTTP client may open an idle speculative TCP connection.
        // Count only complete requests, and bound the wait for the first byte.
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => continue,
            Err(error)
                if line.is_empty()
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
            {
                continue;
            }
            Err(error) => panic!("fixture request line: {error}"),
            Ok(_) => (),
        }
        reader
            .get_mut()
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        assert!(
            line.starts_with("POST /v1/chat/completions HTTP/1."),
            "{line}"
        );
        let mut size = None;
        loop {
            line.clear();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            if line == "\r\n" {
                break;
            }
            if let Some((key, value)) = line.split_once(':')
                && key.eq_ignore_ascii_case("content-length")
            {
                size = Some(value.trim().parse::<usize>().unwrap());
            }
        }
        let size = size.unwrap();
        assert!(size < 512 * 1024);
        let mut body = vec![0; size];
        reader.read_exact(&mut body).unwrap();
        requests.push(serde_json::from_slice(&body).unwrap());
        if scenario == "timeout" {
            if requests.len() == 1 {
                // Keep the timed-out socket alive while the runner attempts finalization.
                held.push(stream);
            } else {
                write!(
                    stream,
                    "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
            }
            continue;
        }
        let abort = matches!(scenario, "abort" | "abort-incomplete");
        if abort && requests.len() == 2 {
            let sent = std::process::Command::new("/bin/kill")
                .args(["-INT", &pid.to_string()])
                .status()
                .unwrap();
            assert!(sent.success());
            held.push(stream);
            continue;
        }
        if scenario == "receipt" {
            let db = StateDb::open(state_root.join("state.db")).unwrap();
            db.connection().execute_batch("CREATE TRIGGER deny_ask_completed BEFORE UPDATE ON runs WHEN new.status='completed' BEGIN SELECT RAISE(ABORT, 'fixture completion receipt failure'); END;").unwrap();
        }
        if scenario == "cleanup" {
            fs::remove_dir_all(repo.join(".git")).unwrap();
        }
        let choice = if abort {
            json!({"message":{"content":null,"tool_calls":[{"id":"read","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"source.txt\"}"}}]},"finish_reason":"tool_calls"})
        } else {
            json!({"message":{"content":answer.unwrap_or("unexpected model dispatch")},"finish_reason":"stop"})
        };
        let mut response = json!({"choices": [choice], "usage": {"prompt_tokens": 10, "completion_tokens": 4, "prompt_tokens_details": {"cached_tokens": 2}, "completion_tokens_details": {"reasoning_tokens": 1}}});
        if scenario == "abort-incomplete" {
            // A received tool-call turn lacks completion usage; no retry occurs.
            response["usage"]
                .as_object_mut()
                .unwrap()
                .remove("completion_tokens");
        }
        let response = response.to_string();
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
    }
    requests
}
