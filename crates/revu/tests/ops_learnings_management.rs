use std::{ffi::OsStr, fs, path::Path, process::Command};

use revu_core::test_support::{ChildLimits, TestContext, origin_git_shim, shell_fixture};

const REVIEW: &str = "- id: L-0001\n  kind: rule\n  scope: file\n  pattern: src/a.rs\n  rule_id: primary\n  aliases: [legacy]\n  statement: Existing review guidance\n  source: {pr: 7, thread: review-thread, author: local}\n  hits: 0\n  last_hit: null\n  created: '2026-01-01T00:00:00.000Z'\n";
const SCAN: &str = "- id: L-0001\n  kind: rule\n  scope: file\n  pattern: a.rs\n  rule_id: scan\n  statement: Scan guidance\n  source: {pr: 0, thread: scan-thread, author: local, origin: cli}\n  hits: 0\n  last_hit: null\n  created: '2026-01-01T00:00:00.000Z'\n";

fn git(repo: &Path, args: &[&str]) {
    let status = Command::new("git")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .current_dir(repo)
        .args(args)
        .status()
        .unwrap();
    assert!(status.success());
}

fn run(context: &TestContext, arguments: &[&str]) -> (i32, String, String) {
    let args: Vec<_> = arguments.iter().map(OsStr::new).collect();
    let mut child = context
        .spawn_in(
            env!("CARGO_BIN_EXE_revu"),
            &args,
            ChildLimits::default(),
            &context.repo,
        )
        .unwrap();
    let outcome = child.wait_output().unwrap();
    (
        outcome.status.code().unwrap(),
        String::from_utf8(outcome.stdout).unwrap(),
        String::from_utf8(outcome.stderr).unwrap(),
    )
}

#[test]
fn ops_learnings_cli_lists_bare_repository_by_origin() {
    let test = TestContext::new().unwrap();
    test.git(&["init", "--bare", "-q"]).unwrap();
    let origin = "https://github.com/fixture/repo.git";
    test.git(&["config", "remote.origin.url", origin]).unwrap();
    let config = test.root().join("config.toml");
    fs::write(&config, "").unwrap();
    let bin = test.root().join("bin");
    let store = test.xdg_config.join("revu/learnings");
    fs::create_dir_all(&store).unwrap();
    fs::write(store.join("fixture~repo.yaml"), REVIEW).unwrap();

    let origin_error = "git config --get remote.origin.url failed (exit 128): origin unavailable";
    let root_error = "git rev-parse --show-toplevel failed (exit 128): root unavailable";
    for error in [None, Some(origin_error), Some(root_error)] {
        if error == Some(origin_error) {
            origin_git_shim(&bin, "printf 'origin unavailable\\n' >&2; exit 128").unwrap();
        } else if error == Some(root_error) {
            let script = "printf 'root unavailable\\n' >&2; exit 128";
            shell_fixture(&bin.join("git"), script).unwrap();
        }
        let args = [
            OsStr::new("-c"),
            OsStr::new(r#"export PATH="$1:$PATH" XDG_CONFIG_HOME="$2"; shift 2; exec "$@""#),
            OsStr::new("bare-learnings"),
            bin.as_os_str(),
            test.xdg_config.as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
            OsStr::new("--config"),
            config.as_os_str(),
            OsStr::new("learnings"),
            OsStr::new("list"),
        ];
        let output = test
            .spawn_in("/bin/sh", &args, ChildLimits::default(), &test.repo)
            .unwrap()
            .output()
            .unwrap();
        if let Some(error) = error {
            assert_eq!(output.status.code(), Some(1), "{output:?}");
            assert!(output.stdout.is_empty());
            assert_eq!(
                String::from_utf8(output.stderr).unwrap().trim_end(),
                format!("cannot resolve repository identity: {error}")
            );
        } else {
            assert_eq!(output.status.code(), Some(0), "{output:?}");
            assert_eq!(
                output.stdout,
                b"L-0001\tfile\tsrc/a.rs\tprimary\t0\t-\tPR #7\tExisting review guidance\n"
            );
            assert!(output.stderr.is_empty());
        }
    }
}

#[test]
fn ops_learnings_cli_store_isolation_primary_filter_and_edit_preservation() {
    let test = TestContext::new().unwrap();
    let root = &test.repo;
    git(root, &["init", "-q"]);
    git(
        root,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/fixture/repo.git",
        ],
    );
    let scan = root.join("src");
    fs::create_dir_all(root.join(".revu")).unwrap();
    fs::create_dir_all(scan.join(".revu")).unwrap();
    let config = format!(
        "[[repos]]\npath = {:?}\nlearnings = \"repo\"\n[[repos]]\npath = {:?}\nlearnings = \"repo\"\n",
        root.to_str().unwrap(),
        scan.to_str().unwrap()
    );
    fs::write(root.join("config.toml"), config).unwrap();
    let review = root.join(".revu/learnings.yaml");
    let scanned = scan.join(".revu/learnings.yaml");
    fs::write(&review, REVIEW).unwrap();
    fs::write(&scanned, SCAN).unwrap();
    assert_eq!(
        run(
            &test,
            &[
                "--config",
                "config.toml",
                "learnings",
                "list",
                "--repo",
                "src"
            ]
        ),
        (
            0,
            "L-0001\tfile\tsrc/a.rs\tprimary\t0\t-\tPR #7\tExisting review guidance\n".into(),
            String::new()
        )
    );
    assert_eq!(
        run(
            &test,
            &[
                "--config",
                "config.toml",
                "learnings",
                "list",
                "--repo",
                "src",
                "--scan"
            ]
        ),
        (
            0,
            "L-0001\tfile\ta.rs\tscan\t0\t-\tlocal CLI\tScan guidance\n".into(),
            String::new()
        )
    );
    assert_eq!(
        run(
            &test,
            &[
                "--config",
                "config.toml",
                "learnings",
                "list",
                "--rule",
                "legacy"
            ]
        ),
        (0, "No learnings\n".into(), String::new())
    );
    for edits in [
        vec!["--scope", "file", "--pattern", "src/a.rs"],
        vec![
            "--statement",
            "New",
            "--scope",
            "repo",
            "--pattern",
            "src/a.rs",
        ],
        vec![
            "--statement",
            "New",
            "--scope",
            "file",
            "--pattern",
            "src/a.rs",
            "--rule",
            "legacy",
        ],
    ] {
        let mut args = vec!["--config", "config.toml", "learnings", "edit", "L-0001"];
        args.extend(edits);
        assert_eq!(run(&test, &args).0, 1);
        assert_eq!(fs::read(&review).unwrap(), REVIEW.as_bytes());
    }
    let edited = run(
        &test,
        &[
            "--config",
            "config.toml",
            "learnings",
            "edit",
            "L-0001",
            "--statement",
            "New guidance",
            "--scope",
            "file",
            "--pattern",
            "src/a.rs",
        ],
    );
    assert_eq!(
        edited,
        (0, "Updated learning L-0001\n".into(), String::new())
    );
    let updated = fs::read_to_string(&review).unwrap();
    assert!(updated.contains("legacy"));
    assert!(updated.contains("New guidance"));
    assert_eq!(fs::read(&scanned).unwrap(), SCAN.as_bytes());
    assert_eq!(
        run(
            &test,
            &[
                "--config",
                "config.toml",
                "learnings",
                "rm",
                "L-0001",
                "--repo",
                "src",
                "--scan"
            ]
        ),
        (0, "Removed learning L-0001\n".into(), String::new())
    );
    assert_eq!(fs::read_to_string(&review).unwrap(), updated);
    assert_eq!(
        run(
            &test,
            &[
                "--config",
                "config.toml",
                "learnings",
                "list",
                "--repo",
                "src",
                "--scan"
            ]
        ),
        (0, "No learnings\n".into(), String::new())
    );
    fs::write(&review, format!("{REVIEW}- id: deliberately-invalid\n")).unwrap();
    let mixed = run(&test, &["--config", "config.toml", "learnings", "list"]);
    assert_eq!(
        mixed,
        (
            0,
            "L-0001\tfile\tsrc/a.rs\tprimary\t0\t-\tPR #7\tExisting review guidance\n".into(),
            String::new()
        )
    );
}
