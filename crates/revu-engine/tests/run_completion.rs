use revu_core::types::TaskCounts;
use revu_engine::{
    cli::run_completion::{RunInputError, Stage, finish_review_run, get_run_input, put_run_input},
    input::{
        recorded_input::{
            RecordedRunInput, parse_recorded_run_input, serialize_recorded_run_input,
        },
        rerun::chunk_rerun_manifest_v3,
    },
    stages::verify::VerifyStageResult,
    state::{
        StateDb,
        db::transactions::{FinishRun, RunStatus, StartRun},
    },
};

fn start(db: &StateDb, id: &str) {
    db.start_run(StartRun {
        id,
        repo: "owner/repo",
        pr: Some(7),
        mode: "pr",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
}

#[test]
fn run_completion_uses_explicit_stage_counts_and_memo_accounting() {
    let mut db = StateDb::open(":memory:").unwrap();
    let done = VerifyStageResult {
        task_counts: TaskCounts {
            planned: 3,
            completed: 3,
            successful: 2,
            failed: 1,
        },
        reused: 4,
        ..Default::default()
    };
    let timed_out = VerifyStageResult {
        complete: false,
        task_counts: TaskCounts {
            planned: 5,
            completed: 1,
            successful: 0,
            failed: 1,
        },
        ..Default::default()
    };
    for (id, stages, status, counts) in [
        (
            "done",
            vec![Stage::Verify(&done)],
            RunStatus::Completed,
            [3, 3, 2, 1],
        ),
        (
            "partial",
            vec![Stage::Verify(&done), Stage::Verify(&timed_out)],
            RunStatus::Partial,
            [8, 4, 2, 2],
        ),
        (
            "legacy",
            vec![Stage::Legacy],
            RunStatus::Partial,
            [0, 0, 0, 0],
        ),
    ] {
        start(&db, id);
        assert_eq!(
            finish_review_run(&mut db, id, FinishRun::default(), &stages).unwrap(),
            status
        );
        let row = db.get_run(id).unwrap().unwrap();
        assert_eq!(
            row.status,
            if status == RunStatus::Completed {
                "completed"
            } else {
                "partial"
            }
        );
        let m = row.metrics;
        assert_eq!(
            [m.planned, m.completed, m.successful, m.failed],
            counts.map(Some)
        );
        if id != "legacy" {
            assert_eq!(m.verifier_reused, Some(4));
        }
    }
}

#[test]
fn run_completion_bounds_instance_summary_but_preserves_inspection_rows() {
    use revu_engine::stages::review::ReviewStageResult;

    let mut db = StateDb::open(":memory:").unwrap();
    start(&db, "instances");
    let instances: Vec<_> = (0..700).map(|sample| serde_json::from_value(serde_json::json!({
        "reviewer": "correctness", "chunk": 0, "sample": sample, "tokens_est": 0,
        "task_id": format!("task-{sample}"), "model": format!("fixture/{}", "😀".repeat(55)),
        "provenance": { "location": { "file": "src/a.ts", "ranges": [{"start": 2, "end": 3}], "owned_added": [] } }
    })).unwrap()).collect();
    let mut review = ReviewStageResult {
        findings: vec![],
        observations: vec![],
        contributors: Default::default(),
        reviewer_instances: instances,
        task_counts: TaskCounts {
            planned: 700,
            completed: 700,
            successful: 700,
            failed: 0,
        },
        usage: Default::default(),
        usage_complete: true,
        known_cost: None,
        cost_reported: None,
        attempts: 700,
        complete: true,
        sample_plans: Default::default(),
    };
    finish_review_run(
        &mut db,
        "instances",
        FinishRun::default(),
        &[Stage::Review(&review)],
    )
    .unwrap();
    let summary = db
        .get_run("instances")
        .unwrap()
        .unwrap()
        .metrics
        .instance_stats_json
        .unwrap();
    let decoded: Vec<serde_json::Value> = serde_json::from_str(&summary).unwrap();
    assert!(summary.encode_utf16().count() <= 128 * 1024);
    assert!(!decoded.is_empty() && decoded.len() < 700);
    assert_eq!(decoded[0]["task_id"], "task-0");
    let count = |db: &StateDb| {
        db.connection().query_row("SELECT count(*) FROM reviewer_instances WHERE run_id='instances' AND provenance_json IS NOT NULL", [], |row| row.get::<_, usize>(0)).unwrap()
    };
    assert_eq!(count(&db), 700);
    review.reviewer_instances.clear();
    finish_review_run(
        &mut db,
        "instances",
        FinishRun::default(),
        &[Stage::Review(&review)],
    )
    .unwrap();
    assert_eq!(count(&db), 0);
    assert_eq!(
        db.get_run("instances")
            .unwrap()
            .unwrap()
            .metrics
            .instance_stats_json
            .as_deref(),
        Some("[]")
    );
}

fn recorded_fixture() -> RecordedRunInput {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../revu/tests/golden/repo_chunks/vectors.json"
    ))
    .unwrap();
    parse_recorded_run_input(fixture["recorded"].as_str().unwrap().as_bytes()).unwrap()
}

#[test]
fn run_completion_rejects_noncanonical_recorded_repository_without_inserting() {
    let mut db = StateDb::open(":memory:").unwrap();
    let mut input = recorded_fixture();
    start(&db, "save");
    input.repo = "Owner/Repo".into();
    assert!(matches!(
        put_run_input(&mut db, "save", &input),
        Err(RunInputError::Identity)
    ));
    input.repo = "owner/repo".into();
    let digest = put_run_input(&mut db, "save", &input).unwrap();
    assert_eq!(
        get_run_input(&db, "save", "Owner/Repo", &digest).unwrap(),
        Some(input)
    );
}

#[test]
fn run_completion_uses_the_state_provider_id_limit_in_utf16() {
    let mut db = StateDb::open(":memory:").unwrap();
    let input = recorded_fixture();
    let largest = format!("{}x", "😀".repeat(127));
    let too_long = "😀".repeat(128);
    start(&db, &largest);
    let digest = put_run_input(&mut db, &largest, &input).unwrap();
    assert_eq!(
        get_run_input(&db, &largest, &input.repo, &digest).unwrap(),
        Some(input.clone())
    );
    assert!(matches!(
        put_run_input(&mut db, &too_long, &input),
        Err(RunInputError::Identity)
    ));
    assert!(matches!(
        get_run_input(&db, &too_long, &input.repo, &digest),
        Err(RunInputError::Identity)
    ));
}

#[test]
fn run_completion_applies_the_database_byte_bound_below_the_wire_bound() {
    let mut db = StateDb::open(":memory:").unwrap();
    let mut input = recorded_fixture();
    start(&db, "save");
    let digest = put_run_input(&mut db, "save", &input).unwrap();
    let normal_bytes = serialize_recorded_run_input(&input).unwrap().len();
    input.chunks[0].source.hunks[0]
        .text
        .push_str(&"x".repeat(8_000_001 - normal_bytes));
    let oversized = serialize_recorded_run_input(&input).unwrap();
    assert_eq!(oversized.len(), 8_000_001);
    start(&db, "large");
    assert!(matches!(
        put_run_input(&mut db, "large", &input),
        Err(RunInputError::Record(_))
    ));
    db.connection()
        .execute_batch("PRAGMA ignore_check_constraints = ON")
        .unwrap();
    db.connection()
        .execute(
            "UPDATE run_inputs SET payload_json = ? WHERE run_id = 'save'",
            [&oversized],
        )
        .unwrap();
    db.connection()
        .execute_batch("PRAGMA ignore_check_constraints = OFF")
        .unwrap();
    assert!(matches!(
        get_run_input(&db, "save", &input.repo, &digest),
        Err(RunInputError::Corrupt)
    ));
}

#[test]
fn run_completion_rejects_corrupt_payloads_at_the_original_lookup_key() {
    let mut db = StateDb::open(":memory:").unwrap();
    let input = recorded_fixture();
    start(&db, "save");
    let digest = put_run_input(&mut db, "save", &input).unwrap();
    let canonical = serialize_recorded_run_input(&input).unwrap();
    let mut other = input.clone();
    other.version = 1;
    for chunk in &mut other.chunks {
        chunk.work = None;
    }
    let changed = serialize_recorded_run_input(&other).unwrap();
    assert_eq!(parse_recorded_run_input(changed.as_bytes()).unwrap(), other);
    for (case, payload) in [
        ("invalid JSON", "{".to_owned()),
        ("noncanonical bytes", format!(" {canonical}")),
        ("different canonical input", changed),
    ] {
        assert_eq!(
            db.connection()
                .execute(
                    "UPDATE run_inputs SET payload_json = ? WHERE run_id = 'save'",
                    [&payload]
                )
                .unwrap(),
            1
        );
        assert!(
            matches!(
                get_run_input(&db, "save", &input.repo, &digest),
                Err(RunInputError::Corrupt)
            ),
            "{case}"
        );
    }
}

#[test]
fn run_completion_recorded_input_reuses_rerun_digest_and_retention() {
    let mut db = StateDb::open(":memory:").unwrap();
    let input = recorded_fixture();
    start(&db, "save");
    let expected = chunk_rerun_manifest_v3(&input, &input.chunks[0].chunk.id)
        .unwrap()
        .input_ref;
    assert_eq!(put_run_input(&mut db, "save", &input).unwrap(), expected);
    assert_eq!(put_run_input(&mut db, "save", &input).unwrap(), expected);
    let mut other = input.clone();
    other.version = 1;
    for chunk in &mut other.chunks {
        chunk.work = None;
    }
    assert_eq!(
        put_run_input(&mut db, "save", &other)
            .unwrap_err()
            .to_string(),
        "run input conflict"
    );
    assert_eq!(
        get_run_input(&db, "save", &input.repo, &expected).unwrap(),
        Some(input.clone())
    );
    db.connection().execute_batch("DELETE FROM run_inputs WHERE run_id='save'; INSERT INTO artifact_expiry VALUES ('save', 'run_inputs', '2026-12-16T00:00:00Z')").unwrap();
    for error in [
        get_run_input(&db, "save", &input.repo, &expected).unwrap_err(),
        put_run_input(&mut db, "save", &input).unwrap_err(),
    ] {
        assert!(matches!(
            error,
            revu_engine::cli::run_completion::RunInputError::Retention(_)
        ));
    }
    assert_eq!(
        db.connection()
            .query_row("SELECT count(*) FROM run_inputs", [], |r| r
                .get::<_, u64>(0))
            .unwrap(),
        0
    );
}
