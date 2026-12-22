use std::{ffi::OsStr, fs, process::Output};

use revu_core::test_support::{ChildLimits, TestContext};
use revu_engine::state::{
    StateDb,
    db::transactions::{FinishRun, RunResult, RunStatus, StartRun},
};
use serde_json::{Value, json};

const REPO: &str = "owner/repo";
const BASE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER: &str = "cccccccccccccccccccccccccccccccccccccccc";
const SAVED_EVENT_HEAD: &str = "dddddddddddddddddddddddddddddddddddddddd";
const OLD: &str = "2020-01-01T00:00:00.000Z";
const NEWER: &str = "2020-01-02T00:00:00.000Z";
const SAVED: &str =
    "{\"run\":{\"id\":\"saved-z\"},\"findings\":[{\"title\":\"Café\"}],\"exit_code\":1}\n";

fn cli(ctx: &TestContext, args: &[&str]) -> Output {
    let mut command = vec![
        OsStr::new("-c"),
        OsStr::new(
            r#"export REVU_STATE_PATH="$1" XDG_CACHE_HOME="$HOME" XDG_STATE_HOME="$HOME"; shift; exec "$@""#,
        ),
        OsStr::new("runs-result"),
        ctx.state.as_os_str(),
        OsStr::new(env!("CARGO_BIN_EXE_revu")),
    ];
    command.extend(args.iter().map(OsStr::new));
    ctx.spawn_in("/bin/sh", &command, ChildLimits::default(), &ctx.repo)
        .unwrap()
        .output()
        .unwrap()
}

fn find(ctx: &TestContext, repo: &str, mode: &str, base: &str, head: &str) -> Output {
    cli(
        ctx,
        &[
            "runs", "find", "--mode", mode, "--base", base, "--head", head, "--repo", repo,
        ],
    )
}

fn success(output: &Output) -> &str {
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty(), "{:?}", output.stderr);
    std::str::from_utf8(&output.stdout).unwrap()
}

fn failure(output: &Output, diagnostic: &str) {
    assert_ne!(output.status.code(), Some(0));
    assert!(output.status.code().is_some(), "terminated by signal");
    assert!(output.stdout.is_empty(), "{:?}", output.stdout);
    assert!(
        String::from_utf8_lossy(&output.stderr).contains(diagnostic),
        "{:?}",
        output.stderr
    );
}

fn seed(db: &mut StateDb, id: &str, status: RunStatus, finished_at: &str, saved: bool) {
    db.start_run(StartRun {
        id,
        repo: REPO,
        pr: None,
        mode: "branch",
        started_at: Some(OLD),
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    if status != RunStatus::Running {
        db.finish_run(
            id,
            FinishRun {
                status,
                finished_at: Some(finished_at),
                result: saved.then_some(RunResult {
                    base_sha: BASE,
                    head_sha: HEAD,
                    stdout_json: SAVED,
                }),
                ..Default::default()
            },
        )
        .unwrap();
    }
}

fn event(db: &StateDb, id: &str, sequence: i64, mode: &str, head: &str) {
    let payload =
        json!({"type":"run.started", "mode":mode, "repo":REPO, "base_sha":BASE, "head_sha":head});
    db.connection()
        .execute(
            "INSERT INTO run_events VALUES (?1, ?2, ?3)",
            (id, sequence, payload.to_string()),
        )
        .unwrap();
}

#[test]
fn runs_result_find_uses_saved_identity_and_prefers_newest_then_id() {
    let ctx = TestContext::new().unwrap();
    let mut db = StateDb::open(&ctx.state).unwrap();
    for (id, stamp) in [
        ("saved-a", NEWER),
        ("saved-z", NEWER),
        ("saved-zz-older", OLD),
    ] {
        seed(&mut db, id, RunStatus::Completed, stamp, true);
        event(&db, id, 1, "branch", SAVED_EVENT_HEAD);
    }
    seed(
        &mut db,
        "newer-legacy",
        RunStatus::Completed,
        "2020-01-03T00:00:00.000Z",
        false,
    );
    event(&db, "newer-legacy", 1, "branch", HEAD);
    assert_eq!(
        success(&find(&ctx, "Owner/Repo", "branch", BASE, HEAD)),
        format!(
            "{}\n",
            json!({"run": {"id":"saved-z", "repo":REPO, "mode":"branch", "base_sha":BASE, "head_sha":HEAD, "status":"completed", "finished_at":NEWER, "result_available":true}})
        )
    );
    for (repo, mode, base, head) in [
        ("owner/other", "branch", BASE, HEAD),
        (REPO, "commit", BASE, HEAD),
        (REPO, "branch", OTHER, HEAD),
        (REPO, "branch", BASE, OTHER),
        (REPO, "branch", BASE, SAVED_EVENT_HEAD),
    ] {
        assert_eq!(
            success(&find(&ctx, repo, mode, base, head)),
            "{\"run\":null}\n"
        );
    }
    let replay = cli(&ctx, &["runs", "result", "saved-z"]);
    assert_eq!(success(&replay), SAVED);
    assert_eq!(
        serde_json::from_slice::<Value>(&replay.stdout).unwrap()["exit_code"],
        1
    );
}

#[test]
fn runs_result_find_uses_parent_repo_unless_leaf_overrides_it() {
    let ctx = TestContext::new().unwrap();
    ctx.git(&["init"]).unwrap();
    ctx.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/other.git",
    ])
    .unwrap();
    let mut db = StateDb::open(&ctx.state).unwrap();
    seed(&mut db, "saved-z", RunStatus::Completed, NEWER, true);

    let lookup = ["find", "--mode", "branch", "--base", BASE, "--head", HEAD];
    let output = find(&ctx, REPO, "branch", BASE, HEAD);
    let expected = success(&output);
    assert_eq!(
        serde_json::from_str::<Value>(expected).unwrap()["run"]["id"],
        "saved-z"
    );
    assert_eq!(
        success(&cli(&ctx, &[&["runs"][..], &lookup].concat())),
        "{\"run\":null}\n"
    );
    assert_eq!(
        success(&cli(
            &ctx,
            &[&["runs", "--repo", REPO][..], &lookup].concat()
        )),
        expected
    );
    assert_eq!(
        success(&cli(
            &ctx,
            &[
                &["runs", "--repo", "owner/other"][..],
                &lookup,
                &["--repo", REPO]
            ]
            .concat()
        )),
        expected
    );
}

#[test]
fn runs_result_legacy_reads_only_first_event_and_excludes_unfinished_runs() {
    let ctx = TestContext::new().unwrap();
    let mut db = StateDb::open(&ctx.state).unwrap();
    for (id, status, saved) in [
        ("running", RunStatus::Running, false),
        ("failed", RunStatus::Failed, false),
        ("partial", RunStatus::Partial, true),
        ("refused", RunStatus::Refused, true),
        ("aborted", RunStatus::Aborted, false),
    ] {
        seed(&mut db, id, status, NEWER, saved);
        event(&db, id, 1, "branch", HEAD);
    }
    for (id, first_mode, first_head) in [
        ("later-only", "branch", OTHER),
        ("changes", "changes", HEAD),
        ("no-finish", "branch", HEAD),
    ] {
        seed(&mut db, id, RunStatus::Completed, NEWER, false);
        event(&db, id, 1, first_mode, first_head);
        event(&db, id, 2, "branch", HEAD);
    }
    db.connection()
        .execute(
            "UPDATE runs SET finished_at = NULL WHERE id = 'no-finish'",
            [],
        )
        .unwrap();
    assert_eq!(
        success(&find(&ctx, REPO, "branch", BASE, HEAD)),
        "{\"run\":null}\n"
    );
    for id in ["legacy-a", "legacy-z"] {
        seed(&mut db, id, RunStatus::Completed, OLD, false);
        event(&db, id, 1, "branch", HEAD);
    }
    let output = find(&ctx, REPO, "branch", BASE, HEAD);
    let matched: Value = serde_json::from_str(success(&output)).unwrap();
    assert_eq!(matched["run"]["id"], "legacy-z");
    assert_eq!(matched["run"]["result_available"], false);
    failure(
        &cli(&ctx, &["runs", "result", "legacy-z"]),
        "no saved result",
    );

    // A pre-upgrade database is readable without creating the additive table.
    db.connection()
        .execute_batch("DROP TABLE run_results")
        .unwrap();
    assert_eq!(
        success(&find(&ctx, REPO, "branch", BASE, HEAD)),
        success(&output)
    );
    failure(
        &cli(&ctx, &["runs", "result", "legacy-z"]),
        "no saved result",
    );
    assert!(
        !db.connection()
            .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'run_results'")
            .unwrap()
            .exists([])
            .unwrap()
    );
}

#[test]
fn runs_result_input_and_state_errors_do_not_write_stdout() {
    let ctx = TestContext::new().unwrap();
    assert_eq!(
        success(&find(&ctx, REPO, "branch", BASE, HEAD)),
        "{\"run\":null}\n"
    );
    assert!(!ctx.state.exists());
    drop(StateDb::open(&ctx.state).unwrap());
    failure(
        &cli(&ctx, &["runs", "result", "unknown"]),
        "no saved result",
    );
    failure(&cli(&ctx, &["runs", "result", "bad\nid"]), "invalid run id");
    failure(&find(&ctx, REPO, "pr", BASE, HEAD), "--mode");
    failure(&find(&ctx, REPO, "branch", "HEAD", HEAD), "--base");
    failure(&find(&ctx, REPO, "branch", BASE, &HEAD[..12]), "--head");
    failure(&find(&ctx, "repo", "branch", BASE, HEAD), "invalid repo");
    assert_eq!(
        success(&find(&ctx, REPO, "branch", &BASE.repeat(2)[..64], HEAD)),
        "{\"run\":null}\n"
    );
    fs::write(&ctx.state, b"not SQLite").unwrap();
    failure(&find(&ctx, REPO, "branch", BASE, HEAD), "database");
    assert_eq!(fs::read(&ctx.state).unwrap(), b"not SQLite");
}
