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
fn documentation_decisions_are_private_and_optional() {
    let (_root, state) = review();
    assert!(
        inspect_run(&state, "run", true)
            .unwrap()
            .unwrap()
            .get("documentation_decisions")
            .is_none()
    );
    for (index, outcome) in [
        "repository_only",
        "evidence_accepted",
        "kept_without_lookup",
        "removed",
    ]
    .iter()
    .enumerate()
    {
        state.put_reviewer_output("run", &format!("documentation-decision-{outcome}-{index:08}"),
            &json!({"id":index,"file":"private.rs","line":7,"title":"example premise","outcome":outcome,"verdict":"real","reason":"fixture"}).to_string(), None).unwrap();
    }
    assert!(state.list_reviewer_outputs("run").unwrap().is_empty());
    let counts = inspect_run(&state, "run", false).unwrap().unwrap();
    assert!(!counts.to_string().contains("private.rs"));
    assert!(counts["documentation_decisions"].get("rows").is_none());
    assert_eq!(counts["documentation_decisions"]["counts"]["removed"], 1);
    let private = inspect_run(&state, "run", true).unwrap().unwrap();
    let rows = private["documentation_decisions"]["rows"]
        .as_array()
        .unwrap();
    assert_eq!(rows.len(), 4);
    assert!(rows.iter().all(|r| r["file"] == "private.rs"));
    assert_eq!(rows.iter().filter(|r| r["outcome"] == "removed").count(), 1);
}

#[test]
fn oversized_documentation_decision_remains_inspectable() {
    let (_root, state) = review();
    let decision = json!({
        "id": "finding-1", "file": "src/lib.rs", "line": 7, "title": "界".repeat(5500),
        "verdict": "real", "outcome": "kept_without_lookup", "reason": "disabled"
    });
    state
        .put_reviewer_output(
            "run",
            "documentation-decision-kept_without_lookup-0000",
            &decision.to_string(),
            None,
        )
        .unwrap();
    let private = inspect_run(&state, "run", true).unwrap().unwrap();
    let decisions = &private["documentation_decisions"];
    assert_eq!(decisions["counts"]["kept_without_lookup"], 1);
    let rows = decisions["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    for key in ["id", "file", "line", "verdict", "outcome", "reason"] {
        assert_eq!(rows[0][key], decision[key]);
    }
    assert!(rows[0]["title"].as_str().unwrap().starts_with('界'));
    assert!(rows[0].to_string().len() <= 16384);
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

// Production stores checkpoints below the public event range.
fn checkpoint(state: &StateDb, offset: i64, stage: &str, counts: Value) {
    let sequence = 1 - offset;
    let event = json!({"type":"memory.checkpoint",
        "stage":format!("memory-diagnostics:{stage}"),"counts":counts});
    state
        .connection()
        .execute(
            "INSERT INTO run_events VALUES ('run', ?, ?)",
            (sequence, event.to_string()),
        )
        .unwrap();
}

#[test]
fn admin_state_inspection_projects_observed_memory_without_inferring_from_events() {
    let (_root, state) = review();
    let other = state.connection();
    other
        .execute(
            "INSERT INTO runs(id, repo, mode, started_at) VALUES ('other', 'o/r', 'branch', ?)",
            [STAMP],
        )
        .unwrap();
    let recall = json!({"selected_queries":2,
        "review":{"attempted_requests":2,"returned_hits":3,"usable_hits":1}});
    checkpoint(&state, 1, "recall", recall.clone());
    other.execute("INSERT INTO run_events VALUES ('run', 2, ?)", [json!({
        "type":"task.reused","ts":STAMP,"run_id":"run","reviewer":"correctness","chunk":0,"sample":1
    }).to_string()]).unwrap();
    let reviewer = json!({"fresh_submissions":0,"uncertain_submissions":0,
        "rendered_hits":{"review":0}});
    checkpoint(&state, 3, "reviewer", reviewer.clone());
    other.execute("INSERT INTO run_events VALUES ('run', 4, ?)", [json!({
        "type":"run.completed","ts":STAMP,"run_id":"run","stats":{"findings_n":0},"exit_code":0,"status":"partial"
    }).to_string()]).unwrap();
    other
        .execute(
            "INSERT INTO run_events VALUES ('other', 1, ?)",
            [json!({
                "type":"run.skipped","ts":STAMP,"run_id":"other","reason":"nothing in scope"
            })
            .to_string()],
        )
        .unwrap();

    let result = inspect_run(&state, "run", false).unwrap().unwrap();
    assert_eq!(result["schema"], 1);
    assert_eq!(
        result["memory_diagnostics"],
        json!({
            "recall":recall,"reviewer":reviewer,"retention":null
        })
    );
    assert_eq!(
        result["events"]["rows"],
        json!([
            {"sequence":2,"type":"task.reused","ts":STAMP,"reviewer":"correctness","chunk":0,"sample":1,"status":"reused"},
            {"sequence":4,"type":"run.completed","ts":STAMP}
        ])
    );
    let skipped = inspect_run(&state, "other", false).unwrap().unwrap();
    assert_eq!(skipped["events"]["rows"][0]["type"], "run.skipped");
    assert_eq!(
        skipped["memory_diagnostics"],
        json!({
            "recall":null,"reviewer":null,"retention":null
        })
    );
}

#[test]
fn admin_state_inspection_rejects_corrupt_memory_axes_and_private_metadata() {
    let (_root, state) = review();
    let empty = json!({"selected_queries":0,
        "review":{"attempted_requests":0,"returned_hits":0,"usable_hits":0}});
    checkpoint(&state, 1, "recall", empty.clone());
    checkpoint(
        &state,
        2,
        "reviewer",
        json!({"fresh_submissions":1_000_001,
        "uncertain_submissions":0,"rendered_hits":{"review":1}}),
    );
    checkpoint(
        &state,
        3,
        "retention",
        json!({"attempted":1,"retained":1,"failed":0,"uncertain":0,
        "skipped":0,"bank":"private-bank-sentinel","query":"private-query-sentinel",
        "path":"private-path-sentinel","credential":"private-credential-sentinel",
        "receipt":"private-id-sentinel","content":"private-content-sentinel"}),
    );
    let result = inspect_run(&state, "run", true).unwrap().unwrap();
    assert_eq!(
        result["memory_diagnostics"],
        json!({"recall":empty,"reviewer":null,"retention":null})
    );
    assert_eq!(result["events"]["rows"], json!([]));
    assert!(!result.to_string().contains("sentinel"));

    checkpoint(&state, 4, "recall", empty);
    let result = inspect_run(&state, "run", false).unwrap().unwrap();
    assert_eq!(
        result["memory_diagnostics"],
        json!({"recall":null,"reviewer":null,"retention":null})
    );
}

#[test]
fn admin_state_inspection_legacy_developer_counts_are_unavailable() {
    let (_root, state) = review();
    checkpoint(
        &state,
        1,
        "recall",
        json!({"selected_queries":2,
            "review":{"attempted_requests":2,"returned_hits":3,"usable_hits":1},
            "developer":{"attempted_requests":1,"returned_hits":null,"usable_hits":null}}),
    );
    checkpoint(
        &state,
        2,
        "reviewer",
        json!({"fresh_submissions":1,"uncertain_submissions":0,
            "rendered_hits":{"review":1,"developer":0}}),
    );
    let retention = json!({"attempted":1,"retained":1,"failed":0,"uncertain":0,"skipped":0});
    checkpoint(&state, 3, "retention", retention.clone());
    let result = inspect_run(&state, "run", false).unwrap().unwrap();
    assert_eq!(
        result["memory_diagnostics"],
        json!({"recall":null,"reviewer":null,"retention":retention})
    );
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
    let retention = json!({"attempted":1,"retained":0,"failed":0,"uncertain":1,"skipped":0});
    checkpoint(&state, 1002, "retention", retention.clone());
    let included = inspect_run(&state, "run", true).unwrap().unwrap();
    assert_eq!(included["memory_diagnostics"]["retention"], retention);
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
