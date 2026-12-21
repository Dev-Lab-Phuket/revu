use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use revu_core::test_support::{ChildLimits, TestContext, origin_git_shim};
use revu_engine::{
    output::protocol::OutputEvent,
    state::{
        StateDb,
        db::transactions::{FinishRun, RunMetrics, StartRun},
    },
};
use serde_json::{Value, json};

const REPO: &str = "fixture/repo";
const STAMP: &str = "2026-01-01T00:00:00.000Z";

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .current_dir(repo)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

fn cli(context: &TestContext, state: &Path, args: &[&str], code: i32) -> Value {
    cli_with_path(context, state, args, code, Path::new("/usr/bin"))
}

fn cli_with_path(
    context: &TestContext,
    state: &Path,
    args: &[&str],
    code: i32,
    bin: &Path,
) -> Value {
    // Keep one owned state path across children; the shim is opt-in per invocation.
    let mut command = vec![
        OsStr::new("-c"),
        OsStr::new(r#"export REVU_STATE_PATH="$1" PATH="$2:$PATH"; shift 2; exec "$@""#),
        OsStr::new("fixture"),
        state.as_os_str(),
        bin.as_os_str(),
        OsStr::new(env!("CARGO_BIN_EXE_revu")),
        OsStr::new("--config"),
        OsStr::new("config.toml"),
        OsStr::new("learnings"),
    ];
    command.extend(args.iter().map(OsStr::new));
    command.extend([OsStr::new("--repo"), OsStr::new("."), OsStr::new("--json")]);
    let mut child = context
        .spawn_in("/bin/sh", &command, ChildLimits::default(), &context.repo)
        .unwrap();
    let result = child.wait_output().unwrap();
    assert_eq!(
        result.status.code(),
        Some(code),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(result.stderr.is_empty());
    serde_json::from_slice(&result.stdout).unwrap()
}

fn fixture() -> (TestContext, PathBuf, String) {
    let test = TestContext::new().unwrap();
    let repo = &test.repo;
    git(repo, &["init", "-q"]);
    git(
        repo,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/fixture/repo.git",
        ],
    );
    fs::write(repo.join("a.rs"), "before\nkeep guard\nafter\n").unwrap();
    git(repo, &["add", "a.rs"]);
    git(
        repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "fixture",
        ],
    );
    let head = git(repo, &["rev-parse", "HEAD"]);
    fs::write(
        repo.join("config.toml"),
        format!(
            "[[repos]]\npath = {:?}\nlearnings = \"repo\"\n",
            repo.to_str().unwrap()
        ),
    )
    .unwrap();
    let state = test.root().join("workflow.db");
    let mut db = StateDb::open(&state).unwrap();
    for (run, count) in [("local-finding", 1), ("zero-findings", 0)] {
        db.start_run(StartRun {
            id: run,
            repo: REPO,
            pr: None,
            mode: "branch",
            started_at: Some(STAMP),
            pid: None,
            metrics: RunMetrics::default(),
        })
        .unwrap();
        let append = |db: &StateDb, event: Value| {
            db.append_output_event(&OutputEvent::new(STAMP, run, &event).unwrap())
                .unwrap()
        };
        append(
            &db,
            json!({"type":"run.started","mode":"branch","repo":REPO,"head_sha":head,"profile":"standard","reason":"fixture","plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}}),
        );
        if count == 1 {
            append(
                &db,
                json!({"type":"finding.added","finding":{"id":"f1","source":"correctness","kind":"bug","severity":"high","file":"a.rs","line":2,"title":"Guard","body":"Existing guard","confidence":1,"verdict":"real","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}),
            );
        }
        db.finish_run(
            run,
            FinishRun {
                finished_at: Some(STAMP),
                metrics: RunMetrics {
                    findings_n: Some(count),
                    ..RunMetrics::default()
                },
                ..FinishRun::default()
            },
        )
        .unwrap();
        append(
            &db,
            json!({"type":"run.completed","stats":{"findings_n":count},"exit_code":0}),
        );
    }
    drop(db);
    (test, state, head)
}

#[test]
fn ops_learnings_cli_proposal_confirm_and_offline_replay() {
    let (test, state, _) = fixture();
    let learning = test.repo.join(".revu/learnings.yaml");
    let proposed = cli(
        &test,
        &state,
        &[
            "propose",
            "local-finding",
            "f1",
            "--reason",
            "Not a bug",
            "--evidence",
            "The code is guarded",
            "--statement",
            "Respect the guard",
        ],
        0,
    );
    assert_eq!(proposed["version"], 1);
    assert_eq!(proposed["status"], "proposed");
    assert_eq!(proposed["expectedRevision"], 0);
    assert_eq!(proposed["candidate"]["pattern"], "a.rs");
    let digest = proposed["digest"].as_str().unwrap();
    fs::write(test.repo.join("proposal.json"), proposed.to_string()).unwrap();
    assert!(!learning.exists());
    let failed = cli(
        &test,
        &state,
        &["apply", "proposal.json", "--confirm", "incorrect"],
        1,
    );
    assert_eq!(
        failed,
        json!({"version":1,"status":"failed","error":"--confirm must equal the exact proposal digest","exitCode":1})
    );
    assert!(!learning.exists());
    let apply = ["apply", "proposal.json", "--confirm", digest];
    let bin = test.root().join("slow-git");
    origin_git_shim(&bin, "exec /bin/sleep 30").unwrap();
    let failed = cli_with_path(&test, &state, &apply, 1, &bin);
    assert_eq!(failed["exitCode"], 1);
    let error = failed["error"].as_str().unwrap();
    assert!(
        error.starts_with("cannot resolve repository identity: git timed out"),
        "{error}"
    );
    assert!(error.ends_with("config --get remote.origin.url"), "{error}");

    let set_origin = |url| git(&test.repo, &["config", "remote.origin.url", url]);
    set_origin("https://github.com/other/repo");
    assert_eq!(
        cli(&test, &state, &apply, 1)["error"],
        "proposal repository mismatch"
    );
    assert!(!learning.exists());
    let snapshot = StateDb::open_read_only(&state).unwrap();
    let db = snapshot.state();
    assert_eq!(
        db.triage_request_phase(&format!("cli:{digest}")).unwrap(),
        None
    );
    let saved = db.read_local_finding(REPO, "local-finding", "f1").unwrap();
    assert_eq!(saved.revision, 0);
    drop(snapshot);
    set_origin("https://github.com/fixture/repo.git");
    let applied = cli(&test, &state, &apply, 0);
    assert_eq!(applied["version"], 1);
    assert_eq!(applied["phase"], "committed");
    assert_eq!(applied["retention"], "local-only");
    assert_eq!(applied["replay"], false);
    assert_eq!(applied["revision"], 1);
    let bytes = fs::read(&learning).unwrap();
    let replayed = cli(
        &test,
        &state,
        &["apply", "proposal.json", "--confirm", digest],
        0,
    );
    assert_eq!(replayed["replay"], true);
    assert_eq!(replayed["actionId"], applied["actionId"]);
    assert_eq!(fs::read(learning).unwrap(), bytes);
}

#[test]
fn ops_learnings_cli_record_only_miss_is_committed_and_listed_without_guidance() {
    let (test, state, head) = fixture();
    let learning = test.repo.join(".revu/learnings.yaml");
    let proposal = cli(
        &test,
        &state,
        &[
            "propose-miss",
            "zero-findings",
            "--file",
            "a.rs",
            "--line",
            "2",
            "--commit",
            &head,
            "--source",
            "human",
            "--external-ref",
            "fixture-1",
            "--title",
            "Guard",
            "--reason",
            "Reported locally",
            "--evidence",
            "Inspect immutable line two",
        ],
        0,
    );
    assert_eq!(proposal["version"], 1);
    assert_eq!(proposal["status"], "proposed");
    assert_eq!(proposal["type"], "missed-finding");
    assert!(proposal.get("candidate").is_none());
    assert!(!test.root().join("missed-findings").exists());
    let digest = proposal["digest"].as_str().unwrap();
    fs::write(test.repo.join("proposal.json"), proposal.to_string()).unwrap();
    let committed = cli(
        &test,
        &state,
        &["apply-miss", "proposal.json", "--confirm", digest],
        0,
    );
    assert_eq!(committed["status"], "committed");
    assert_eq!(committed["replay"], false);
    assert!(committed["learning_id"].is_null());
    assert!(!learning.exists());
    let record: Value =
        serde_json::from_slice(&fs::read(committed["record"].as_str().unwrap()).unwrap()).unwrap();
    assert_eq!(record["proposal"], proposal);
    assert!(record["learning_id"].is_null());
    assert_eq!(
        cli(&test, &state, &["list-misses"], 0),
        json!({"version":1,"status":"listed","records":[record],"pending":[],"exitCode":0})
    );
    fs::remove_file(&state).unwrap();
    let replay = cli(
        &test,
        &state,
        &["apply-miss", "proposal.json", "--confirm", digest],
        0,
    );
    assert_eq!(replay["replay"], true);
    assert!(!state.exists());
    assert!(!learning.exists());
}
