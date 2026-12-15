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
fn valid_commands_report_deferred_dispatch_without_side_effects() {
    for (name, args) in [
        ("init", &["init", "--repo"][..]),
        ("pr", &["pr", "1", "--dry-run"]),
        ("branch", &["branch"]),
        ("doctor", &["doctor", "--deep", "--endpoint", "owner"]),
        ("auth login", &["auth", "login", "openai-codex"]),
        ("webhook serve", &["webhook", "serve"]),
        ("runs inspect", &["runs", "inspect", "example"]),
        (
            "decisions setup",
            &[
                "decisions",
                "setup",
                "--backend",
                "laya-onnx",
                "--from",
                "local",
            ],
        ),
        (
            "learnings apply",
            &[
                "learnings",
                "apply",
                "proposal.json",
                "--repo",
                ".",
                "--confirm",
                "digest",
            ],
        ),
        ("cache clear", &["cache", "clear"]),
        ("prune", &["prune", "--dry-run"]),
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
