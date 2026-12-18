use std::{fs, time::Duration};

use revu_core::test_support::TestContext;
use revu_engine::state::{StateDb, retention::*};
use rusqlite::Connection;
use serde_json::{Value, json};

const NOW: f64 = 1_775_001_600_000.0; // 2026-04-01T00:00:00.000Z
const DAY: f64 = 86_400_000.0;
const DIGEST: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const SEED: &str = include_str!("fixtures/state_operations/retention-seed.sql");

fn opts(dry_run: bool, automatic: bool, now: f64) -> PruneOptions {
    PruneOptions {
        dry_run,
        automatic,
        now_ms: Some(now),
        ..PruneOptions::default()
    }
}

fn count(db: &StateDb, table: &str) -> i64 {
    db.connection()
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

fn cursors(db: &StateDb) -> Value {
    let mut q = db
        .connection()
        .prepare("SELECT name,last_rowid FROM artifact_scan_cursors ORDER BY name")
        .unwrap();
    json!(
        q.query_map([], |r| Ok(
            json!({"name": r.get::<_, String>(0)?, "last_rowid": r.get::<_, i64>(1)?})
        ))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    )
}

#[test]
fn base_state_retention_automatic_matches_typescript_backlog_and_cursor_windows() {
    let mut db = StateDb::open(":memory:").unwrap();
    db.connection().execute_batch(SEED).unwrap();
    let expected: Value =
        serde_json::from_str(include_str!("fixtures/state_operations/retention.json")).unwrap();
    assert_eq!(
        json!(db.prune_artifacts(opts(true, false, NOW)).unwrap()),
        expected["dry"]
    );
    assert_eq!(count(&db, "reviewer_outputs"), 208);
    for table in [
        "artifact_expiry",
        "artifact_scan_cursors",
        "artifact_maintenance",
    ] {
        assert_eq!(count(&db, table), 0);
    }
    let disabled = db
        .prune_artifacts(PruneOptions {
            policy: RetentionPolicy {
                days: 30,
                enabled: false,
            },
            ..opts(false, true, NOW)
        })
        .unwrap();
    assert_eq!(disabled.status, RetentionStatus::Disabled);
    assert_eq!(count(&db, "reviewer_outputs"), 208);
    assert_eq!(count(&db, "artifact_maintenance"), 0);
    assert_eq!(
        json!(db.prune_artifacts(opts(false, true, NOW)).unwrap()),
        expected["first"]
    );
    assert_eq!(cursors(&db), expected["firstCursors"]);
    assert_eq!(
        json!(db.prune_artifacts(opts(false, true, NOW)).unwrap()),
        expected["notDue"]
    );
    assert_eq!(cursors(&db), expected["firstCursors"]);
    assert_eq!(count(&db, "reviewer_outputs"), 108);
    assert_eq!(db.list_reviewer_outputs("protected").unwrap()[0].text, "é");
    assert_eq!(
        db.list_reviewer_outputs("old").unwrap_err().to_string(),
        "Saved reviewer_outputs expired under database retention; run summaries and findings remain available"
    );
    assert!(db.get_run("old").unwrap().is_some());
    assert_eq!(
        json!(db.prune_artifacts(opts(false, true, NOW + DAY)).unwrap()),
        expected["second"]
    );
    assert_eq!(cursors(&db), expected["secondCursors"]);
    assert_eq!(
        count(&db, "chunk_results"),
        expected["cache_remaining"]["n"].as_i64().unwrap()
    );
    let mut q = db
        .connection()
        .prepare("SELECT run_id, count(*) FROM reviewer_outputs GROUP BY run_id ORDER BY run_id")
        .unwrap();
    let remaining = q
        .query_map([], |r| {
            Ok(json!({"run_id": r.get::<_, String>(0)?, "n": r.get::<_, i64>(1)?}))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(json!(remaining), expected["remaining"]);
}

#[test]
fn base_state_retention_validates_before_changes_and_reports_empty_sets() {
    let mut db = StateDb::open(":memory:").unwrap();
    let empty = db.prune_artifacts(opts(true, false, NOW)).unwrap();
    assert_eq!(empty.eligible.rows, 0);
    assert_eq!(empty.deleted.rows, 0);
    db.connection().execute_batch(SEED).unwrap();
    assert!(serde_json::from_value::<RetentionPolicy>(json!({"enabled": 1, "days": 30})).is_err());
    assert!(
        serde_json::from_value::<RetentionPolicy>(json!({"enabled": true, "days": 30.5})).is_err()
    );
    for days in [0, 3651] {
        let result = db.prune_artifacts(PruneOptions {
            policy: RetentionPolicy {
                days,
                enabled: true,
            },
            ..opts(false, true, NOW)
        });
        assert!(matches!(result, Err(RetentionError::InvalidPolicy)));
    }
    for now in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, f64::MAX] {
        assert!(matches!(
            db.prune_artifacts(opts(false, true, now)),
            Err(RetentionError::InvalidClock)
        ));
    }
    assert_eq!(count(&db, "reviewer_outputs"), 208);
    assert_eq!(count(&db, "chunk_results"), 110);
    for table in [
        "artifact_expiry",
        "artifact_scan_cursors",
        "artifact_maintenance",
    ] {
        assert_eq!(count(&db, table), 0);
    }
}

#[test]
fn base_state_retention_automatic_rolls_back_when_maintenance_marker_fails() {
    let mut db = StateDb::open(":memory:").unwrap();
    db.connection().execute_batch(SEED).unwrap();
    db.connection()
        .execute_batch(
            "INSERT INTO run_inputs(run_id,repo,digest,payload_json,created_at)
                 VALUES ('old','retention/repo',printf('%064d',0),'{}','2026-01-01');
             CREATE TRIGGER reject_daily_maintenance BEFORE INSERT ON artifact_maintenance
             WHEN NEW.name = 'daily'
             BEGIN
                 SELECT CASE WHEN (SELECT count(*) FROM run_inputs) = 0
                     AND (SELECT count(*) FROM reviewer_outputs) < 208
                     AND (SELECT count(*) FROM chunk_results) < 110
                     AND (SELECT count(*) FROM artifact_expiry) = 2
                     AND (SELECT count(*) FROM artifact_scan_cursors WHERE last_rowid > 0) = 2
                 THEN RAISE(ABORT, 'maintenance marker rejected after pruning')
                 ELSE RAISE(ABORT, 'maintenance marker attempted before pruning') END;
             END;",
        )
        .unwrap();

    let error = db.prune_artifacts(opts(false, true, NOW)).unwrap_err();
    assert!(matches!(error, RetentionError::Sqlite(_)));
    assert_eq!(
        error.to_string(),
        "maintenance marker rejected after pruning"
    );
    assert!(db.connection().is_autocommit());
    for (table, expected) in [
        ("run_inputs", 1),
        ("reviewer_outputs", 208),
        ("chunk_results", 110),
        ("artifact_expiry", 0),
        ("artifact_scan_cursors", 0),
        ("artifact_maintenance", 0),
    ] {
        assert_eq!(count(&db, table), expected, "{table}");
    }
}

#[test]
fn base_state_retention_reviewer_readback_redacts_legacy_text_before_capping() {
    let db = StateDb::open(":memory:").unwrap();
    db.connection()
        .execute_batch(
            "INSERT INTO runs(id,repo,mode,started_at,updated_at,status)
             VALUES ('run','owner/repo','branch','at','at','completed');",
        )
        .unwrap();
    let github_token = format!("ghp_{}", "a".repeat(36));
    let fine_grained = format!("github_pat_{}_{}", "a".repeat(22), "b".repeat(59));
    let live_key = format!("rk_live_{}", "a".repeat(24));
    let api_key = format!("sk-{}", "a".repeat(16));
    let legacy = format!(
        "start bEaReR\u{a0}synthetic-bearer-value, then ({github_token}) {fine_grained} {live_key} {api_key} eyJabc.def.ghi end"
    );
    let prefix = "é".repeat(8188);
    let boundary = format!("{prefix} Bearer synthetic-boundary-value");
    for (task, text, truncated) in [("legacy", legacy, true), ("boundary", boundary, false)] {
        db.connection()
            .execute(
                "INSERT INTO reviewer_outputs(run_id,task_id,text,candidate_count,truncated)
                 VALUES ('run',?,?,3,?)",
                rusqlite::params![task, text, truncated],
            )
            .unwrap();
    }

    assert_eq!(
        db.list_reviewer_outputs("run").unwrap(),
        vec![
            ReviewerOutput {
                task_id: "boundary".into(),
                text: format!("{prefix} Bearer "),
                candidate_count: Some(3),
                truncated: true,
            },
            ReviewerOutput {
                task_id: "legacy".into(),
                text: "start Bearer [REDACTED] then ([REDACTED]) [REDACTED] [REDACTED] [REDACTED] [REDACTED] end".into(),
                candidate_count: Some(3),
                truncated: true,
            },
        ]
    );
}

#[test]
fn base_state_retention_reviewer_outputs_redact_private_keys() {
    let db = StateDb::open(":memory:").unwrap();
    db.connection()
        .execute_batch(
            "INSERT INTO runs(id,repo,mode,started_at,updated_at,status)
             VALUES ('run','owner/repo','branch','at','at','completed');",
        )
        .unwrap();
    let public = "-----BEGIN PUBLIC KEY-----\nsynthetic-public\n-----END PUBLIC KEY-----";
    let prefix = format!("start {public} then ");
    let expected = format!("{prefix}[REDACTED] end");
    for label in [
        "PRIVATE KEY",
        "RSA PRIVATE KEY",
        "EC PRIVATE KEY",
        "OPENSSH PRIVATE KEY",
        "ENCRYPTED PRIVATE KEY",
    ] {
        let key = format!("-----BEGIN {label}-----\r\nsynthetic-private\r\n-----END {label}-----");
        let text = format!("{prefix}{key} end");
        for (text, expected) in [
            (text.clone(), expected.clone()),
            (json!(text).to_string(), json!(expected).to_string()),
        ] {
            db.put_reviewer_output("run", "task", &text, None).unwrap();
            let stored: String = db
                .connection()
                .query_row(
                    "SELECT text FROM reviewer_outputs WHERE run_id='run' AND task_id='task'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(stored, expected);
            let output = &db.list_reviewer_outputs("run").unwrap()[0];
            assert_eq!(output.text, expected);
            assert!(!output.truncated);
        }
    }

    // The closing delimiter lies beyond the normal storage/read limit.
    let large_key = format!(
        "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----",
        "synthetic-private\n".repeat(1024),
    );
    let text = format!("start {large_key} end");
    db.put_reviewer_output("run", "task", &text, Some(2))
        .unwrap();
    let stored: String = db
        .connection()
        .query_row(
            "SELECT text FROM reviewer_outputs WHERE run_id='run' AND task_id='task'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored, "start [REDACTED] end");
    assert_eq!(
        db.list_reviewer_outputs("run").unwrap(),
        vec![ReviewerOutput {
            task_id: "task".into(),
            text: stored,
            candidate_count: Some(2),
            truncated: false,
        }]
    );

    for (text, expected, truncated) in [
        (
            format!(
                "{prefix}-----BEGIN EC PRIVATE KEY-----\nsynthetic-private\n-----END EC PRIVATE KEY----- end"
            ),
            expected.clone(),
            false,
        ),
        (text, "start [REDACTED]".into(), false),
        (
            "start -----BEGIN RSA PRIVATE KEY-----\nsynthetic-private".into(),
            "start [REDACTED]".into(),
            true,
        ),
        (
            r"start -----BEGIN OPENSSH PRIVATE KEY-----
synthetic-private"
                .into(),
            "start [REDACTED]".into(),
            true,
        ),
    ] {
        if truncated {
            // A response may already be incomplete when it reaches storage.
            db.put_reviewer_output("run", "task", &text, None).unwrap();
            let stored: String = db
                .connection()
                .query_row(
                    "SELECT text FROM reviewer_outputs WHERE run_id='run' AND task_id='task'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(stored, expected);
        }
        // Legacy rows bypass the write-time redactor.
        db.connection().execute(
            "UPDATE reviewer_outputs SET text=?, truncated=? WHERE run_id='run' AND task_id='task'",
            rusqlite::params![text, truncated],
        ).unwrap();
        let output = &db.list_reviewer_outputs("run").unwrap()[0];
        assert_eq!(output.text, expected);
        assert_eq!(output.truncated, truncated || text.len() > 16384);
    }
}

#[test]
fn base_state_retention_reviewer_outputs_preserve_nul_and_utf8_boundaries() {
    let db = StateDb::open(":memory:").unwrap();
    db.connection()
        .execute_batch(
            "INSERT INTO runs(id,repo,mode,started_at,updated_at,status)
             VALUES ('run','owner/repo','branch','at','at','completed');",
        )
        .unwrap();
    let prefix = "a".repeat(16383);
    let boundary = format!("{prefix}🙂after");
    let exact = format!("{}🙂", "a".repeat(16380));
    for (text, expected, truncated) in [
        ("ordinary text", "ordinary text", false),
        ("before\0after🙂", "before\0after🙂", false),
        (&exact, &exact, false),
        (&boundary, &prefix, true),
    ] {
        let expected = vec![ReviewerOutput {
            task_id: "task".into(),
            text: expected.into(),
            candidate_count: Some(1),
            truncated,
        }];
        db.put_reviewer_output("run", "task", text, Some(1))
            .unwrap();
        assert_eq!(db.list_reviewer_outputs("run").unwrap(), expected);
        // Also exercise uncapped legacy rows, including a split UTF-8 character.
        db.connection().execute(
            "UPDATE reviewer_outputs SET text=?, truncated=0 WHERE run_id='run' AND task_id='task'",
            [text],
        ).unwrap();
        assert_eq!(db.list_reviewer_outputs("run").unwrap(), expected);
    }
}

#[test]
fn base_state_retention_reviewer_writes_cannot_resurrect_expired_artifacts() {
    let mut db = StateDb::open(":memory:").unwrap();
    db.connection()
        .execute_batch(
            "INSERT INTO runs(id,repo,mode,started_at,finished_at,updated_at,status)
         VALUES ('run','owner/repo','branch','2026-01-01','2026-01-01','2026-01-01','completed');",
        )
        .unwrap();
    db.put_reviewer_output("run", "task", "invalid", None)
        .unwrap();
    db.put_reviewer_output("run", "task", "[]", Some(0))
        .unwrap();
    assert_eq!(
        db.list_reviewer_outputs("run").unwrap(),
        vec![ReviewerOutput {
            task_id: "task".into(),
            text: "[]".into(),
            candidate_count: Some(0),
            truncated: false,
        }]
    );
    assert_eq!(
        db.prune_artifacts(opts(false, false, NOW))
            .unwrap()
            .deleted
            .rows,
        1
    );
    assert!(matches!(
        db.put_reviewer_output("run", "task", "[]", Some(0)),
        Err(RetentionError::Expired(Artifact::ReviewerOutputs))
    ));
    assert_eq!(count(&db, "reviewer_outputs"), 0);
    assert!(matches!(
        db.list_reviewer_outputs("run"),
        Err(RetentionError::Expired(Artifact::ReviewerOutputs))
    ));
}

#[test]
fn base_state_retention_manual_preserves_workflows_and_logically_expires_remnants() {
    let mut db = StateDb::open(":memory:").unwrap();
    db.connection().execute_batch("WITH numbers(n) AS (VALUES(1),(2),(3),(4),(5),(6))
        INSERT INTO prs(repo,number,updated_at) SELECT 'owner/repo',n,'2026-01-01' FROM numbers;
        INSERT INTO runs(id,repo,pr,mode,started_at,finished_at,updated_at,status) SELECT 'run-'||number,repo,number,'pr','2026-01-01','2026-01-01','2026-01-01','completed' FROM prs;
        INSERT INTO reviewer_outputs(run_id,task_id,text,truncated) SELECT id,'first','ok',0 FROM runs;
        INSERT INTO reviewer_outputs(run_id,task_id,text,truncated) VALUES ('run-6','oversized',printf('%16777217s','x'),1);
        INSERT INTO run_inputs(run_id,repo,digest,payload_json,created_at) SELECT id,repo,printf('%064d',0),'{}','2026-01-01' FROM runs;
        INSERT INTO pr_commands(repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status,run_id) VALUES
          ('owner/repo',1,'1','review','actor','head','digest','at','at','failed','run-1'),
          ('owner/repo',5,'1','review','actor','head','digest','at','at','pending',NULL);
        INSERT INTO tui_actions(id,request_id,session_id,repo,pr,fingerprint,run_id,finding_id,author,outcome,phase,expected_revision,before_json,request_json,created_at,updated_at) VALUES
          ('id','req','sess','owner/repo',2,'fp','run-2','f','author','open','committed',0,'{}','{}','at','at');
        INSERT INTO feedback_claims VALUES ('owner/repo',3,'owner','at','at');
        INSERT INTO pr_review_leases VALUES ('owner/repo',4,'owner','at','at');
        INSERT INTO findings(fingerprint,repo,pr,file,line,severity,comment_id) VALUES ('0123456789012345678901234567890123456789','owner/repo',6,'a.rs',1,'high','note');").unwrap();
    let report = db.prune_artifacts(opts(false, false, NOW)).unwrap();
    assert_eq!(report.report_scope, ReportScope::Complete);
    assert_eq!(report.protected_runs, 5);
    assert_eq!(report.eligible.rows, 3);
    assert_eq!(
        report.deleted,
        PayloadCount {
            rows: 2,
            payload_bytes: 4
        }
    );
    assert_eq!(
        report.oversized,
        PayloadCount {
            rows: 1,
            payload_bytes: 16_777_217
        }
    );
    assert_eq!(report.tombstoned_remaining, report.oversized);
    for i in 1..=5 {
        let id = format!("run-{i}");
        assert_eq!(db.list_reviewer_outputs(&id).unwrap()[0].text, "ok");
        assert_eq!(
            db.get_run_input_payload(&id, "owner/repo", DIGEST)
                .unwrap()
                .as_deref(),
            Some("{}")
        );
    }
    assert!(matches!(
        db.list_reviewer_outputs("run-6"),
        Err(RetentionError::Expired(Artifact::ReviewerOutputs))
    ));
    assert!(matches!(
        db.get_run_input_payload("run-6", "owner/repo", DIGEST),
        Err(RetentionError::Expired(Artifact::RunInputs))
    ));
    assert_eq!(db.get_run("run-6").unwrap().unwrap().status, "completed");
    assert_eq!(db.posted_fingerprints("owner/repo", 6).unwrap().len(), 1);
    assert_eq!(count(&db, "artifact_scan_cursors"), 0);
}

#[test]
fn base_state_retention_byte_budget_skips_a_row_that_does_not_fit_the_remainder() {
    let mut db = StateDb::open(":memory:").unwrap();
    db.connection().execute_batch("INSERT INTO runs(id,repo,mode,started_at,finished_at,updated_at,status) VALUES ('run','owner/repo','branch','2026-01-01','2026-01-01','2026-01-01','completed');
        INSERT INTO reviewer_outputs(run_id,task_id,text,truncated) VALUES
          ('run','a',printf('%10000000s','x'),1),
          ('run','b',printf('%10000000s','x'),1),
          ('run','c','last',0);").unwrap();
    let report = db.prune_artifacts(opts(false, false, NOW)).unwrap();
    assert_eq!(
        report.eligible,
        PayloadCount {
            rows: 3,
            payload_bytes: 20_000_004
        }
    );
    assert_eq!(
        report.deleted,
        PayloadCount {
            rows: 2,
            payload_bytes: 10_000_004
        }
    );
    assert_eq!(report.oversized.rows, 0);
    assert_eq!(report.deferred_rows, 1);
    let remnant: String = db
        .connection()
        .query_row("SELECT task_id FROM reviewer_outputs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(remnant, "b");
}

fn free_pages(db: &StateDb) -> i64 {
    db.connection()
        .pragma_query_value(None, "freelist_count", |r| r.get(0))
        .unwrap()
}

#[test]
fn base_state_compaction_guards_and_checkpoints_before_vacuum() {
    let tmp = TestContext::new().unwrap();
    let db = StateDb::open(&tmp.state).unwrap();
    let c = db.connection();
    c.busy_timeout(Duration::ZERO).unwrap();
    c.execute_batch("PRAGMA wal_autocheckpoint=0; CREATE TABLE filler(text); INSERT INTO filler VALUES (zeroblob(524288)); DELETE FROM filler;
        INSERT INTO runs(id,repo,mode,started_at,updated_at,status) VALUES ('seed','owner/repo','branch','at','at','completed');").unwrap();
    let before = free_pages(&db);
    assert!(before > 0);
    assert!(matches!(
        db.compact_database(false),
        Err(RetentionError::ConfirmationRequired)
    ));
    c.execute_batch("BEGIN").unwrap();
    assert!(matches!(
        db.compact_database(true),
        Err(RetentionError::TransactionActive)
    ));
    c.execute_batch("ROLLBACK; UPDATE runs SET status='running'")
        .unwrap();
    assert!(matches!(
        db.compact_database(true),
        Err(RetentionError::WorkActive)
    ));
    c.execute_batch("UPDATE runs SET status='completed'; INSERT INTO pr_review_leases VALUES ('owner/repo',1,'owner','at','at');").unwrap();
    assert!(matches!(
        db.compact_database(true),
        Err(RetentionError::WorkActive)
    ));
    c.execute_batch("DELETE FROM pr_review_leases; INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',1,'at');
        INSERT INTO pr_commands(repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status) VALUES ('owner/repo',1,'1','review','actor','head','digest','at','at','pending');").unwrap();
    assert!(matches!(
        db.compact_database(true),
        Err(RetentionError::WorkActive)
    ));
    c.execute_batch("DELETE FROM pr_commands").unwrap();
    assert_eq!(free_pages(&db), before);
    let reader = Connection::open(&tmp.state).unwrap();
    reader
        .execute_batch("BEGIN; SELECT count(*) FROM runs")
        .unwrap();
    c.execute_batch("UPDATE runs SET tokens_est=42 WHERE id='seed'")
        .unwrap();
    assert!(matches!(
        db.compact_database(true),
        Err(RetentionError::Busy)
    ));
    assert_eq!(free_pages(&db), before);
    drop(reader);
    let wal = tmp.root().join("state.db-wal");
    let before_wal = fs::metadata(&wal).unwrap().len();
    assert!(before_wal > 524288);
    db.compact_database(true).unwrap();
    // With autocheckpoint disabled, VACUUM appends a small new WAL after
    // TRUNCATE resets the old large WAL. VACUUM alone cannot shrink that WAL.
    assert!(fs::metadata(wal).unwrap().len() < before_wal);
    assert_eq!(free_pages(&db), 0);
    drop(db);
    let reopened = StateDb::open(&tmp.state).unwrap();
    assert_eq!(
        reopened
            .connection()
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        32
    );
    assert_eq!(
        reopened
            .get_run("seed")
            .unwrap()
            .unwrap()
            .metrics
            .tokens_est,
        Some(42)
    );
}
