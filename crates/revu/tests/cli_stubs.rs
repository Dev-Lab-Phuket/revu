use revu_core::test_support::{ChildLimits, TestContext};
use std::ffi::OsStr;
use std::fs;
use std::process::Output;

#[test]
fn decision_export_open_and_query_errors_emit_no_jsonl() {
    let fixture = TestContext::new().unwrap();
    let args = ["decisions", "export", "--question", "gate"];
    let run = |script: &str| {
        let command: Vec<_> = ["-c", script, "golden-state", env!("CARGO_BIN_EXE_revu")]
            .into_iter()
            .chain(args)
            .map(OsStr::new)
            .collect();
        let mut child = fixture
            .spawn("/bin/sh", &command, ChildLimits::default())
            .unwrap();
        let output = child.wait_output().unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
        assert!(!child.root().join("state.db-wal").exists());
        assert!(!child.root().join("state.db-shm").exists());
    };
    run("mkdir \"$REVU_STATE_PATH\" && exec \"$@\"");
    // Schema version 32 opens without migrations; drop a table consulted after row selection.
    let state = revu_engine::state::StateDb::open(&fixture.state).unwrap();
    state.connection().execute_batch("DROP TABLE benchmark_snapshots; INSERT INTO decisions(id, run_id, repo, question, subject_key, state_digest, state_json, model, mode, created_at) VALUES ('failed', 'run', 'o/r', 'gate', 'x', printf('%064d', 0), '{}', 'm', 'shadow', '2026-01-02T00:00:00.000Z')").unwrap();
    drop(state);
    let mut child = fixture
        .spawn(
            "/bin/sh",
            &[
                OsStr::new("-c"),
                OsStr::new("cp \"$1\" \"$REVU_STATE_PATH\" || exit; shift; exec \"$@\""),
                OsStr::new("golden-state"),
                fixture.state.as_os_str(),
                OsStr::new(env!("CARGO_BIN_EXE_revu")),
                OsStr::new("decisions"),
                OsStr::new("export"),
                OsStr::new("--question"),
                OsStr::new("gate"),
            ],
            ChildLimits::default(),
        )
        .unwrap();
    let output = child.wait_output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("benchmark_snapshots"));
    assert!(!child.root().join("state.db-wal").exists());
    assert!(!child.root().join("state.db-shm").exists());
}

// A malformed config makes accidental config loading visible in the streams;
// the complete directory listings catch writes before or during dispatch.
fn invoke(args: &[&str]) -> Output {
    let fixture = TestContext::new().unwrap();
    let config = fixture.repo.join("sentinel.toml");
    let input = b"[deliberately unparseable\n";
    fs::write(&config, input).unwrap();
    let command: Vec<_> = ["--config", "sentinel.toml"]
        .into_iter()
        .chain(args.iter().copied())
        .map(OsStr::new)
        .collect();
    let mut child = fixture
        .spawn_in(
            env!("CARGO_BIN_EXE_revu"),
            &command,
            ChildLimits::default(),
            &fixture.repo,
        )
        .unwrap();
    let output = child.wait_output().unwrap();
    assert!(
        fs::read_dir(child.root()).unwrap().next().is_none(),
        "{args:?} wrote to child HOME/XDG/state"
    );
    assert_eq!(
        fs::read_dir(&fixture.repo).unwrap().count(),
        1,
        "{args:?} wrote to the workdir"
    );
    assert_eq!(fs::read(config).unwrap(), input, "{args:?} changed config");
    output
}

#[test]
fn codex_auth_noninteractive_login_refuses_before_loading_config() {
    let output = invoke(&["auth", "login", "openai-codex"]);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        output.stdout,
        b"Codex login requires an interactive owner terminal outside CI\n"
    );
    assert!(output.stderr.is_empty());
}

#[test]
fn codex_auth_doctor_bad_config_does_not_probe_or_write() {
    let output = invoke(&[
        "doctor",
        "--deep",
        "--endpoint",
        "owner",
        "--model-probe",
        "test/model",
    ]);
    assert_eq!(output.status.code(), Some(1));
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("[fail] config: Unable to load trusted revu configuration\n"));
    assert!(stdout.contains("[pass] native:openai-codex:"));
    assert!(!stdout.contains("codex-deep:owner"));
    assert!(output.stderr.is_empty());
}

#[test]
fn invalid_decision_export_filters_do_not_touch_state() {
    for (question, since, diagnostic) in [
        (
            "unknown",
            "2026-01-02",
            "--question must be one of: gate, second_sample, verify_prefilter, reply\n",
        ),
        (
            "gate",
            "2026-02-30",
            "--since must contain a valid calendar date\n",
        ),
        (
            "gate",
            "2026-01-02T00:00:00",
            "--since must be an ISO date or timestamp with Z or an explicit offset\n",
        ),
        (
            "gate",
            "2026-01-02T00:00:00+24:00",
            "--since must be a valid ISO date or timestamp\n",
        ),
    ] {
        let output = invoke(&[
            "decisions",
            "export",
            "--question",
            question,
            "--since",
            since,
        ]);
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert_eq!(output.stderr, diagnostic.as_bytes());
    }
}

#[test]
fn doctor_dispatch_reports_invalid_config_without_booting_other_checks() {
    let output = invoke(&[
        "doctor",
        "--deep",
        "--endpoint",
        "one",
        "two",
        "--model-probe",
        "test/model",
    ]);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let auth = stdout.find("[pass] native:openai-codex:").unwrap();
    let config = stdout.find("[fail] config: ").unwrap();
    assert!(auth < config);
    assert!(!stdout.contains("decisions-onnx"));
    assert!(!stdout.contains("codex-deep:one"));
    assert!(!stdout.contains("accounting"));
}

#[test]
fn decisions_setup_dispatch_validates_backend_before_loading_config() {
    let output = invoke(&[
        "decisions",
        "setup",
        "--backend",
        "unknown",
        "--from",
        "local",
    ]);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert_eq!(output.stderr, b"--backend must be laya-onnx\n");
}

#[test]
fn decisions_bundle_doctor_uses_calibration_next_to_explicit_config() {
    let fixture = TestContext::new().unwrap();
    let cfg = fixture.repo.join("revu.toml");
    fs::write(&cfg, "[decisions]\nbackend = 'laya-http'\n").unwrap();
    let dir = fixture.repo.join("decisions");
    fs::create_dir(&dir).unwrap();
    let calibration = dir.join("calibration.json");
    fs::write(&calibration, r#"{"entries":[
      {"model":"z","question":"second_sample","options":[],"instructions_version":"2","temperature":1},
      {"model":"a","question":"verify_prefilter","options":[],"instructions_version":"2","temperature":2},
      {"model":"z","question":"gate","options":["skip","full","light"],"instructions_version":"2","temperature":3},
      {"model":"z","question":"gate","options":["skip","full","light"],"instructions_version":"1","temperature":1},
      {"model":"invalid","question":"gate","options":[],"instructions_version":"2","temperature":1e400}
    ]}"#).unwrap();
    let mut child = fixture
        .spawn(
            env!("CARGO_BIN_EXE_revu"),
            &[
                OsStr::new("--config"),
                cfg.as_os_str(),
                OsStr::new("doctor"),
                OsStr::new("--deep"),
            ],
            ChildLimits::default(),
        )
        .unwrap();
    let output = child.wait_output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let calibration = format!(
        "[pass] decision-calibration: {}; valid=4; current=3; models=a:1,z:2",
        calibration.display()
    );
    let checks = [
        "[warn] auth:openai-codex:",
        "[pass] native:openai-codex:",
        "[warn] subscription-access:",
        "[pass] config: loaded 0 repos",
        "[warn] codex-deep:",
        &calibration,
        "[pass] decisions-onnx: backend=laya-http; ONNX not selected",
        "[fail] runner: no direct models configured",
        "[pass] chunk-cache: pruned 0 expired results",
    ];
    let offsets: Vec<_> = checks
        .iter()
        .map(|check| {
            stdout
                .find(check)
                .unwrap_or_else(|| panic!("missing {check}: {stdout}"))
        })
        .collect();
    assert!(offsets.windows(2).all(|window| window[0] < window[1]));
}

#[test]
fn valid_commands_report_deferred_dispatch_without_side_effects() {
    for (name, args) in [
        ("pr", &["pr", "1", "--dry-run"][..]),
        ("branch", &["branch"]),
        ("staged", &["staged"]),
        ("commit", &["commit", "HEAD"]),
        ("changes", &["changes"]),
        ("scan", &["scan"]),
        ("ask", &["ask", "1", "What changed?"]),
        ("bench record", &["bench", "record", "1"]),
        ("feedback", &["feedback"]),
        ("poll", &["poll", "--once"]),
        ("webhook serve", &["webhook", "serve"]),
        ("tui", &["tui"]),
    ] {
        let output = invoke(args);
        assert_eq!(output.status.code(), Some(1), "{name}");
        assert!(output.stdout.is_empty(), "{name}");
        assert_eq!(
            output.stderr,
            format!("revu {name}: not yet implemented in the Rust port\n").as_bytes(),
            "{args:?}"
        );
    }
}
