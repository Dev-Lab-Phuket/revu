use std::{fs, path::Path, process::Command};

use revu_core::test_support::TestContext;
use revu_engine::{
    feedback::missed_finding::{MissLocation, ProposeMiss, propose_miss},
    input::{
        recorded_input::{parse_recorded_run_input, recorded_run_input_digest},
        rerun::chunk_rerun_manifest_v3,
    },
    memory::learning_proposal::MissProposal,
    memory::learnings::LearningError,
    output::protocol::OutputEvent,
    state::{
        StateDb,
        db::transactions::{FinishRun, RunMetrics, StartRun},
    },
};
use serde_json::{Value, json};

const REPO: &str = "owner/repo";
const STAMP: &str = "2026-01-01T00:00:00.000Z";

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(repo)
        .args(args)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn append(db: &StateDb, id: &str, event: Value) {
    db.append_output_event(&OutputEvent::new(STAMP, id, &event).unwrap())
        .unwrap();
}

fn run(db: &mut StateDb, id: &str, head: &str, file: Option<&str>, count: Option<u32>) {
    db.start_run(StartRun {
        id,
        repo: REPO,
        pr: None,
        mode: "branch",
        started_at: Some(STAMP),
        pid: None,
        metrics: RunMetrics::default(),
    })
    .unwrap();
    let mut started = json!({"type":"run.started","mode":"branch","repo":REPO,"head_sha":head,"profile":"standard","reason":"fixture","plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}});
    if let Some(file) = file {
        let payload = json!({"version":1,"repo":REPO,"chunks":[{
            "source":{"mode":"branch","base_sha":head,"head_sha":head,"changed_files":[file],"hunks":[{"file":file,"new_start":1,"new_lines":1,"text":"@@ -1 +1 @@\n+new\n","added_lines":[1]}]},
            "chunk":{"id":"chunk-0","index":0,"total":1,"files":[file],"other_files":[]}
        }]}).to_string();
        let input = parse_recorded_run_input(payload.as_bytes()).unwrap();
        let digest = recorded_run_input_digest(&input).unwrap();
        db.connection()
            .execute(
                "INSERT INTO run_inputs VALUES (?1,?2,?3,?4,?5)",
                [id, REPO, &digest, &payload, STAMP],
            )
            .unwrap();
        started["rerun"] = json!({"chunks":[chunk_rerun_manifest_v3(&input,"chunk-0").unwrap()]});
    }
    append(db, id, started);
    if let Some(count) = count {
        db.finish_run(
            id,
            FinishRun {
                finished_at: Some(STAMP),
                ..FinishRun::default()
            },
        )
        .unwrap();
        append(
            db,
            id,
            json!({"type":"run.completed","stats":{"findings_n":count},"exit_code":0}),
        );
    }
}

fn propose(
    db: &StateDb,
    repo: &Path,
    id: &str,
    commit: &str,
) -> Result<MissProposal, LearningError> {
    propose_miss(
        db,
        ProposeMiss {
            repo: repo.to_str().unwrap(),
            repo_key: REPO,
            run_id: id,
            commit,
            location: MissLocation {
                file: "a.rs",
                line: 2,
                end_line: None,
            },
            source: "human",
            external_ref: "offline-1",
            title: "Guard",
            reason: "No emitted finding",
            evidence: "Observed locally",
            statement: None,
            stage: None,
            distinct: &[],
        },
    )
}

#[test]
fn ops_learnings_miss_immutable_evidence_scope_inventory_and_redaction() {
    let test = TestContext::new().unwrap();
    let repo = &test.repo;
    git(repo, &["init", "-q"]);
    fs::write(repo.join("a.rs"), "first\nBearer synthetic-example\nlast\n").unwrap();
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
    fs::write(repo.join("a.rs"), "working tree change is not evidence\n").unwrap();
    let mut db = StateDb::open(repo.join("state.db")).unwrap();
    for (id, file, count) in [
        ("inside", Some("a.rs"), Some(0)),
        ("outside", Some("other.rs"), Some(0)),
        ("unknown", None, Some(0)),
        ("wrong-count", None, Some(1)),
        ("running", None, None),
    ] {
        run(&mut db, id, &head, file, count);
    }
    assert!(
        propose(&db, repo, "inside", &head)
            .unwrap_err()
            .to_string()
            .contains("recorded new-side diff")
    );
    for (id, indicator) in [("outside", "out-of-scope"), ("unknown", "unknown")] {
        let proposal = propose(&db, repo, id, &head).unwrap();
        assert_eq!(proposal.as_json()["diagnosis"]["indicator"], indicator);
        assert_eq!(
            proposal.as_json()["snapshot"]["excerpt"],
            "first\nBearer [REDACTED]\nlast"
        );
        assert_eq!(proposal.as_json()["distinct_from"], json!([]));
        assert!(proposal.as_json().get("candidate").is_none());
    }
    assert!(
        propose(&db, repo, "wrong-count", &head)
            .unwrap_err()
            .to_string()
            .contains("final finding inventory")
    );
    assert!(
        propose(&db, repo, "running", &head)
            .unwrap_err()
            .to_string()
            .contains("running runs")
    );
    assert!(
        propose(&db, repo, "unknown", &"a".repeat(40))
            .unwrap_err()
            .to_string()
            .contains("immutable head mismatch")
    );
}
