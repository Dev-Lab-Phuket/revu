use std::{
    ffi::{OsStr, OsString},
    fs,
    path::Path,
    process::Output,
};

use revu_core::test_support::{ChildLimits, TestContext};

fn bench(ctx: &TestContext, args: &[&str]) -> Output {
    let config = ctx.root().join("config.toml");
    fs::write(&config, "").unwrap();
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/bench");
    let bin = ctx.root().join("bin");
    let mut argv: Vec<OsString> = vec![
        "-c".into(),
        r#"cp "$1" "$REVU_STATE_PATH" || exit; export PATH="$2:$PATH"; shift 2; exec "$@""#.into(),
        "bench-offline".into(),
        {
            let custom = ctx.root().join("seed.db");
            if custom.is_file() {
                custom.into_os_string()
            } else {
                fixtures.join("bench.db").into_os_string()
            }
        },
        bin.into_os_string(),
        env!("CARGO_BIN_EXE_revu").into(),
        "--config".into(),
        config.into_os_string(),
        "bench".into(),
    ];
    argv.extend(args.iter().map(OsString::from));
    let argv: Vec<&OsStr> = argv.iter().map(OsString::as_os_str).collect();
    ctx.spawn_in("/bin/sh", &argv, ChildLimits::default(), &ctx.repo)
        .unwrap()
        .output()
        .unwrap()
}

fn fixture_gh(ctx: &TestContext) {
    use std::os::unix::fs::PermissionsExt;
    let bin = ctx.root().join("bin");
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/bench");
    fs::create_dir(&bin).unwrap();
    let file = bin.join("gh");
    fs::write(&file, "#!/bin/sh\nif [ \"$1:$2\" = api:graphql ]; then printf '%s\\n' called >> \"${0%/*}/calls\"; fi\n").unwrap();
    let mut script = fs::read(&file).unwrap();
    let fixture = fs::read(fixtures.join("fake-gh.sh")).unwrap();
    script.extend(&fixture[fixture.iter().position(|b| *b == b'\n').unwrap() + 1..]);
    fs::write(&file, script).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
    fs::copy(fixtures.join("threads.json"), bin.join("threads.json")).unwrap();
}

#[test]
fn bench_offline_invalid_targets_do_not_capture_and_repo_override_writes_only_selected_checkout() {
    let ctx = TestContext::new().unwrap();
    fixture_gh(&ctx);
    let log = ctx.root().join("bin/calls");
    let invalid = bench(&ctx, &["record", "0"]);
    assert_eq!(invalid.status.code(), Some(1));
    assert_eq!(invalid.stderr, b"PR number must be a positive integer\n");
    assert!(invalid.stdout.is_empty());
    let missing = bench(&ctx, &["record", "7"]);
    assert_eq!(missing.status.code(), Some(1));
    assert!(missing.stderr.is_empty());
    assert!(String::from_utf8_lossy(&missing.stdout).starts_with(
        "Benchmark record unavailable: git rev-parse --show-toplevel failed (exit 128):"
    ));
    let invalid_score = bench(&ctx, &["score", "7", "--json"]);
    assert_eq!(invalid_score.status.code(), Some(1));
    assert!(invalid_score.stderr.is_empty());
    let parsed: serde_json::Value = serde_json::from_slice(&invalid_score.stdout).unwrap();
    assert_eq!(parsed["status"], "unscorable");
    assert!(parsed["run_id"].is_null());
    ctx.git(&["init", "-b", "main"]).unwrap();
    let missing_origin = bench(&ctx, &["record", "7"]);
    assert_eq!(missing_origin.status.code(), Some(1));
    assert!(missing_origin.stderr.is_empty());
    assert_eq!(
        missing_origin.stdout,
        b"Benchmark record unavailable: git config --get remote.origin.url failed (exit 1): \n"
    );
    ctx.git(&[
        "remote",
        "add",
        "origin",
        "https://unavailable.test/owner/repo",
    ])
    .unwrap();
    let unsupported = bench(&ctx, &["record", "7"]);
    assert_eq!(unsupported.status.code(), Some(1));
    assert_eq!(unsupported.stdout, b"Benchmark record unavailable: unsupported GitHub origin: https://unavailable.test/owner/repo\n");
    assert!(unsupported.stderr.is_empty());
    assert!(!log.exists());
    assert!(!ctx.repo.join(".revu").exists());
    let alternate = TestContext::new().unwrap();
    alternate.git(&["init", "-b", "main"]).unwrap();
    alternate
        .git(&["remote", "add", "origin", "git@github.com:owner/repo.git"])
        .unwrap();
    let result = bench(
        &ctx,
        &["record", "7", "--repo", alternate.repo.to_str().unwrap()],
    );
    assert_eq!(
        result.status.code(),
        Some(0),
        "{} {}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(fs::read(log).unwrap(), b"called\ncalled\n");
    assert!(!ctx.repo.join(".revu").exists());
    assert!(
        alternate
            .repo
            .join(".revu/bench/owner/repo/7.yaml")
            .is_file()
    );
}

#[test]
fn bench_offline_score_refusals_never_capture() {
    use revu_engine::state::StateDb;
    let ctx = TestContext::new().unwrap();
    fixture_gh(&ctx);
    ctx.git(&["init", "-b", "main"]).unwrap();
    ctx.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"])
        .unwrap();
    let target = ctx.repo.join(".revu/bench/owner/repo/7.yaml");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    let check = |reason: &str| {
        let outcome = bench(&ctx, &["score", "7", "--json"]);
        assert_eq!(outcome.status.code(), Some(1));
        assert!(outcome.stderr.is_empty());
        let value: serde_json::Value = serde_json::from_slice(&outcome.stdout).unwrap();
        assert_eq!(value["reason"], reason);
        assert!(value["run_id"].is_null());
        assert_eq!(
            value["metrics"],
            serde_json::json!({"recall":null,"precision":null,"coverage":null})
        );
        assert!(value["golden_digest"].is_null());
    };
    check("golden unavailable: golden missing");
    fs::write(&target, b"entries: [}").unwrap();
    check("golden unavailable: invalid golden YAML");
    fs::File::create(&target)
        .unwrap()
        .set_len(16 * 1024 * 1024 + 1)
        .unwrap();
    check("golden unavailable: golden exceeds byte limit");
    let expected =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/bench_offline/score.yaml");
    fs::copy(expected, &target).unwrap();
    let seed = ctx.root().join("seed.db");
    fs::copy(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/bench/bench.db"),
        &seed,
    )
    .unwrap();
    let state = StateDb::open(&seed).unwrap();
    state
        .connection()
        .execute(
            "UPDATE benchmark_snapshots SET payload_json = '{' WHERE run_id = 'matching'",
            [],
        )
        .unwrap();
    drop(state);
    for args in [
        vec!["score", "7", "--json"],
        vec!["score", "7", "--run", "matching", "--json"],
    ] {
        let result = bench(&ctx, &args);
        assert_eq!(result.status.code(), Some(1));
        assert_eq!(result.stderr, b"corrupt benchmark snapshot\n");
        assert!(result.stdout.is_empty());
    }
    assert!(!ctx.root().join("bin/calls").exists());
}
