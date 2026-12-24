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
fn doctor_hindsight_probes_only_when_selected_and_enabled() {
    use revu_core::test_support::shell_fixture;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        time::Duration,
    };

    let fixture = TestContext::new().unwrap();
    let bin = fixture.root().join("bin");
    fs::create_dir(&bin).unwrap();
    shell_fixture(&bin.join("gh"), "test \"$*\" = 'auth status'").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let config = fixture.repo.join("doctor.toml");
    let run = |provider, enabled| {
        fs::write(&config, format!("[memory]\nprovider = '{provider}'\n[hindsight]\nurl = 'http://{}'\nenabled = {enabled}\n", listener.local_addr().unwrap())).unwrap();
        fixture
            .spawn_in(
                "/bin/sh",
                &[
                    OsStr::new("-c"),
                    OsStr::new(r#"export PATH="$1:/usr/bin:/bin"; exec "$2" --config "$3" doctor"#),
                    OsStr::new("doctor-fixture"),
                    bin.as_os_str(),
                    OsStr::new(env!("CARGO_BIN_EXE_revu")),
                    config.as_os_str(),
                ],
                ChildLimits::default(),
                &fixture.repo,
            )
            .unwrap()
    };
    for (provider, enabled) in [("file", true), ("hindsight", false)] {
        let output = run(provider, enabled).wait_output().unwrap();
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(stdout.contains("[pass] config:"), "{stdout}");
        assert!(
            !stdout.contains("hindsight:")
                && !String::from_utf8_lossy(&output.stderr).contains("hindsight:")
        );
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
    let mut child = run("hindsight", true);
    let deadline = std::time::Instant::now() + revu_core::test_support::TEST_WATCHDOG;
    let mut stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(
                    child.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline,
                    "no Hindsight health request"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("accept: {error}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut reader = BufReader::new(&mut stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert_eq!(line, "GET /health HTTP/1.1\r\n");
    loop {
        line.clear();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
    }
    stream
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
        .unwrap();
    let output = child.wait_output().unwrap();
    assert!(String::from_utf8_lossy(&output.stdout).contains("[pass] hindsight: ok"));
}

#[test]
fn doctor_qmd_reports_scoped_health_without_creating_index_or_leaking_output() {
    use revu_core::test_support::shell_fixture;

    let fixture = TestContext::new().unwrap();
    fixture.git(&["init", "-q", "--template="]).unwrap();
    fixture
        .git(&[
            "remote",
            "add",
            "origin",
            "https://github.com/owner/repo.git",
        ])
        .unwrap();
    let config = fixture.root().join("revu/config.toml");
    fs::create_dir_all(config.parent().unwrap()).unwrap();
    fs::write(
        config,
        "[context]\nqmd = true\n[context.qmd_collections]\n'owner/repo' = ['docs', 'missing']\n",
    )
    .unwrap();
    let bin = fixture.root().join("bin");
    fs::create_dir(&bin).unwrap();
    shell_fixture(
        &bin.join("qmd"),
        r#"
mkdir -p "$XDG_CACHE_HOME/qmd"
touch "$XDG_CACHE_HOME/qmd/index.sqlite"
printf '%s\n' "$*" >> "$XDG_CACHE_HOME/qmd-calls"
printf '%s\n' 'private subprocess canary' >&2
case "$*" in
  'ls project') printf '%s\n' 'No files found in collection: project';;
  '--index index ls docs') printf '%s\n' 'No files found in collection: docs';;
  *) printf '%s\n' 'private listing canary'; exit 1;;
esac
"#,
    )
    .unwrap();
    let run = || {
        let args = [
            OsStr::new("-c"),
            OsStr::new(
                r#"export PATH="$1/bin:$PATH" XDG_CONFIG_HOME="$1" XDG_CACHE_HOME="$1/cache"; exec "$2" doctor"#,
            ),
            OsStr::new("doctor-fixture"),
            fixture.root().as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
        ];
        let output = fixture
            .spawn_in("/bin/sh", &args, ChildLimits::default(), &fixture.repo)
            .unwrap()
            .output()
            .unwrap();
        let stdout = String::from_utf8(output.stdout).unwrap();
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stdout.contains("[pass] config:"), "{stdout}");
        assert!(
            !stdout.contains("canary") && !stderr.contains("canary"),
            "{stdout}\n{stderr}"
        );
        stdout
    };
    let index = fixture.root().join("cache/qmd/index.sqlite");
    let calls = fixture.root().join("cache/qmd-calls");
    let missing = run();
    assert!(
        missing.contains("[warn] qmd:docs: unavailable"),
        "{missing}"
    );
    assert!(!index.exists() && !calls.exists());

    fs::create_dir_all(index.parent().unwrap()).unwrap();
    fs::write(&index, "").unwrap();
    let existing = run();
    assert!(
        existing.contains("[pass] qmd:docs: available (0 indexed documents)"),
        "{existing}"
    );
    assert!(
        existing.contains("[warn] qmd:missing: unavailable"),
        "{existing}"
    );
    assert_eq!(
        fs::read_to_string(&calls).unwrap(),
        "--index index ls docs\n--index index ls missing\n"
    );
    assert!(existing.contains("[pass] qmd: home index"));
    fs::remove_file(&calls).unwrap();

    let dir = fixture.repo.join(".qmd");
    fs::create_dir(&dir).unwrap();
    let config = dir.join("index.yml");
    fs::write(
        &config,
        "collections: {project: {path: .}, other: {path: ..}}",
    )
    .unwrap();
    let missing = run();
    assert!(
        missing.contains("project index") && missing.contains(".qmd: unavailable"),
        "{missing}"
    );
    assert!(
        !missing.contains("revu qmd sync") && !calls.exists() && !dir.join("index.sqlite").exists()
    );
    fs::write(dir.join("index.sqlite"), "").unwrap();
    let healthy = run();
    assert!(
        healthy.contains("project index") && healthy.contains("[pass] qmd:project: available"),
        "{healthy}"
    );
    assert_eq!(fs::read_to_string(&calls).unwrap(), "ls project\n");
    fs::remove_file(&calls).unwrap();
    for (yaml, message) in [
        ("collections: [", "unavailable"),
        ("collections: {}", "no matching collections"),
    ] {
        fs::write(&config, yaml).unwrap();
        let broken = run();
        assert!(
            broken.contains(message) && broken.contains("project index"),
            "{broken}"
        );
        assert!(!broken.contains("revu qmd sync") && !calls.exists());
    }

    let other = fixture.root().join("other");
    fs::rename(&dir, &other).unwrap();
    std::os::unix::fs::symlink(&other, &dir).unwrap();
    let linked = run();
    assert!(
        linked.contains(".qmd: unavailable") && !linked.contains("revu qmd sync"),
        "{linked}"
    );
    assert!(!calls.exists());

    fixture
        .git(&["config", "extensions.worktreeConfig", "true"])
        .unwrap();
    fixture
        .git(&[
            "config",
            "--worktree",
            "remote.origin.url",
            "https://github.com/fork/repo.git",
        ])
        .unwrap();
    let mismatched = run();
    assert!(
        mismatched.contains("[warn] qmd: no trusted repository collection binding"),
        "{mismatched}"
    );
    assert!(!calls.exists());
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
