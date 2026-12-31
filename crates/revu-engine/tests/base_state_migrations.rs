use revu_core::test_support::{TEST_WATCHDOG, TestContext};
use revu_engine::state::{StateDb, StateError};
use rusqlite::{Connection, StatementStatus};
use serde_json::{Value, json};
use std::sync::Barrier;
use std::{
    fs, thread,
    time::{Duration, Instant},
};

const HISTORY: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../parity/state/history/fixtures"
);

#[test]
fn base_state_typescript_history_and_reopen() {
    let expected: Vec<Value> =
        serde_json::from_str(include_str!("../../../parity/state/history/expected.json")).unwrap();
    for vector in expected {
        let fixture = TestContext::new().unwrap();
        let version = vector["version"].as_u64().unwrap();
        fs::copy(format!("{HISTORY}/v{version}.db"), &fixture.state).unwrap();
        for _ in 0..2 {
            let db = StateDb::open(&fixture.state).unwrap_or_else(|e| panic!("v{version}: {e}"));
            let c = db.connection();
            assert!(
                c.pragma_query_value(None, "foreign_keys", |r| r.get::<_, bool>(0))
                    .unwrap(),
                "v{version}"
            );
            let run=c.query_row("SELECT id,tokens_est,status,updated_at,cached_input_tokens FROM runs",[],|r|Ok(json!({"id":r.get::<_,String>(0)?,"tokens_est":r.get::<_,i64>(1)?,"status":r.get::<_,String>(2)?,"updated_at":r.get::<_,Option<String>>(3)?,"cached_input_tokens":r.get::<_,i64>(4)?}))).unwrap();
            let pr=c.query_row("SELECT repo,number,summary_comment_id,static_pending FROM prs",[],|r|Ok(json!({"repo":r.get::<_,String>(0)?,"number":r.get::<_,i64>(1)?,"summary_comment_id":r.get::<_,String>(2)?,"static_pending":r.get::<_,i64>(3)?}))).unwrap();
            let finding=c.query_row("SELECT fingerprint,comment_id,last_seen_at,outcome_revision FROM findings",[],|r|Ok(json!({"fingerprint":r.get::<_,String>(0)?,"comment_id":r.get::<_,String>(1)?,"last_seen_at":r.get::<_,Option<String>>(2)?,"outcome_revision":r.get::<_,i64>(3)?}))).unwrap();
            let indexes=c.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL AND tbl_name <> 'run_results' ORDER BY name").unwrap().query_map([],|r|r.get::<_,String>(0)).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
            for (field, actual) in [
                ("run", run),
                ("pr", pr),
                ("finding", finding),
                ("indexes", json!(indexes)),
            ] {
                assert_eq!(actual, vector[field], "v{version} {field}");
            }
        }
    }
}

#[test]
fn base_state_run_results_migrate_existing_v32_and_finish_atomically() {
    use revu_engine::state::db::transactions::{FinishRun, RunResult};

    let fixture = TestContext::new().unwrap();
    let db = StateDb::open(&fixture.state).unwrap();
    db.connection().execute_batch(
        "DROP TABLE run_results;
         INSERT INTO runs(id, repo, mode, started_at) VALUES ('legacy', 'owner/repo', 'branch', '2020-01-01');",
    ).unwrap();
    drop(db);
    let pre_upgrade = StateDb::open_read_only(&fixture.state).unwrap();
    assert!(pre_upgrade.state().get_run("legacy").unwrap().is_some());
    drop(pre_upgrade);

    let mut db = StateDb::open(&fixture.state).unwrap();
    assert_eq!(
        db.connection()
            .query_row("SELECT count(*) FROM run_results", [], |row| row
                .get::<_, u32>(0))
            .unwrap(),
        0
    );
    let finish = || FinishRun {
        result: Some(RunResult {
            base_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            head_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            stdout_json: "{\"exit_code\":1}\n",
        }),
        ..Default::default()
    };
    db.connection()
        .execute_batch(
            "CREATE TRIGGER reject_result BEFORE INSERT ON run_results
         BEGIN SELECT RAISE(ABORT, 'fixture rejected result'); END;",
        )
        .unwrap();
    let error = db.finish_run("legacy", finish()).unwrap_err();
    assert!(error.to_string().contains("fixture rejected result"));
    let run = db.get_run("legacy").unwrap().unwrap();
    assert_eq!(run.status, "running");
    assert!(run.finished_at.is_none());
    db.connection()
        .execute_batch("DROP TRIGGER reject_result")
        .unwrap();
    db.finish_run("legacy", finish()).unwrap();
    drop(db);
    let db = StateDb::open(&fixture.state).unwrap();
    assert_eq!(db.get_run("legacy").unwrap().unwrap().status, "completed");
    assert_eq!(
        revu_engine::state::db::run_results::result(&fixture.state, "legacy")
            .unwrap()
            .as_deref(),
        Some("{\"exit_code\":1}\n")
    );
}

#[test]
fn base_state_reopen_repairs_legacy_receipts_once() {
    let fixture = TestContext::new().unwrap();
    let db = StateDb::open(&fixture.state).unwrap();
    db.connection().execute_batch("INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',1,'2026-01-01T00:00:00.000Z');
        INSERT INTO pr_commands(repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status)
        VALUES ('owner/repo',1,'1','review','author','head','digest','2026-01-01T02:00:00+02:00','2026-01-01T00:00:00.000Z','completed')").unwrap();
    drop(db);
    let window = || {
        let db = StateDb::open(&fixture.state).unwrap();
        db.connection()
            .query_row(
                "SELECT created_at,reply,reply_kind,delivery_started_at FROM pr_commands",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )
            .unwrap()
    };
    let first = window();
    assert_eq!(first.0, "2026-01-01T00:00:00.000Z");
    assert_eq!(
        first.1,
        "Review command completed before delivery tracking was available."
    );
    assert_eq!(first.2, "text");
    assert!(first.3.ends_with('Z'));
    thread::sleep(Duration::from_millis(5));
    assert_eq!(window(), first);
}

#[test]
fn base_state_backfills_latest_attempted_head_on_v31_and_v32() {
    for version in [31, 32] {
        let fixture = TestContext::new().unwrap();
        let db = StateDb::open(&fixture.state).unwrap();
        let c = db.connection();
        c.execute_batch(r#"ALTER TABLE prs DROP COLUMN last_attempted_sha;
            WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<2000)
            INSERT INTO prs(repo,number,updated_at) SELECT 'owner/repo',n,'2026-01-01' FROM nums;
            INSERT INTO runs(id,repo,pr,mode,started_at,status)
            SELECT printf('%04d-%d',number,offset),repo,number,'pr','2026-01-01',
                CASE WHEN number=2 AND offset=5 THEN 'completed' ELSE 'partial' END
            FROM prs CROSS JOIN (SELECT 1 AS offset UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5);
            INSERT INTO runs(id,repo,pr,mode,started_at,status)
            VALUES ('other-mode','owner/repo',1,'branch','2026-02-01','completed');
            INSERT INTO run_events VALUES ('0001-5',1,'not JSON');
            INSERT INTO run_events VALUES ('0001-5',2,'{"type":"run.started","head_sha":"ABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD"}');
            INSERT INTO run_events VALUES ('0002-4',1,'{"type":"run.started","head_sha":"ABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD"}');"#).unwrap();
        // Use the production query and count VM instructions, not wall time.
        let mut runs = c
            .prepare(include_str!(
                "../src/state/db/migrations/attempted-runs.sql"
            ))
            .unwrap();
        assert_eq!(
            runs.query_map([], |r| r.get::<_, String>(2))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .len(),
            1999
        );
        let steps = runs.get_status(StatementStatus::VmStep);
        assert!(
            steps < 2_000_000,
            "backfill lookup executed {steps} VM steps"
        );
        drop(runs);
        c.pragma_update(None, "user_version", version).unwrap();
        drop(db);
        let db = StateDb::open(&fixture.state).unwrap();
        let attempted = |pr: i64| {
            db.connection()
                .query_row(
                    "SELECT last_attempted_sha FROM prs WHERE repo='owner/repo' AND number=?",
                    [pr],
                    |r| r.get::<_, Option<String>>(0),
                )
                .unwrap()
        };
        assert_eq!(
            attempted(1).as_deref(),
            Some("abcdefabcdefabcdefabcdefabcdefabcdefabcd")
        );
        assert_eq!(attempted(2), None);
    }
}

#[test]
fn base_state_adds_summary_identity_without_changing_existing_rows() {
    let fixture = TestContext::new().unwrap();
    let db = StateDb::open(&fixture.state).unwrap();
    db.connection()
        .execute_batch(
            "ALTER TABLE prs DROP COLUMN summary_run_id;
             ALTER TABLE prs DROP COLUMN summary_head_sha;
             INSERT INTO prs(repo,number,last_reviewed_sha,summary_comment_id,summary_markdown,static_pending,updated_at)
             VALUES ('owner/repo',1,'head','77','existing summary',1,'2026-01-01');",
        )
        .unwrap();
    drop(db);
    let preview = StateDb::open_read_only(&fixture.state).unwrap();
    let db = StateDb::open(&fixture.state).unwrap();
    for state in [preview.state(), &db] {
        let row = state.get_pr_state("owner/repo", 1).unwrap().unwrap();
        assert_eq!(row.last_reviewed_sha.as_deref(), Some("head"));
        assert_eq!(row.summary_comment_id.as_deref(), Some("77"));
        assert_eq!(row.summary_markdown.as_deref(), Some("existing summary"));
        assert!(row.static_pending);
        assert_eq!(row.summary_run_id, None);
        assert_eq!(row.summary_head_sha, None);
    }
}

#[test]
fn base_state_repairs_stale_tui_action_before_unique_index() {
    let fixture = TestContext::new().unwrap();
    let db = StateDb::open(&fixture.state).unwrap();
    db.connection().execute_batch("PRAGMA user_version=31;
        DROP INDEX tui_actions_open_target_idx;
        INSERT INTO tui_actions(id,request_id,session_id,repo,pr,fingerprint,run_id,finding_id,author,outcome,phase,expected_revision,before_json,request_json,cleanup_pending,created_at,updated_at)
        VALUES ('stale','stale','s','owner/repo',1,'target','run','finding','author','fixed','prepared',0,'{}','{}',1,'2026-01-01','2026-01-01'),
               ('live','live','s','owner/repo',1,'target','run','finding','author','fixed','prepared',0,'{}','{}',0,'2026-01-01','2026-01-01');").unwrap();
    drop(db);
    let db = StateDb::open(&fixture.state).unwrap();
    for (id, phase) in [("stale", "aborted"), ("live", "prepared")] {
        assert_eq!(
            db.connection()
                .query_row("SELECT phase FROM tui_actions WHERE id=?", [id], |r| r
                    .get::<_, String>(
                    0
                ))
                .unwrap(),
            phase
        );
    }
}

#[test]
fn base_state_concurrent_legacy_open() {
    let fixture = TestContext::new().unwrap();
    fs::copy(format!("{HISTORY}/v1.db"), &fixture.state).unwrap();
    let barrier = Barrier::new(2);
    thread::scope(|s| {
        let open = || {
            barrier.wait();
            StateDb::open(&fixture.state).unwrap();
        };
        let a = s.spawn(open);
        let b = s.spawn(open);
        a.join().unwrap();
        b.join().unwrap();
    });
    let c = Connection::open(&fixture.state).unwrap();
    assert_eq!(
        c.query_row("SELECT count(*) FROM findings", [], |r| r.get::<_, u32>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        32
    );
}

#[test]
fn base_state_migration_rollback_after_writes() {
    let fixture = TestContext::new().unwrap();
    fs::copy(format!("{HISTORY}/v1.db"), &fixture.state).unwrap();
    let outside = Connection::open(&fixture.state).unwrap();
    outside.pragma_update(None, "foreign_keys", false).unwrap();
    outside.execute_batch("INSERT INTO findings(fingerprint,repo,pr,file,line,severity,comment_id) VALUES ('orphan','owner/none',1,'file.rs',1,'high','comment')").unwrap();
    assert!(
        matches!(StateDb::open(&fixture.state),Err(StateError::Schema(message)) if message.contains("foreign key check failed"))
    );
    assert_eq!(
        outside
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        outside
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE type='table'",
                [],
                |r| r.get::<_, u32>(0)
            )
            .unwrap(),
        3
    );
    assert_eq!(
        outside
            .query_row("SELECT count(*) FROM findings", [], |r| r.get::<_, u32>(0))
            .unwrap(),
        2
    );
}

#[test]
fn base_state_future_version_rechecked_after_write_lock() {
    let fixture = TestContext::new().unwrap();
    fs::copy(format!("{HISTORY}/v2.db"), &fixture.state).unwrap();
    let writer = Connection::open(&fixture.state).unwrap();
    writer
        .execute_batch("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; PRAGMA user_version=33")
        .unwrap();
    let start = Barrier::new(2);
    thread::scope(|s| {
        let reader = s.spawn(|| {
            start.wait();
            let result = StateDb::open(&fixture.state);
            assert!(matches!(result, Err(StateError::UnsupportedVersion(33))));
        });
        start.wait();
        thread::sleep(Duration::from_millis(75));
        writer.execute_batch("COMMIT").unwrap();
        reader.join().unwrap();
    });
    assert_eq!(
        writer
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        33
    );
    assert_eq!(
        writer
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE type='table'",
                [],
                |r| r.get::<_, u32>(0)
            )
            .unwrap(),
        3
    );
    assert_eq!(
        writer
            .query_row("SELECT tokens_est FROM runs", [], |r| r.get::<_, u64>(0))
            .unwrap(),
        42
    );
}

#[test]
fn base_state_lock_is_bounded() {
    let fixture = TestContext::new().unwrap();
    fs::copy(format!("{HISTORY}/v2.db"), &fixture.state).unwrap();
    let c = Connection::open(&fixture.state).unwrap();
    c.execute_batch("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE")
        .unwrap();
    // The five-second busy timeout is a per-operation SQLite policy (pinned
    // by base_state_paths_and_pragmas), not a wall-clock deadline for open.
    // Exercise real contention and require the specific SQLite busy failure;
    // use the fixture watchdog only to detect a stuck open on a loaded host.
    let (done, result) = std::sync::mpsc::channel();
    let path = fixture.state.clone();
    let opener = thread::spawn(move || {
        let started = Instant::now();
        let error = StateDb::open(path)
            .err()
            .expect("migration must not acquire the held lock");
        done.send((error, started.elapsed())).unwrap();
    });
    let (error, elapsed) = result
        .recv_timeout(TEST_WATCHDOG)
        .expect("state open stuck under contention");
    opener.join().unwrap();
    assert!(
        matches!(error, StateError::Sqlite(ref error)
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)),
        "{error:?}"
    );
    assert!(
        elapsed >= Duration::from_secs(4),
        "busy timeout returned early: {elapsed:?}"
    );
    c.execute_batch("ROLLBACK").unwrap();
    assert_eq!(
        c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
}
