use revu_core::state::{FingerprintInput, finding_fingerprint};
use revu_core::test_support::TestContext;
use revu_engine::state::{StateDb, db::run_results::result, db::transactions::*};
use rusqlite::types::ValueRef;
use serde_json::{Map, Value, json};

const AT: &str = "2026-01-01T00:00:00.000Z";
const REPO: &str = "Owner/Repo";
const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TREE: &str = "cccccccccccccccccccccccccccccccccccccccc";
const NEXT: &str = "dddddddddddddddddddddddddddddddddddddddd";

fn start(db: &StateDb, id: &str, pr: Option<i64>, planned: i64, pid: Option<i64>) {
    db.start_run(StartRun {
        id,
        repo: REPO,
        pr,
        mode: if pr.is_some() { "pr" } else { "branch" },
        started_at: Some(AT),
        pid,
        metrics: RunMetrics {
            planned: Some(planned),
            tokens_est: pr.filter(|_| id == "post").map(|_| 17),
            ..RunMetrics::default()
        },
    })
    .unwrap();
}

fn post<'a>(id: &'a str, findings: &'a [PostedFinding<'a>]) -> SuccessfulPost<'a> {
    SuccessfulPost {
        repo: REPO,
        pr: 7,
        head_sha: HEAD,
        summary_comment_id: "11",
        run_id: id,
        findings,
        static_pending: true,
        summary_markdown: Some("report"),
        continuity: ReviewedContinuity::default(),
        finish: FinishRun {
            finished_at: Some(AT),
            ..FinishRun::default()
        },
    }
}

fn finding(fp: &str) -> PostedFinding<'_> {
    PostedFinding {
        fingerprint: fp,
        file: "./src\\main.rs",
        line: 5,
        rule_id: Some("rule"),
        severity: "high",
        comment_id: "22",
        thread_id: Some("thread"),
        last_seen_comment_id: None,
        current_sha: None,
        current_blob: None,
    }
}

fn sql_row(db: &StateDb, sql: &str, key: &str) -> Value {
    db.connection()
        .query_row(sql, [key], |r| {
            let mut map = Map::new();
            for (i, column) in r.as_ref().column_names().enumerate() {
                let value = match r.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => json!(n),
                    ValueRef::Real(n) => json!(n),
                    ValueRef::Text(s) => json!(std::str::from_utf8(s).unwrap()),
                    ValueRef::Blob(_) => unreachable!(),
                };
                map.insert(column.into(), value);
            }
            Ok(Value::Object(map))
        })
        .unwrap()
}

fn run(db: &StateDb, id: &str) -> Value {
    let persisted = sql_row(db, "SELECT * FROM runs WHERE id = ?", id);
    let readback = serde_json::to_value(db.get_run(id).unwrap().unwrap()).unwrap();
    for (key, read) in readback.as_object().unwrap() {
        let actual = &persisted[key];
        if read.is_boolean() {
            assert_eq!(
                read.as_bool(),
                actual.as_i64().map(|n| n != 0),
                "{id}.{key}"
            );
        } else {
            assert_eq!(actual, read, "{id}.{key}");
        }
    }
    persisted
}

fn omit_clock(mut v: Value, field: &str) -> Value {
    assert!(
        v.as_object_mut()
            .unwrap()
            .remove(field)
            .unwrap()
            .as_str()
            .unwrap()
            .ends_with('Z')
    );
    v
}

fn pr(db: &StateDb) -> Value {
    omit_clock(
        json!(db.get_pr_state(REPO, 7).unwrap().unwrap()),
        "updated_at",
    )
}

fn output(db: &StateDb, id: &str, fp: &str) -> Value {
    json!({"pr": pr(db), "run": run(db, id),
        "finding": omit_clock(sql_row(db, "SELECT * FROM findings WHERE fingerprint = ?", fp), "posted_at"),
        "readback": db.lookup_feedback_state(REPO, 7, fp).unwrap().unwrap(),
        "fingerprints": db.posted_fingerprints(REPO, 7).unwrap()})
}

#[test]
fn base_state_transactions_match_typescript_capture() {
    let fixture = TestContext::new().unwrap();
    let mut db = StateDb::open(&fixture.state).unwrap();
    let oracle: Value =
        serde_json::from_str(include_str!("fixtures/state_operations/transactions.json")).unwrap();
    let fingerprint = finding_fingerprint(FingerprintInput {
        repo: REPO,
        file: "./src\\main.rs",
        rule_id: Some("rule"),
        kind: "bug",
        line_text: "let sample = true;",
    })
    .unwrap();
    assert_eq!(fingerprint, oracle["fp"].as_str().unwrap());
    let fp = fingerprint.as_str();
    start(&db, "post", Some(7), 2, Some(12));
    assert_eq!(run(&db, "post"), oracle["started"]);
    db.update_run_progress("post", None, Some(1), Some(AT))
        .unwrap();
    assert_eq!(run(&db, "post"), oracle["progress"]);
    start(&db, "finish", None, 0, Some(13));
    db.finish_run(
        "finish",
        FinishRun {
            status: RunStatus::Failed,
            finished_at: Some(AT),
            metrics: RunMetrics {
                tokens_est: Some(34),
                ..RunMetrics::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(run(&db, "finish"), oracle["finish"]);
    start(&db, "abort", None, 0, Some(13));
    db.abort_run(
        "abort",
        FinishRun {
            finished_at: Some(AT),
            ..FinishRun::default()
        },
    )
    .unwrap();
    db.abort_run(
        "abort",
        FinishRun {
            finished_at: Some("2026-01-02T00:00:00.000Z"),
            ..FinishRun::default()
        },
    )
    .unwrap();
    assert_eq!(run(&db, "abort"), oracle["abort"]);
    db.upsert_pr_summary(REPO, 7, "before").unwrap();
    db.mark_polled(REPO, 7, NEXT, true).unwrap();
    assert_eq!(pr(&db), oracle["before"]);
    let findings = [finding(fp)];
    let mut posted = post("post", &findings);
    let blobs = format!(r#"{{"version":1,"blobs":{{"src/main.rs":"{BASE}"}}}}"#);
    posted.continuity = ReviewedContinuity {
        base_sha: Some(BASE),
        tree_sha: Some(TREE),
        blobs_json: Some(&blobs),
    };
    posted.finish.metrics = RunMetrics {
        profile: Some("deep".into()),
        completed: Some(2),
        successful: Some(2),
        ..RunMetrics::default()
    };
    db.record_successful_post(posted).unwrap();
    assert_eq!(output(&db, "post", fp), oracle["completed"]);
    assert_eq!(db.get_pending_static_prs(REPO).unwrap().len(), 1);
    db.mark_polled(REPO, 7, NEXT, true).unwrap();
    start(&db, "partial", Some(7), 0, None);
    let findings = [PostedFinding {
        comment_id: "23",
        thread_id: None,
        ..finding(fp)
    }];
    let mut partial = post("partial", &findings);
    partial.head_sha = NEXT;
    partial.summary_comment_id = "12";
    partial.static_pending = false;
    partial.finish.status = RunStatus::Partial;
    partial.finish.metrics.profile = Some("standard".into());
    db.record_successful_post(partial).unwrap();
    drop(db);
    let db = StateDb::open(&fixture.state).unwrap();
    assert_eq!(output(&db, "partial", fp), oracle["partial"]);
    assert_eq!(db.list_open_findings(REPO, 7).unwrap().len(), 1);
    assert!(db.get_pending_static_prs(REPO).unwrap().is_empty());
}

#[test]
fn base_state_static_summary_cas_requires_review_lease_and_exact_snapshot() {
    use revu_engine::state::db::fixcheck::{LeaseKind, PullLease};

    for change in ["owner", "head", "id", "markdown", "pending", "none"] {
        let ctx = TestContext::new().unwrap();
        let mut db = StateDb::open(&ctx.state).unwrap();
        start(&db, "post", Some(7), 1, None);
        db.record_successful_post(post("post", &[])).unwrap();
        let prior = db.get_pr_state(REPO, 7).unwrap().unwrap();
        let lease = PullLease {
            repo: REPO,
            pr: 7,
            owner: "refresh",
            kind: LeaseKind::Review,
        };
        assert!(db.acquire_pull_lease(lease, Some(AT), AT).unwrap());
        let sql = match change {
            "owner" => "UPDATE pr_review_leases SET owner = 'replacement'",
            "head" => "UPDATE prs SET last_reviewed_sha = ?1",
            "id" => "UPDATE prs SET summary_comment_id = '22'",
            "markdown" => "UPDATE prs SET summary_markdown = summary_markdown || ' '",
            "pending" => "UPDATE prs SET static_pending = 0",
            _ => "",
        };
        match change {
            "head" => {
                db.connection().execute(sql, [NEXT]).unwrap();
            }
            "none" => {}
            _ => {
                db.connection().execute(sql, []).unwrap();
            }
        }
        let before = serde_json::to_value(db.get_pr_state(REPO, 7).unwrap()).unwrap();
        let matched = db
            .update_static_summary(lease, &prior, "refreshed", false)
            .unwrap();
        assert_eq!(matched, change == "none", "{change}");
        let row = db.get_pr_state(REPO, 7).unwrap().unwrap();
        if matched {
            assert_eq!(row.summary_markdown.as_deref(), Some("refreshed"));
            assert!(!row.static_pending);
        } else {
            assert_eq!(serde_json::to_value(row).unwrap(), before, "{change}");
        }
    }
}

fn finish_with_result(stdout_json: &str) -> FinishRun<'_> {
    FinishRun {
        status: RunStatus::Completed,
        finished_at: Some(AT),
        result: Some(RunResult {
            base_sha: BASE,
            head_sha: HEAD,
            stdout_json,
        }),
        ..FinishRun::default()
    }
}

#[test]
fn base_state_finish_run_failure_clears_saved_result() {
    let fixture = TestContext::new().unwrap();
    let mut db = StateDb::open(&fixture.state).unwrap();
    let id = "finish";
    let stdout_json = "{\"exit_code\":0}\n";
    start(&db, id, None, 0, None);
    db.finish_run(id, finish_with_result(stdout_json)).unwrap();
    assert_eq!(
        result(&fixture.state, id).unwrap().as_deref(),
        Some(stdout_json)
    );

    db.finish_run(
        id,
        FinishRun {
            status: RunStatus::Failed,
            finished_at: Some(AT),
            ..FinishRun::default()
        },
    )
    .unwrap();
    assert_eq!(db.get_run(id).unwrap().unwrap().status, "failed");
    assert_eq!(result(&fixture.state, id).unwrap(), None);
}

#[test]
fn base_state_finish_run_replaces_saved_result() {
    let fixture = TestContext::new().unwrap();
    let mut db = StateDb::open(&fixture.state).unwrap();
    let id = "finish";
    start(&db, id, None, 0, None);
    db.finish_run(id, finish_with_result("{\"exit_code\":0}\n"))
        .unwrap();
    let replacement = "{\"exit_code\":1}\n";
    db.finish_run(id, finish_with_result(replacement)).unwrap();
    assert_eq!(
        result(&fixture.state, id).unwrap().as_deref(),
        Some(replacement)
    );
}

#[test]
fn base_state_post_rolls_back_every_write_on_late_foreign_key_failure() {
    let mut db = StateDb::open(":memory:").unwrap();
    start(&db, "post", Some(7), 0, Some(12));
    db.upsert_pr_summary(REPO, 7, "baseline").unwrap();
    db.mark_polled(REPO, 7, NEXT, true).unwrap();
    let before_pr = json!(db.get_pr_state(REPO, 7).unwrap());
    let before_run = run(&db, "post");
    let findings = [finding(BASE), finding(TREE)];
    db.connection()
        .execute_batch(
            "CREATE TABLE terminal_guard (run_id TEXT REFERENCES runs(id));
        CREATE TRIGGER reject_late AFTER UPDATE OF status ON runs WHEN NEW.status='completed'
        BEGIN INSERT INTO terminal_guard VALUES ('missing-run'); END;",
        )
        .unwrap();
    let result = db.record_successful_post(post("post", &findings));
    assert!(
        matches!(result, Err(TransactionError::Sqlite(e)) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation))
    );
    assert_eq!(json!(db.get_pr_state(REPO, 7).unwrap()), before_pr);
    assert_eq!(run(&db, "post"), before_run);
    assert!(db.posted_fingerprints(REPO, 7).unwrap().is_empty());
    assert!(db.connection().is_autocommit());
    assert!(
        db.connection()
            .pragma_query_value(None, "foreign_keys", |r| r.get::<_, bool>(0))
            .unwrap()
    );
    db.connection()
        .execute_batch("DROP TRIGGER reject_late")
        .unwrap();
    db.record_successful_post(post("post", &findings)).unwrap();
    assert_eq!(db.get_run("post").unwrap().unwrap().status, "completed");
    assert_eq!(db.posted_fingerprints(REPO, 7).unwrap().len(), 2);
    assert!(
        db.connection()
            .execute("INSERT INTO terminal_guard VALUES ('missing-run')", [])
            .is_err()
    );
}
