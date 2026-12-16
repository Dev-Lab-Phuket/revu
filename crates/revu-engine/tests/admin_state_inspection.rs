use revu_engine::state::{StateDb, run_inspection::inspect_run};
use serde_json::{Value, json};

const STAMP: &str = "2026-05-01T00:00:00.000Z";

fn review() -> (tempfile::TempDir, StateDb) {
    let root = tempfile::tempdir().unwrap();
    let state = StateDb::open(root.path().join("state.db")).unwrap();
    state.connection().execute("INSERT INTO runs(id, repo, mode, started_at, failed) VALUES ('run', 'o/r', 'branch', ?, 1)", [STAMP]).unwrap();
    (root, state)
}

#[test]
fn admin_state_inspection_corruption_does_not_leak_later_or_other_run_data() {
    let (_root, state) = review();
    let db = state.connection();
    let save = |seq, value: &Value| {
        db.execute(
            "INSERT INTO run_events VALUES ('run', ?, ?)",
            (seq, value.to_string()),
        )
        .unwrap()
    };
    save(
        1,
        &json!({"type":"run.skipped","ts":STAMP,"run_id":"run","reason":"Bearer sentinel"}),
    );
    save(
        2,
        &json!({"type":"run.skipped","ts":STAMP,"run_id":"another-run","reason":"other-run-data"}),
    );
    let inspection = inspect_run(&state, "run", false).unwrap().unwrap();
    assert_eq!(
        inspection["events"],
        json!({"status":"unavailable-or-corrupt","capped":false,"rows":[]})
    );
    assert_eq!(inspection["failure_diagnostics"]["incomplete"], true);
    assert_eq!(inspection["failure_diagnostics"]["unavailable"], 1);
    assert!(!inspection.to_string().contains("other-run-data"));
    assert!(inspect_run(&state, "another-run", true).unwrap().is_none());
}

#[test]
fn admin_state_inspection_caps_events_files_and_retained_responses() {
    let (_root, state) = review();
    let db = state.connection();
    let valid = json!({"type":"run.started","ts":STAMP,"run_id":"run","mode":"branch","repo":"o/r","profile":"standard","reason":"private",
        "plan":{"reviewers":["correctness"],"chunks":1,"samples":{"correctness":1},"review_runs":1,"verify":false},"rerun":{"chunks":[null,{"version":2,"chunk":{"id":"one","files":vec!["path"; 1001],"source":"never-project-source"}}]}});
    db.execute(
        "INSERT INTO run_events VALUES ('run', 1, ?)",
        [valid.to_string()],
    )
    .unwrap();
    let skip = json!({"type":"run.skipped","ts":STAMP,"run_id":"run","reason":"Bearer private"});
    db.execute("WITH RECURSIVE ids(i) AS (VALUES (2) UNION ALL SELECT i+1 FROM ids WHERE i < 1001) INSERT INTO run_events SELECT 'run', i, ? FROM ids", [skip.to_string()]).unwrap();
    db.execute("WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM ids WHERE i < 1001) INSERT INTO reviewer_outputs SELECT 'run', printf('task-%04d',i), CASE WHEN i=1 THEN ? ELSE 'retained' END, 0, 0 FROM ids", [format!("Bearer sentinel {}", "å".repeat(9000))]).unwrap();
    let included = inspect_run(&state, "run", true).unwrap().unwrap();
    assert_eq!(included["events"]["capped"], true);
    assert_eq!(included["events"]["rows"].as_array().unwrap().len(), 1000);
    assert_eq!(included["failure_diagnostics"]["incomplete"], true);
    assert_eq!(included["chunks"][0]["unavailable"], "input-corrupt");
    assert_eq!(
        included["chunks"][1]["files"].as_array().unwrap().len(),
        1000
    );
    assert!(!included.to_string().contains("never-project-source"));
    assert_eq!(included["reviewer_outputs"]["capped"], true);
    let rows = included["reviewer_outputs"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1000);
    assert_eq!(rows[0]["truncated"], true);
    let text = rows[0]["text"].as_str().unwrap();
    assert!(text.starts_with("Bearer [REDACTED]"));
    assert!(text.len() <= 16 * 1024);
    let off = inspect_run(&state, "run", false).unwrap().unwrap();
    assert!(off["reviewer_outputs"].get("rows").is_none());
}

#[test]
fn admin_state_inspection_separates_expired_from_unrecorded_artifacts() {
    let (_root, state) = review();
    let db = state.connection();
    let digest = "a".repeat(64);
    let reference = revu_engine::input::rerun::rerun_manifest_v3_digest(&digest, "chunk");
    let event = json!({"type":"run.started","ts":STAMP,"run_id":"run","mode":"branch","repo":"o/r","profile":"standard","reason":"test",
        "plan":{"reviewers":["correctness"],"chunks":1,"samples":{"correctness":1},"review_runs":1,"verify":false},"rerun":{"chunks":[{"version":3,"input_ref":digest,"digest":reference,"chunk_id":"chunk"}]}});
    db.execute(
        "INSERT INTO run_events VALUES ('run', 1, ?)",
        [event.to_string()],
    )
    .unwrap();
    let result = inspect_run(&state, "run", true).unwrap().unwrap();
    assert_eq!(result["chunks"][0]["unavailable"], "input-not-recorded");
    assert_eq!(result["reviewer_outputs"]["rows"], json!([]));
    db.execute(
        "INSERT INTO run_inputs VALUES ('run', 'o/r', ?, 'corrupt', ?)",
        (&digest, STAMP),
    )
    .unwrap();
    let result = inspect_run(&state, "run", true).unwrap().unwrap();
    assert_eq!(result["chunks"][0]["unavailable"], "input-corrupt");
    for artifact in ["run_inputs", "reviewer_outputs"] {
        db.execute(
            "INSERT INTO artifact_expiry VALUES ('run', ?, ?)",
            (artifact, STAMP),
        )
        .unwrap();
    }
    let result = inspect_run(&state, "run", true).unwrap().unwrap();
    assert_eq!(result["chunks"][0]["unavailable"], "artifacts-expired");
    assert_eq!(
        result["reviewer_outputs"]["unavailable"],
        "artifacts-expired"
    );
}
