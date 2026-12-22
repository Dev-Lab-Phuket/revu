//! Local parity fixtures use the production binary and a per-case loopback fake.

use anyhow::{Context, Result, ensure};
use regex::Regex;
use revu_core::test_support::{ChildLimits, TEST_WATCHDOG, TestContext};
use serde::Deserialize;
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fs,
    io::{BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

const RESPONSE: &str = include_str!("../../../../parity/local/shared/model-response.json");
pub(crate) const CONFIG: &str = include_str!("../../../../parity/local/shared/base.toml");
pub(crate) const SETUP: &str = include_str!("../../../../parity/local/shared/fixture.sh");

#[derive(Deserialize)]
struct Case {
    name: String,
    args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expected {
    stdout: String,
    stderr: String,
    status: i32,
    reports: BTreeMap<String, String>,
}

pub fn run(name: &str) -> Result<()> {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../../../../parity/local/shared/cases.json"))?;
    let matches: Vec<_> = cases.iter().filter(|case| case.name == name).collect();
    ensure!(
        matches.len() == 1,
        "expected exactly one definition for local case {name}"
    );
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/golden/local_review")
        .join(format!("{name}.json"));
    let expected: Expected = serde_json::from_slice(
        &fs::read(&path).with_context(|| format!("missing golden artifact {}", path.display()))?,
    )?;
    let context = TestContext::new()?;
    let setup = context
        .spawn_in(
            "/bin/sh",
            &[OsStr::new("-c"), OsStr::new(SETUP)],
            ChildLimits::default(),
            &context.repo,
        )?
        .output()?;
    ensure!(
        setup.status.success(),
        "fixture setup: {}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let fake = Fake::start()?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", fake.port)),
    )?;
    let args = &matches[0].args;
    let mut command = vec![
        OsStr::new("-c"),
        OsStr::new(r#"export XDG_CACHE_HOME="$HOME" LC_ALL=C TZ=UTC; exec "$@""#),
        OsStr::new("local-golden"),
        OsStr::new(env!("CARGO_BIN_EXE_revu")),
        OsStr::new("--config"),
        config.as_os_str(),
    ];
    command.extend(args.iter().map(OsStr::new));
    let mut child = context.spawn_in("/bin/sh", &command, ChildLimits::default(), &context.repo)?;
    let child_root = child.root().to_owned();
    let actual = child.wait_output()?;
    let calls = fake.finish()?;
    let normalize = |text: &str| normalize(text, &context.repo, &[&child_root, context.root()]);
    let stdout = normalize(std::str::from_utf8(&actual.stdout)?);
    let stderr = normalize(std::str::from_utf8(&actual.stderr)?);
    super::compare_status(expected.status, actual.status.code())
        .with_context(|| format!("{name}: {stderr}"))?;
    ensure!(calls > 0, "{name} never used its fake model endpoint");
    super::compare("stdout", expected.stdout.as_bytes(), stdout.as_bytes())
        .with_context(|| format!("{name} stdout:\n{stdout}"))?;
    super::compare("stderr", expected.stderr.as_bytes(), stderr.as_bytes())
        .with_context(|| format!("{name} stderr:\n{stderr}"))?;
    let reports = super::optional_files(&context.repo.join(".revu/reports"))?;
    let mut normalized = BTreeMap::new();
    for (path, bytes) in reports {
        let key = normalize(path.to_str().context("non-UTF-8 report path")?);
        ensure!(
            normalized
                .insert(
                    key.into(),
                    normalize(std::str::from_utf8(&bytes)?).into_bytes()
                )
                .is_none(),
            "report normalization collision"
        );
    }
    let expected_reports = expected
        .reports
        .into_iter()
        .map(|(name, data)| (name.into(), data.into_bytes()))
        .collect();
    super::compare_files(&expected_reports, &normalized)
}

#[test]
fn runs_result_replays_local_review_stdout() -> Result<()> {
    use serde_json::{Value, json};

    const ID: &str = "00000000-0000-4000-8000-000000000001";
    let context = TestContext::new()?;
    let setup = context
        .spawn_in(
            "/bin/sh",
            &[OsStr::new("-c"), OsStr::new(SETUP)],
            ChildLimits::default(),
            &context.repo,
        )?
        .output()?;
    ensure!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let mut response: Value = serde_json::from_str(RESPONSE)?;
    let placeholder = response["choices"][0]["message"]["content"]
        .as_str()
        .unwrap()
        .strip_suffix("[]")
        .unwrap();
    let findings = json!([{
        "id": ID, "file": "sample.ts", "line": 1, "kind": "bug", "source": "correctness",
        "severity": "high", "verdict": "n/a", "confidence": 0.99,
        "title": "Unexpected value", "body": "The value violates the expected contract."
    }]);
    response["choices"][0]["message"]["content"] = json!(format!(
        "{}{}",
        placeholder.replace(
            "contracts: checked, none",
            &format!("contracts: checked, {ID}")
        ),
        findings
    ));
    let fake = Fake::start_with_response(response.to_string())?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", fake.port)),
    )?;
    let cli = |args: &[&str]| -> Result<std::process::Output> {
        let mut command = vec![
            OsStr::new("-c"),
            OsStr::new(
                r#"export REVU_STATE_PATH="$1" XDG_CACHE_HOME="$HOME" XDG_STATE_HOME="$HOME" LC_ALL=C TZ=UTC; shift; exec "$@""#,
            ),
            OsStr::new("runs-result-local"),
            context.state.as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
            OsStr::new("--config"),
            config.as_os_str(),
        ];
        command.extend(args.iter().map(OsStr::new));
        Ok(context
            .spawn_in("/bin/sh", &command, ChildLimits::default(), &context.repo)?
            .output()?)
    };
    let review = cli(&[
        "branch",
        "main",
        "--profile",
        "triage",
        "--fail-on",
        "high",
        "--json",
    ])?;
    let envelope: Value = serde_json::from_slice(&review.stdout)
        .with_context(|| String::from_utf8_lossy(&review.stderr).into_owned())?;
    assert_eq!(review.status.code(), Some(1), "{envelope}");
    assert_eq!(envelope["exit_code"], 1);
    assert!(!envelope["findings"].as_array().unwrap().is_empty());
    let run = &envelope["run"];
    let id = run["id"].as_str().unwrap();
    let calls = fake.calls.load(Ordering::Relaxed);
    assert!(calls > 0);
    let replay = cli(&["runs", "result", id])?;
    assert_eq!(replay.status.code(), Some(0), "{:?}", replay.stderr);
    assert!(replay.stderr.is_empty());
    assert_eq!(replay.stdout, review.stdout);
    let found = cli(&[
        "runs",
        "find",
        "--mode",
        "branch",
        "--base",
        run["base_sha"].as_str().unwrap(),
        "--head",
        run["head_sha"].as_str().unwrap(),
    ])?;
    assert_eq!(found.status.code(), Some(0), "{:?}", found.stderr);
    let matched: Value = serde_json::from_slice(&found.stdout)?;
    assert_eq!(matched["run"]["id"], id);
    assert_eq!(matched["run"]["repo"], "fixture/local-review");
    assert_eq!(matched["run"]["result_available"], true);
    assert_eq!(fake.calls.load(Ordering::Relaxed), calls);

    // A streaming commit still saves the corresponding final JSON document.
    let review = cli(&[
        "commit",
        "HEAD",
        "--profile",
        "triage",
        "--output-format",
        "stream-json",
    ])?;
    assert_eq!(review.status.code(), Some(0), "{:?}", review.stderr);
    let start: Value =
        serde_json::from_slice(review.stdout.split(|byte| *byte == b'\n').next().unwrap())?;
    let id = start["run_id"].as_str().unwrap();
    let replay = cli(&["runs", "result", id])?;
    assert_eq!(replay.status.code(), Some(0), "{:?}", replay.stderr);
    let result: Value = serde_json::from_slice(&replay.stdout)?;
    assert_eq!(result["run"]["id"], id);
    assert_eq!(result["run"]["mode"], "commit");
    assert_eq!(result["exit_code"], 0);
    let found = cli(&[
        "runs",
        "find",
        "--mode",
        "commit",
        "--base",
        start["base_sha"].as_str().unwrap(),
        "--head",
        start["head_sha"].as_str().unwrap(),
    ])?;
    assert_eq!(found.status.code(), Some(0), "{:?}", found.stderr);
    let matched: Value = serde_json::from_slice(&found.stdout)?;
    assert_eq!(matched["run"]["id"], id);
    assert_eq!(matched["run"]["result_available"], true);

    // A guard refusal emits a final envelope but must not become a find hit.
    let mut guarded = fs::read_to_string(&config)?;
    guarded.push_str("\n[review]\nmax_planned_runs = 1\n");
    fs::write(&config, guarded)?;
    let calls = fake.calls.load(Ordering::Relaxed);
    let review = cli(&[
        "branch",
        "main",
        "--profile",
        "deep",
        "--no-cache",
        "--json",
    ])?;
    assert_eq!(review.status.code(), Some(2));
    let refused: Value = serde_json::from_slice(&review.stdout)?;
    assert_eq!(refused["exit_code"], 2);
    assert!(refused["stats"]["refusal"].is_object());
    let replay = cli(&["runs", "result", refused["run"]["id"].as_str().unwrap()])?;
    assert_eq!(replay.status.code(), Some(0), "{:?}", replay.stderr);
    assert_eq!(replay.stdout, review.stdout);
    assert_eq!(fake.calls.load(Ordering::Relaxed), calls);
    fake.finish()?;
    Ok(())
}

pub fn run_state_cache() -> Result<()> {
    use serde_json::{Value, json};

    let context = TestContext::new()?;
    ensure!(
        context
            .spawn_in(
                "/bin/sh",
                &[OsStr::new("-c"), OsStr::new(SETUP)],
                ChildLimits::default(),
                &context.repo
            )?
            .output()?
            .status
            .success()
    );
    let fake = Fake::start()?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", fake.port)),
    )?;
    let mut samples = Vec::new();
    for extra in [None, None, Some("--fresh"), Some("--no-cache")] {
        let command = [
            OsStr::new("-c"),
            OsStr::new(
                r#"export REVU_STATE_PATH="$1" XDG_CACHE_HOME="$HOME" LC_ALL=C TZ=UTC; shift; exec "$@""#,
            ),
            OsStr::new("local-state-cache-golden"),
            context.state.as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
            OsStr::new("--config"),
            config.as_os_str(),
        ];
        let command: Vec<_> = command
            .into_iter()
            .chain(
                ["branch", "main", "--profile", "quick", "--quiet", "--json"]
                    .into_iter()
                    .chain(extra)
                    .map(OsStr::new),
            )
            .collect();
        let before = fake.calls.load(Ordering::Relaxed);
        let output = context
            .spawn_in("/bin/sh", &command, ChildLimits::default(), &context.repo)?
            .output()
            .with_context(|| format!("state cache sample {} ({extra:?})", samples.len() + 1))?;
        let stderr = String::from_utf8(output.stderr)?;
        ensure!(output.status.success(), "{stderr}");
        let value: Value = serde_json::from_slice(&output.stdout)?;
        let stats = &value["stats"];
        samples.push(json!({ "status": output.status.code(), "stderr": stderr,
            "calls": fake.calls.load(Ordering::Relaxed) - before,
            "chunks_reused": stats["chunks_reused"], "tasks_reused": stats["tasks_reused"],
            "tasks_total": stats["tasks_total"], "cache": stats["cache"] }));
    }
    fake.finish()?;
    let expected: Value =
        serde_json::from_str(include_str!("../golden/local_state_cache/state_cache.json"))?;
    assert_eq!(json!(samples), expected);
    Ok(())
}

#[cfg(unix)]
pub fn assert_cancellation(args: &[&str], persistent: bool) -> Result<()> {
    let context = TestContext::new()?;
    ensure!(
        context
            .spawn_in(
                "/bin/sh",
                &[OsStr::new("-c"), OsStr::new(SETUP)],
                ChildLimits::default(),
                &context.repo
            )?
            .output()?
            .status
            .success()
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG.replace(
            "@ENDPOINT@",
            &format!("http://{}/v1", listener.local_addr()?),
        ),
    )?;
    let command = [OsStr::new("--config"), config.as_os_str()]
        .into_iter()
        .chain(
            args.iter()
                .copied()
                .chain(["--profile", "quick", "--output-format", "stream-json"])
                .map(OsStr::new),
        )
        .collect::<Vec<_>>();
    let mut child = context.spawn_in(
        env!("CARGO_BIN_EXE_revu"),
        &command,
        ChildLimits::default(),
        &context.repo,
    )?;
    let deadline = std::time::Instant::now() + TEST_WATCHDOG;
    let mut model = loop {
        match listener.accept() {
            Ok((socket, _)) => break socket,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if child.try_wait()?.is_some() {
                    let output = child.wait_output()?;
                    anyhow::bail!(
                        "review exited before dispatch: {}",
                        String::from_utf8_lossy(&output.stderr)
                    );
                }
                ensure!(
                    std::time::Instant::now() < deadline,
                    "review did not dispatch before deadline"
                );
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error.into()),
        }
    };
    model.set_nonblocking(false)?;
    model.set_read_timeout(Some(TEST_WATCHDOG))?;
    let mut prefix = [0; 5];
    model.read_exact(&mut prefix)?;
    assert_eq!(&prefix, b"POST ");
    let pid = child.id().to_string();
    let signal = context
        .spawn(
            "/bin/kill",
            &[OsStr::new("-TERM"), OsStr::new(&pid)],
            ChildLimits::default(),
        )?
        .output()?;
    ensure!(signal.status.success(), "failed to signal owned test child");
    // Leave the reply pending until the command exits: the token, not EOF, must stop the review.
    let result = child.wait_output()?;
    assert_eq!(
        result.status.code(),
        Some(130),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let events = std::str::from_utf8(&result.stdout)?
        .lines()
        .map(serde_json::from_str::<serde_json::Value>)
        .collect::<Result<Vec<_>, _>>()?;
    assert_eq!(events.first().unwrap()["type"], "run.started");
    let terminal = events.last().unwrap();
    assert_eq!(terminal["type"], "run.failed");
    assert_eq!(terminal["status"], "aborted");
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event["type"].as_str(), Some("run.completed" | "run.failed")))
            .count(),
        1
    );
    let path = child.root().join("state.db");
    if persistent {
        let state = revu_engine::state::StateDb::open(path)?;
        let id = terminal["run_id"].as_str().unwrap();
        assert_eq!(state.get_run(id)?.unwrap().status, "aborted");
        for table in ["chunk_results", "scan_leases", "scan_findings"] {
            let count: i64 = state.connection().query_row(
                &format!("SELECT count(*) FROM {table}"),
                [],
                |row| row.get(0),
            )?;
            assert_eq!(count, 0, "{table}");
        }
    } else {
        assert!(!path.exists());
    }
    assert!(!context.repo.join(".revu/reports").exists());
    assert_eq!(
        std::str::from_utf8(&context.git(&["worktree", "list", "--porcelain"])?.stdout)?
            .matches("worktree ")
            .count(),
        1
    );
    Ok(())
}

#[cfg(unix)]
pub fn assert_qmd_cancellation_before_gate() -> Result<()> {
    use std::{os::unix::fs::PermissionsExt, time::Instant};

    let context = TestContext::new()?;
    ensure!(
        context
            .spawn_in(
                "/bin/sh",
                &[OsStr::new("-c"), OsStr::new(SETUP)],
                ChildLimits::default(),
                &context.repo,
            )?
            .output()?
            .status
            .success()
    );
    let bin = context.root().join("bin");
    fs::create_dir(&bin)?;
    let qmd = bin.join("qmd");
    fs::write(
        &qmd,
        "#!/bin/sh\ntouch \"$HOME/qmd-invoked\"\n[ \"$*\" = '--index index search --json -n 5 -c local-docs -- sample' ] || exit 1\ntouch \"$HOME/qmd-started\"\nexec /bin/sleep 60\n",
    )?;
    fs::set_permissions(&qmd, fs::Permissions::from_mode(0o700))?;

    // The old ordering must complete a real gate turn with measured usage,
    // rather than timing out at the endpoint before reaching QMD.
    let fake = Fake::start_with_response(
        r#"{"choices":[{"message":{"content":"[{\"path\":\"sample.ts\",\"treatment\":\"full\",\"reason\":\"fixture gate\"}]"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4}}"#,
    )?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG
            .replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", fake.port))
            .replace(
                "qmd = false",
                "qmd = true\n[context.qmd_collections]\n'fixture/local-review' = ['local-docs']",
            )
            + "\n[review]\ngate = 'on'\nescalate_on_risk = false\n",
    )?;
    let command = [
        OsStr::new("-c"),
        OsStr::new(
            r#"export PATH="$1:$PATH"; mkdir -p "$HOME/.cache/qmd"; touch "$HOME/.cache/qmd/index.sqlite"; shift; exec "$@""#,
        ),
        OsStr::new("local-qmd-cancel"),
        bin.as_os_str(),
        OsStr::new(env!("CARGO_BIN_EXE_revu")),
        OsStr::new("--config"),
        config.as_os_str(),
        OsStr::new("changes"),
        OsStr::new("--profile"),
        OsStr::new("quick"),
        OsStr::new("--output-format"),
        OsStr::new("stream-json"),
    ];
    let mut child = context.spawn_in("/bin/sh", &command, ChildLimits::default(), &context.repo)?;
    let deadline = Instant::now() + TEST_WATCHDOG;
    while !child.root().join("qmd-started").exists() {
        if child.try_wait()?.is_some() {
            let output = child.wait_output()?;
            anyhow::bail!(
                "review exited before QMD: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        ensure!(Instant::now() < deadline, "QMD lookup did not start");
        thread::sleep(Duration::from_millis(5));
    }
    let signal = context
        .spawn(
            "/bin/kill",
            &[OsStr::new("-TERM"), OsStr::new(&child.id().to_string())],
            ChildLimits::default(),
        )?
        .output()?;
    ensure!(signal.status.success(), "failed to signal owned test child");
    let output = child.wait_output()?;
    assert_eq!(
        output.status.code(),
        Some(130),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let calls = fake.finish()?;
    assert_eq!(calls, 0, "gate dispatched before QMD");

    let path = child.root().join("state.db");
    assert!(path.is_file());
    let state = revu_engine::state::StateDb::open(path)?;
    let id: String = state
        .connection()
        .query_row("SELECT id FROM runs", [], |row| row.get(0))?;
    let run = state.get_run(&id)?.unwrap();
    assert_eq!(run.status, "aborted");
    for count in [
        run.metrics.tokens_input,
        run.metrics.tokens_output,
        run.metrics.tokens_cache_read,
        run.metrics.tokens_cache_write,
        run.metrics.tokens_reasoning,
        run.metrics.completed,
    ] {
        assert_eq!(count, Some(0));
    }
    assert_eq!(run.metrics.cost_usd, Some(0.0));
    for table in ["chunk_results", "gate_verdicts"] {
        let count: i64 =
            state
                .connection()
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })?;
        assert_eq!(count, 0, "{table}");
    }
    let events = std::str::from_utf8(&output.stdout)?
        .lines()
        .map(serde_json::from_str::<serde_json::Value>)
        .collect::<Result<Vec<_>, _>>()?;
    assert!(events.iter().all(|event| event["type"] != "task.completed"));
    assert!(!context.repo.join(".revu/reports").exists());

    // The same checkout cannot enable QMD through reviewed configuration, and
    // a different host mapping must not cause a subprocess to be dispatched.
    let fake = Fake::start()?;
    fs::write(
        &config,
        CONFIG
            .replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", fake.port))
            .replace(
                "qmd = false",
                "qmd = true\n[context.qmd_collections]\n'fixture/other' = ['local-docs']",
            ),
    )?;
    fs::write(
        context.repo.join(".revu.yaml"),
        "revu:\n  context:\n    qmd: true\n    qmd_collections:\n      fixture/local-review: [local-docs]\n",
    )?;
    let mut unmapped =
        context.spawn_in("/bin/sh", &command, ChildLimits::default(), &context.repo)?;
    let output = unmapped.wait_output()?;
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    assert!(!unmapped.root().join("qmd-invoked").exists());
    let output = std::str::from_utf8(&output.stdout)?;
    assert!(output.contains("\"stage\":\"qmd.unmapped\""));
    assert!(fake.finish()? > 0);
    Ok(())
}

fn normalize(text: &str, repo: &Path, roots: &[&Path]) -> String {
    use std::sync::LazyLock;
    static STAMP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z(\.md\b)")
            .unwrap()
    });
    static UUID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"("(?:id|run_id|session_id)"\s*:\s*")[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(")"#,
        )
        .unwrap()
    });
    static RUN_PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(Reviewed by [^\n]+ · run )[0-9a-f]{8}\b").unwrap());
    static TIME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"("ts"\s*:\s*")[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z(")"#,
        )
        .unwrap()
    });
    static DURATION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"("(?:duration_ms|elapsed_ms)"\s*:\s*)[0-9]+"#).unwrap());
    let mut text = text.replace(repo.to_str().unwrap(), "<repo>");
    for root in roots {
        text = text.replace(root.to_str().unwrap(), "<sandbox>");
    }
    let text = STAMP.replace_all(&text, "<timestamp>${1}");
    let text = UUID.replace_all(&text, "${1}<uuid>${2}");
    let text = RUN_PREFIX.replace_all(&text, "${1}<run-prefix>");
    let text = TIME.replace_all(&text, "${1}<timestamp>${2}");
    DURATION.replace_all(&text, "${1}<duration>").into_owned()
}

pub(crate) struct Fake {
    pub(crate) port: u16,
    stop: mpsc::Sender<()>,
    calls: Arc<AtomicUsize>,
    thread: Option<thread::JoinHandle<Result<usize>>>,
}

impl Fake {
    pub(crate) fn start() -> Result<Self> {
        Self::start_with_response(RESPONSE)
    }

    fn start_with_response(response: impl Into<String>) -> Result<Self> {
        let response = response.into();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let (stop, stopped) = mpsc::channel();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let thread = thread::spawn(move || {
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        respond(stream, &count, &response)?;
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(err) => return Err(err.into()),
                }
                match stopped.recv_timeout(Duration::from_millis(5)) {
                    Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Ok(count.load(Ordering::Relaxed));
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
        });
        Ok(Self {
            port,
            stop,
            calls,
            thread: Some(thread),
        })
    }

    pub(crate) fn finish(mut self) -> Result<usize> {
        self.shutdown()
    }

    fn shutdown(&mut self) -> Result<usize> {
        let Some(thread) = self.thread.take() else {
            return Ok(0);
        };
        let _ = self.stop.send(());
        thread
            .join()
            .map_err(|_| anyhow::anyhow!("fake endpoint worker panicked"))?
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

fn respond(stream: TcpStream, calls: &AtomicUsize, response: &str) -> Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(TEST_WATCHDOG))?;
    stream.set_write_timeout(Some(TEST_WATCHDOG))?;
    let mut reader = BufReader::new(stream);
    let mut headers = Vec::new();
    while !headers.ends_with(b"\r\n\r\n") {
        ensure!(headers.len() < 16 * 1024, "fake request headers too large");
        let mut byte = [0];
        match reader.read(&mut byte) {
            Ok(0) if headers.is_empty() => return Ok(()),
            Err(error)
                if headers.is_empty()
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
            {
                return Ok(());
            }
            Ok(0) => anyhow::bail!("truncated fake request headers"),
            result => {
                result?;
            }
        }
        headers.push(byte[0]);
    }
    let headers = std::str::from_utf8(&headers)?;
    ensure!(
        headers.starts_with("POST /v1/chat/completions HTTP/1."),
        "unexpected fake endpoint method/path"
    );
    let length: usize = headers
        .lines()
        .skip(1)
        .find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case("content-length")
                .then_some(value.trim())
        })
        .context("fake endpoint request has no content length")?
        .parse()?;
    ensure!(length <= 8 * 1024 * 1024, "fake request too large");
    let received = std::io::copy(
        &mut reader.by_ref().take(length as u64),
        &mut std::io::sink(),
    )?;
    ensure!(received == length as u64, "truncated fake request");
    // Publish the request before the child can finish on the response.
    calls.fetch_add(1, Ordering::Relaxed);
    write!(
        reader.get_mut(),
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        response.len(),
        response
    )?;
    Ok(())
}

#[test]
fn harness_local_fake_responds_on_separate_loopback_ports() {
    let first = Fake::start().unwrap();
    let second = Fake::start().unwrap();
    assert_ne!(first.port, second.port);
    for fake in [first, second] {
        let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, fake.port)).unwrap();
        socket.set_read_timeout(Some(TEST_WATCHDOG)).unwrap();
        socket
            .write_all(b"POST /v1/chat/completions HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}")
            .unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        assert_eq!(response.split_once("\r\n\r\n").unwrap().1, RESPONSE);
        assert_eq!(fake.finish().unwrap(), 1);
    }
}

#[test]
fn harness_local_normalizes_only_declared_fields_without_reordering_events() {
    let repo = Path::new("/sandbox/repo");
    let root = Path::new("/sandbox");
    let input = concat!(
        "{\"type\":\"run.started\",\"ts\":\"2025-01-02T03:04:05.123Z\",\"run_id\":\"12345678-1234-1234-1234-123456789abc\"}\n",
        "{\"type\":\"run.completed\",\"duration_ms\":123,\"chunks\":4}\n",
        "Report: /sandbox/repo/.revu/reports/2025-01-02T03-04-05-123Z.md (cwd=/sandbox)\n",
    );
    assert_eq!(
        normalize(input, repo, &[root]),
        concat!(
            "{\"type\":\"run.started\",\"ts\":\"<timestamp>\",\"run_id\":\"<uuid>\"}\n",
            "{\"type\":\"run.completed\",\"duration_ms\":<duration>,\"chunks\":4}\n",
            "Report: <repo>/.revu/reports/<timestamp>.md (cwd=<sandbox>)\n",
        )
    );
}
