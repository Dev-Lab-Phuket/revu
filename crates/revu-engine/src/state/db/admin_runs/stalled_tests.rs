use super::*;
use crate::state::retention::RetentionError;
use revu_core::test_support::TestContext;
use rusqlite::{params, types::Value as SqlValue};

const NOW: &str = "2026-12-23T12:00:00.000Z";
const OLD: &str = "2026-12-23T11:00:00.000Z";

fn now() -> DateTime<Utc> {
    NOW.parse().unwrap()
}

fn dead_pid() -> i64 {
    let mut child = std::process::Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .spawn()
        .unwrap();
    let pid = child.id();
    assert!(child.wait().unwrap().success());
    i64::from(pid)
}

fn seed(db: &StateDb, id: &str, updated: &str, pid: Option<i64>) {
    db.connection().execute("INSERT INTO runs (id, repo, mode, started_at, updated_at, pid, planned, completed, tokens_input, cost_usd, cost_complete, findings_n) VALUES (?1, 'o/r', 'branch', ?2, ?3, ?4, 4, 2, 100, 0.42, 1, 1)", params![id, OLD, updated, pid]).unwrap();
}

fn stalled(db: &StateDb) -> Vec<String> {
    db.admin_in_flight(now())
        .unwrap()
        .into_iter()
        .filter(|run| run.stalled)
        .map(|run| run.id)
        .collect()
}

#[test]
fn stalled_runs_require_old_activity_and_a_dead_pid() {
    let db = StateDb::open(":memory:").unwrap();
    let pid = dead_pid();
    seed(&db, "below-floor", "2026-12-23T11:45:00.001Z", Some(pid));
    seed(&db, "at-floor", "2026-12-23T11:45:00.000Z", Some(pid));
    seed(&db, "above-floor", OLD, Some(pid));
    seed(
        &db,
        "live",
        "2000-01-01T00:00:00Z",
        Some(i64::from(std::process::id())),
    );
    seed(&db, "missing", OLD, None);
    seed(&db, "invalid-pid", OLD, Some(-pid));
    seed(&db, "overflow-pid", OLD, Some(i64::MAX));
    seed(&db, "invalid-updated", "not a timestamp", Some(pid));
    seed(&db, "invalid-started", OLD, Some(pid));
    db.connection()
        .execute_batch("UPDATE runs SET started_at = 'invalid' WHERE id = 'invalid-started'")
        .unwrap();
    assert_eq!(stalled(&db), ["above-floor", "at-floor"]);

    db.connection().execute_batch("INSERT INTO runs (id, repo, mode, started_at, finished_at, status, planned) VALUES
        ('history', 'o/r', 'pr', '2026-12-22T08:00:00Z', '2026-12-22T10:00:00Z', 'completed', 6),
        ('aborted-history', 'o/r', 'pr', '2000-01-01T00:00:00Z', '2026-12-22T10:00:00Z', 'aborted', 1)").unwrap();
    assert_eq!(stalled(&db), ["above-floor"]); // 3 × 20 minutes, inclusive.
}

#[test]
fn stalled_runs_recovery_preserves_records_and_unblocks_compaction_only_when_idle() {
    let fixture = TestContext::new().unwrap();
    let mut db = StateDb::open(&fixture.state).unwrap();
    seed(&db, "dead", OLD, Some(dead_pid()));
    seed(&db, "live", OLD, Some(i64::from(std::process::id())));
    db.connection().execute_batch(&format!("INSERT INTO prs (repo, number, updated_at) VALUES ('o/r', 1, '{OLD}');
        INSERT INTO findings (fingerprint, repo, pr, file, line, severity) VALUES ('kept', 'o/r', 1, 'file', 1, 'low');
        INSERT INTO run_events VALUES ('dead', 1, '{{\"kept\":true}}');
        INSERT INTO run_inputs VALUES ('dead', 'o/r', printf('%064d', 0), '{{}}', '{OLD}');
        INSERT INTO run_results VALUES ('dead', 'o/r', 'branch', 'a', 'b', '{{}}');
        INSERT INTO reviewer_outputs VALUES ('dead', 'task', 'kept', 1, 0)")).unwrap();
    let query = |db: &StateDb, sql: &str| {
        let mut stmt = db.connection().prepare(sql).unwrap();
        let count = stmt.column_count();
        stmt.query_row([], |row| {
            (0..count)
                .map(|index| row.get::<_, SqlValue>(index))
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
    };
    let all = |db: &StateDb, id: &str| query(db, &format!("SELECT * FROM runs WHERE id = '{id}'"));
    let artifacts = |db: &StateDb| {
        [
            "findings",
            "run_events",
            "run_inputs",
            "run_results",
            "reviewer_outputs",
        ]
        .map(|table| query(db, &format!("SELECT * FROM {table}")))
    };
    let mut expected = all(&db, "dead");
    for (name, value) in [
        ("status", SqlValue::Text("aborted".into())),
        ("finished_at", SqlValue::Text(NOW.into())),
        ("updated_at", SqlValue::Text(NOW.into())),
        ("pid", SqlValue::Null),
        ("cost_complete", SqlValue::Integer(0)),
    ] {
        let index: usize = db
            .connection()
            .query_row(
                "SELECT cid FROM pragma_table_info('runs') WHERE name = ?",
                [name],
                |row| row.get(0),
            )
            .unwrap();
        expected[index] = value;
    }
    let live = all(&db, "live");
    let kept = artifacts(&db);
    assert_eq!(
        db.recover_stalled_runs(now(), Duration::ZERO)
            .unwrap()
            .into_iter()
            .map(|run| run.id)
            .collect::<Vec<_>>(),
        ["dead"]
    );
    assert_eq!(all(&db, "dead"), expected);
    assert_eq!(all(&db, "live"), live);
    assert_eq!(artifacts(&db), kept);
    assert!(
        db.recover_stalled_runs(now(), Duration::ZERO)
            .unwrap()
            .is_empty()
    );
    assert_eq!(all(&db, "dead"), expected);
    assert!(matches!(
        db.compact_database(true),
        Err(RetentionError::WorkActive)
    ));
    db.finish_run("live", Default::default()).unwrap();
    db.compact_database(true).unwrap();
    db.finish_run("dead", Default::default()).unwrap();
    assert_eq!(db.get_run("dead").unwrap().unwrap().status, "completed");
}

#[test]
fn stalled_runs_recovery_skips_changed_pid_or_finished_run() {
    let fixture = TestContext::new().unwrap();
    let mut db = StateDb::open(&fixture.state).unwrap();
    let mut concurrent = StateDb::open(&fixture.state).unwrap();
    let pid = dead_pid();
    seed(&db, "changed", OLD, Some(pid));
    seed(&db, "finished", OLD, Some(pid));
    let runs = db.admin_in_flight(now()).unwrap();
    assert_eq!(runs.len(), 2);
    assert!(runs.iter().all(|run| run.stalled));
    concurrent
        .connection()
        .execute(
            "UPDATE runs SET pid = ? WHERE id = 'changed'",
            [std::process::id()],
        )
        .unwrap();
    concurrent
        .finish_run("finished", Default::default())
        .unwrap();
    assert!(db.abort_stalled_candidates(now(), runs).unwrap().is_empty());
    assert_eq!(db.get_run("changed").unwrap().unwrap().status, "running");
    assert_eq!(db.get_run("finished").unwrap().unwrap().status, "completed");
}

#[test]
fn stalled_runs_recovery_does_not_wait_for_concurrent_writes() {
    let fixture = TestContext::new().unwrap();
    let mut db = StateDb::open(&fixture.state).unwrap();
    let writer = StateDb::open(&fixture.state).unwrap();
    seed(&db, "dead", OLD, Some(dead_pid()));
    db.connection()
        .busy_timeout(Duration::from_secs(60))
        .unwrap();
    writer
        .connection()
        .execute_batch("BEGIN IMMEDIATE")
        .unwrap();
    let start = std::time::Instant::now();
    let error = db
        .recover_stalled_runs(now(), Duration::ZERO)
        .err()
        .unwrap();
    assert_eq!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy)
    );
    assert!(start.elapsed() < Duration::from_secs(5));
    assert_eq!(
        db.connection()
            .pragma_query_value(None, "busy_timeout", |row| row.get::<_, u64>(0))
            .unwrap(),
        60_000
    );
}
