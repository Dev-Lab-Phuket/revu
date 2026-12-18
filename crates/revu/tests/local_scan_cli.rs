use std::{
    ffi::OsStr,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    process::Output,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

use revu_core::test_support::{ChildLimits, TEST_WATCHDOG, TestContext};
use revu_engine::state::{StateDb, db::scan::ScanFindingStatus};
use serde_json::{Value, json};

const SETUP: &str = include_str!("../../../parity/local/shared/fixture.sh");
const CONFIG: &str = include_str!("../../../parity/local/shared/base.toml");
const EMPTY_REPLY: &str = include_str!("../../../parity/local/shared/model-response.json");
const REPO: &str = "fixture/local-review";

fn setup() -> TestContext {
    let ctx = TestContext::new().unwrap();
    let result = ctx
        .spawn_in(
            "/bin/sh",
            &[OsStr::new("-c"), OsStr::new(SETUP)],
            ChildLimits::default(),
            &ctx.repo,
        )
        .unwrap()
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    ctx
}

// Keep the reviewed model finding separate from the reference's test-gap heuristic.
fn commit_named_tests(ctx: &TestContext) {
    fs::write(ctx.repo.join("sample.test.ts"), "// fixture coverage\n").unwrap();
    ctx.git(&["add", "sample.test.ts"]).unwrap();
    ctx.git(&[
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-qm",
        "fixture coverage",
        "--only",
        "--",
        "sample.test.ts",
    ])
    .unwrap();
}

fn cli(ctx: &TestContext, shell: &str, args: &[&str]) -> Output {
    let argv: Vec<_> = [
        "-c",
        shell,
        "scan-fixture",
        env!("CARGO_BIN_EXE_revu"),
        "--config",
        "fixture.toml",
        "scan",
    ]
    .into_iter()
    .chain(args.iter().copied())
    .map(OsStr::new)
    .collect();
    let mut child = ctx
        .spawn_in("/bin/sh", &argv, ChildLimits::default(), &ctx.repo)
        .unwrap();
    child.wait_output().unwrap()
}

fn config(ctx: &TestContext, endpoint: &str, extra: &str) {
    fs::write(
        ctx.repo.join("fixture.toml"),
        format!("{}{extra}", CONFIG.replace("@ENDPOINT@", endpoint)),
    )
    .unwrap();
}

fn offline_server<T>(reply: &str, run: impl FnOnce(&str) -> T) -> (T, Vec<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = stop.clone();
    let reply = reply.to_owned();
    let worker = thread::spawn(move || {
        let mut calls = Vec::new();
        while !stopping.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    socket.set_nonblocking(false).unwrap();
                    socket.set_read_timeout(Some(TEST_WATCHDOG)).unwrap();
                    let mut request = BufReader::new(&mut socket);
                    let mut line = String::new();
                    match request.read_line(&mut line) {
                        Ok(0) => continue,
                        Err(error)
                            if matches!(
                                error.kind(),
                                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                            ) && line.is_empty() =>
                        {
                            continue;
                        }
                        result => {
                            result.unwrap();
                        }
                    }
                    assert!(line.starts_with("POST /v1/chat/completions "), "{line}");
                    let mut size = 0;
                    loop {
                        line.clear();
                        assert!(request.read_line(&mut line).unwrap() > 0);
                        if line.trim().is_empty() {
                            break;
                        }
                        if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                            size = n.trim().parse().unwrap();
                        }
                    }
                    let mut body = vec![0; size];
                    request.read_exact(&mut body).unwrap();
                    calls.push(String::from_utf8(body).unwrap());
                    write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).unwrap();
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(error) => panic!("{error}"),
            }
        }
        calls
    });
    let value = run(&format!("http://{addr}/v1"));
    stop.store(true, Ordering::Relaxed);
    (value, worker.join().unwrap())
}

fn events(output: &Output) -> Vec<Value> {
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn local_scan_committed_head_without_state_or_cache() {
    let ctx = setup();
    fs::write(
        ctx.repo.join("unchanged.ts"),
        "export const committedSentinel = 13;\n",
    )
    .unwrap();
    assert!(ctx.git(&["add", "unchanged.ts"]).unwrap().status.success());
    assert!(
        ctx.git(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "-qm",
            "add unchanged sentinel"
        ])
        .unwrap()
        .status
        .success()
    );
    fs::write(ctx.repo.join("last.ts"), "export const lastCommit = 17;\n").unwrap();
    assert!(ctx.git(&["add", "last.ts"]).unwrap().status.success());
    assert!(
        ctx.git(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "-qm",
            "add recent file"
        ])
        .unwrap()
        .status
        .success()
    );
    fs::write(ctx.repo.join("unchanged.ts"), "stagedSentinel\n").unwrap();
    assert!(ctx.git(&["add", "unchanged.ts"]).unwrap().status.success());
    fs::write(ctx.repo.join("unchanged.ts"), "unstagedSentinel\n").unwrap();
    fs::write(ctx.repo.join("untracked.ts"), "untrackedSentinel\n").unwrap();
    let ((a, b), calls) = offline_server(EMPTY_REPLY, |endpoint| {
        config(
            &ctx,
            endpoint,
            "\n[review]\ngate = 'on'\n\n[decisions]\nbackend = 'laya-http'\n",
        );
        fs::create_dir(ctx.repo.join("decisions")).unwrap();
        fs::write(
            ctx.repo.join("decisions/calibration.json"),
            "not valid calibration",
        )
        .unwrap();
        let shell = r#"export REVU_STATE_PATH=invalid-relative-path; exec "$@""#;
        (
            cli(&ctx, shell, &["--output-format", "stream-json"]),
            cli(&ctx, shell, &["--fresh", "--output-format", "stream-json"]),
        )
    });
    for output in [&a, &b] {
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let events = events(output);
        assert!(events.iter().any(|event| event["type"] == "run.started"
            && event["mode"] == "scan"
            && event["profile"] == "scan"));
        assert_eq!(events.last().unwrap()["type"], "run.completed");
    }
    assert!(!ctx.repo.join("invalid-relative-path").exists());
    let (output, ordinary_calls) = offline_server(EMPTY_REPLY, |endpoint| {
        config(&ctx, endpoint, "");
        cli(
            &ctx,
            r#"export REVU_STATE_PATH="$PWD/unused-state.db"; exec "$@""#,
            &["--output-format", "stream-json"],
        )
    });
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!ordinary_calls.is_empty());
    assert!(!ctx.repo.join("unused-state.db").exists());
    assert!(calls.iter().any(|body| body.contains("committedSentinel")));
    assert!(calls.iter().any(|body| body.contains("lastCommit")));
    for text in [
        "stagedSentinel",
        "unstagedSentinel",
        "untrackedSentinel",
        "gate_decision",
    ] {
        assert!(
            calls.iter().all(|body| !body.contains(text)),
            "unexpected {text}"
        );
    }
}

#[test]
fn local_scan_persist_dispatches_when_scheduling_disabled_and_does_not_write_cache() {
    let ctx = setup();
    let state = StateDb::open(ctx.repo.join("fixture-state.db")).unwrap();
    state.connection().execute(
        "INSERT INTO chunk_results(chunk_key, repo, run_id, created_at, findings_json, usage_json, verified) VALUES ('sentinel', ?1, 'old-run', '2026-01-01T00:00:00.000Z', '[]', '{}', 0)",
        [REPO],
    ).unwrap();
    let ((plain, fresh), calls) = offline_server(EMPTY_REPLY, |endpoint| {
        config(
            &ctx,
            endpoint,
            &format!("\n[[repos]]\npath = {}\nscan = false\n", json!(ctx.repo)),
        );
        let shell = r#"export REVU_STATE_PATH="$PWD/fixture-state.db"; exec "$@""#;
        (
            cli(
                &ctx,
                shell,
                &["--persist", "--output-format", "stream-json"],
            ),
            cli(
                &ctx,
                shell,
                &["--persist", "--fresh", "--output-format", "stream-json"],
            ),
        )
    });
    for output in [&plain, &fresh] {
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let events = events(output);
        let terminal = events.last().unwrap();
        assert_eq!(terminal["type"], "run.completed");
        assert_eq!(terminal["stats"]["cache"]["status"], "off");
    }
    assert!(calls.len() >= 2);
    let counts: (i64, i64, i64) = state.connection().query_row(
        "SELECT (SELECT count(*) FROM chunk_results), (SELECT count(*) FROM scan_leases), (SELECT count(*) FROM runs WHERE mode='scan' AND status='completed')",
        [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).unwrap();
    assert_eq!(counts, (1, 0, 2));
}

#[test]
fn local_scan_preparation_failure_emits_started_then_failed() {
    let ctx = TestContext::new().unwrap();
    assert!(
        ctx.git(&["init", "-q", "--template="])
            .unwrap()
            .status
            .success()
    );
    config(&ctx, "http://127.0.0.1:1/v1", "");
    for flags in [
        &["--output-format", "stream-json"][..],
        &["--output-format", "stream-json", "--persist"][..],
    ] {
        let output = cli(&ctx, "exec \"$@\"", flags);
        assert_eq!(output.status.code(), Some(1));
        let events = events(&output);
        assert_eq!(
            events
                .iter()
                .map(|event| event["type"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["run.started", "run.failed"],
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(events[0]["mode"], "scan");
    }
}

#[test]
fn local_scan_hands_persisted_finding_to_github_only_with_host_opt_in() {
    let ctx = setup();
    commit_named_tests(&ctx);
    fs::write(ctx.repo.join(".revu.yaml"), "revu:\n  scan_issues: true\n").unwrap();
    let gh = ctx.repo.join("gh");
    revu_core::test_support::shell_fixture(&gh, include_str!("golden_local_scan/gh.sh")).unwrap();
    let mut reply: Value = serde_json::from_str(EMPTY_REPLY).unwrap();
    let content = &mut reply["choices"][0]["message"]["content"];
    let finding = json!({
        "id":"d247d7da-a690-4446-a599-d9e61c83ddcb", "source":"correctness", "kind":"bug",
        "severity":"high", "file":"sample.ts", "line":1, "title":"Scan handoff fixture",
        "body":"The committed fixture demonstrates the scan issue handoff.", "confidence":0.99, "verdict":"n/a"
    });
    *content = json!(format!(
        "{}[{}]",
        content.as_str().unwrap().strip_suffix("[]").unwrap(),
        finding
    ));
    let shell = r#"export PATH="$PWD:$PATH" GH_HOST=enterprise.invalid REVU_STATE_PATH="$PWD/fixture-state.db"; exec "$@""#;
    let state = StateDb::open(ctx.repo.join("fixture-state.db")).unwrap();
    for enabled in [false, true] {
        let (output, calls) = offline_server(&reply.to_string(), |endpoint| {
            config(
                &ctx,
                endpoint,
                &format!(
                    "\n[[repos]]\npath = {}\nscan_issues = {enabled}\n",
                    json!(ctx.repo)
                ),
            );
            cli(
                &ctx,
                shell,
                &[
                    "--persist",
                    "--profile",
                    "triage",
                    "--output-format",
                    "stream-json",
                ],
            )
        });
        assert!(!calls.is_empty());
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stderr),
            String::from_utf8_lossy(&output.stdout)
        );
        assert_eq!(events(&output).last().unwrap()["type"], "run.completed");
        let rows = state
            .list_scan_findings(REPO, Some(ScanFindingStatus::Open))
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].finding.title, "Scan handoff fixture");
        assert_eq!(rows[0].issue.number, enabled.then_some(41));
        if enabled {
            let sent = fs::read_to_string(ctx.repo.join("gh.issue-body")).unwrap();
            assert!(
                sent.contains(
                    &revu_core::scan::issues::scan_issue_marker(REPO, &rows[0].finding.fingerprint)
                        .unwrap()
                )
            );
            assert!(sent.contains("Scan handoff fixture"));
        } else {
            assert!(!ctx.repo.join("gh.calls").exists());
        }
    }
    assert_eq!(
        fs::read_to_string(ctx.repo.join("gh.calls")).unwrap(),
        "GET\nPOST\n"
    );
    assert_eq!(
        fs::read_to_string(ctx.repo.join("gh.body")).unwrap(),
        include_str!("golden_local_scan/gh.sh")
    );
    let output = std::process::Command::new(&gh)
        .env_clear()
        .env("GH_HOST", "github.com")
        .current_dir(&ctx.repo)
        .args([
            "api",
            "--method",
            "GET",
            "repos/fixture/local-review/issues?state=all",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"[]\n");
    assert_eq!(
        fs::read_to_string(ctx.repo.join("gh.calls")).unwrap(),
        "GET\nPOST\nGET\n"
    );
}

#[test]
fn local_scan_resolution_uses_the_same_ignore_snapshot_as_review() {
    let ctx = setup();
    commit_named_tests(&ctx);
    fs::write(
        ctx.repo.join("sample.ts"),
        "export const keepSentinel = 1;\nexport const remove = 2;\n",
    )
    .unwrap();
    let commit = || {
        assert!(ctx.git(&["add", "sample.ts"]).unwrap().status.success());
        assert!(
            ctx.git(&[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "commit",
                "-qm",
                "scope fixture"
            ])
            .unwrap()
            .status
            .success()
        );
    };
    commit();
    let mut reply: Value = serde_json::from_str(EMPTY_REPLY).unwrap();
    let content = &mut reply["choices"][0]["message"]["content"];
    let finding = json!({
        "id":"d247d7da-a690-4446-a599-d9e61c83ddcb", "source":"correctness", "kind":"bug",
        "severity":"high", "file":"sample.ts", "line":2, "title":"Prior anchor",
        "body":"Fixture finding on the second line.", "confidence":0.99, "verdict":"n/a"
    });
    *content = json!(format!(
        "{}[{}]",
        content.as_str().unwrap().strip_suffix("[]").unwrap(),
        finding
    ));
    let args = [
        "--persist",
        "--profile",
        "triage",
        "--output-format",
        "stream-json",
    ];
    let shell = r#"export REVU_STATE_PATH="$PWD/fixture-state.db"; exec "$@""#;
    let (output, _) = offline_server(&reply.to_string(), |endpoint| {
        config(&ctx, endpoint, "");
        cli(&ctx, shell, &args)
    });
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let state = StateDb::open(ctx.repo.join("fixture-state.db")).unwrap();
    assert_eq!(
        state
            .list_scan_findings(REPO, Some(ScanFindingStatus::Open))
            .unwrap()
            .len(),
        1
    );
    fs::write(
        ctx.repo.join("sample.ts"),
        "export const keepSentinel = 1;\n",
    )
    .unwrap();
    commit();

    // Change the live ignore after runtime config has been read, during pinned selection.
    let bin = ctx.repo.join("bin");
    fs::create_dir(&bin).unwrap();
    let git = bin.join("git");
    revu_core::test_support::shell_fixture(&git, include_str!("golden_local_scan/scope-git.sh"))
        .unwrap();
    let (output, calls) = offline_server(EMPTY_REPLY, |endpoint| {
        config(&ctx, endpoint, "");
        cli(
            &ctx,
            r#"export REAL_GIT=$(command -v git) FIXTURE_ROOT="$PWD" PATH="$PWD/bin:$PATH" REVU_STATE_PATH="$PWD/fixture-state.db"; exec "$@""#,
            &args,
        )
    });
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(ctx.repo.join(".revu.yaml").is_file());
    assert!(calls.iter().any(|request| request.contains("keepSentinel")));
    assert_eq!(
        state
            .list_scan_findings(REPO, Some(ScanFindingStatus::Fixed))
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn local_scan_persistence_lifecycle_retains_report_and_releases_lease_on_invalid_tree() {
    let ctx = setup();
    std::os::unix::fs::symlink("sample.ts", ctx.repo.join("invalid-link.ts")).unwrap();
    assert!(
        ctx.git(&["add", "invalid-link.ts"])
            .unwrap()
            .status
            .success()
    );
    assert!(
        ctx.git(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "-qm",
            "invalid persistence tree"
        ])
        .unwrap()
        .status
        .success()
    );
    let (output, calls) = offline_server(EMPTY_REPLY, |endpoint| {
        config(&ctx, endpoint, "");
        cli(
            &ctx,
            r#"export REVU_STATE_PATH="$PWD/fixture-state.db"; exec "$@""#,
            &["--persist", "--output-format", "stream-json"],
        )
    });
    assert_eq!(
        output.status.code(),
        Some(1),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!calls.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    let report = stderr
        .lines()
        .find_map(|line| line.strip_prefix("Local report: "))
        .expect("post-report failure must identify the report");
    assert!(!fs::read_to_string(report).unwrap().is_empty());
    assert!(stderr.contains("unsafe scan tree entry"));
    let events = events(&output);
    assert!(!events.iter().any(|event| event["type"] == "run.completed"));
    let id = events
        .iter()
        .find(|event| event["type"] == "run.started")
        .unwrap()["run_id"]
        .as_str()
        .unwrap();
    let state = StateDb::open(ctx.repo.join("fixture-state.db")).unwrap();
    assert_eq!(state.get_run(id).unwrap().unwrap().status, "failed");
    assert!(
        state
            .list_scan_findings(REPO, Some(ScanFindingStatus::Open))
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        state
            .connection()
            .query_row("SELECT count(*) FROM scan_leases", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}
