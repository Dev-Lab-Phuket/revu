use revu_core::test_support::{ChildLimits, TestContext};
use std::ffi::OsStr;
use std::fs;
use std::process::Output;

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

#[test]
fn invalid_forms_never_reach_the_deferred_dispatch() {
    for (args, diagnostic) in [
        (&["pr"][..], "error: missing required argument 'number'\n"),
        (
            &["auth", "login"],
            "error: missing required argument 'provider'\n",
        ),
        (
            &["prune", "--compact"],
            "--compact/--confirm require --database\n",
        ),
        (&["pr", "invalid"], "PR number must be a positive integer\n"),
    ] {
        let output = invoke(args);
        assert_eq!(output.status.code(), Some(1), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        assert_eq!(output.stderr, diagnostic.as_bytes(), "{args:?}");
    }
}
