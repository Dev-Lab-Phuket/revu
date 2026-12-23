mod providers_support;

use providers_support::Sandbox;
use revu_core::types::{Finding, FindingKind, FindingSource, Outcome, Severity, Verdict};
use revu_engine::memory::RecallHit;
use revu_engine::providers::build_tui_hit_filter;
use revu_engine::state::db::providers::TuiProjection;
use revu_engine::state::db::{SCHEMA_VERSION, StateDb};
use rusqlite::params;
use std::path::Path;

const REPO: &str = "example/project";
const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TS_DB: &[u8] = include_bytes!("fixtures/providers_state/typescript.db");
const TS_RECALL: &str = include_str!("fixtures/providers_state/recall.json");

fn finding() -> Finding {
    Finding {
        id: FP.into(),
        source: FindingSource::Correctness,
        kind: FindingKind::Bug,
        severity: Severity::Medium,
        file: "./src\\main.rs".into(),
        line: 7,
        end_line: None,
        rule_id: Some("fixture-rule".into()),
        title: "Fixture".into(),
        body: "Fixture".into(),
        suggestion: None,
        suggestion_base: None,
        confidence: 1.0,
        fingerprint: None,
        custom_agent_name: None,
        verdict: Verdict::Real,
        seen_in: None,
        verifier_reason: None,
    }
}

fn check_schema(db: &StateDb) {
    let conn = db.connection();
    assert_eq!(
        conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        SCHEMA_VERSION
    );
    assert!(
        !conn
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap()
    );
}

#[test]
fn providers_vcs_state_installation_cache() {
    for from_ts in [false, true] {
        let sandbox = Sandbox::new();
        let path = sandbox.path("state/test.db");
        if from_ts {
            std::fs::write(&path, TS_DB).unwrap();
        }
        let db = StateDb::open(path).unwrap();
        assert_eq!(db.get_repo_installation("Example/Other").unwrap(), None);
        assert_eq!(
            db.get_repo_installation("EXAMPLE/Project").unwrap(),
            from_ts.then_some(41)
        );
        db.set_repo_installation("Example/Project", 52).unwrap();
        db.set_repo_installation("example/PROJECT", 53).unwrap();
        assert_eq!(db.get_repo_installation(REPO).unwrap(), Some(53));
        assert!(db.set_repo_installation(REPO, 0).is_err());
        let conn = db.connection();
        let columns = conn
            .prepare("SELECT name FROM pragma_table_info('github_installations')")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(columns, ["repo", "installation_id", "updated_at"]);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM github_installations", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        check_schema(&db);
    }
}

#[test]
fn providers_memory_docs_state_recall_and_authoritative_projection() {
    for from_ts in [false, true] {
        let sandbox = Sandbox::new();
        let path = sandbox.path("state/test.db");
        if from_ts {
            std::fs::write(&path, TS_DB).unwrap();
        }
        let mut db = StateDb::open(path).unwrap();
        let input = finding();
        if !from_ts {
            db.retain_outcome(REPO, &input, Outcome::Accepted).unwrap();
        }
        let queries = ["fixture-rule".to_owned()];
        let mut expected: serde_json::Value = serde_json::from_str(TS_RECALL).unwrap();
        for hit in expected.as_array_mut().unwrap() {
            hit.as_object_mut().unwrap().remove("source");
        }
        let recall = |db: &StateDb| {
            serde_json::to_value(db.recall_outcomes("Example/Project", &queries, 1).unwrap())
                .unwrap()
        };
        assert_eq!(recall(&db), expected);
        assert!(
            db.recall_outcomes(REPO, &["not-a-match".into()], 5)
                .unwrap()
                .is_empty()
        );
        assert!(db.recall_outcomes(REPO, &queries, 0).unwrap().is_empty());
        db.connection().execute(
            "INSERT INTO tui_actions(id, request_id, session_id, repo, pr, fingerprint, run_id, finding_id,
             author, outcome, phase, expected_revision, before_json, request_json, created_at, updated_at)
             VALUES ('act', 'request', 'session', ?1, 0, ?2, 'run', ?2, 'fixture', 'accepted',
             'prepared', 0, '{}', '{}', 'fixture', 'fixture')", params![REPO, FP],
        ).unwrap();
        for phase in ["prepared", "undoing"] {
            db.connection()
                .execute(
                    "UPDATE tui_actions SET phase = ?1 WHERE id = 'act'",
                    [phase],
                )
                .unwrap();
            db.retain_outcome(REPO, &input, Outcome::Rejected).unwrap();
            assert_eq!(recall(&db), expected, "outcome changed in {phase} phase");
        }
        let projection = || TuiProjection {
            repo: "EXAMPLE/Project",
            action_id: "act",
            run_id: "run",
            target_fingerprint: FP,
            outcome: Outcome::Accepted,
        };
        assert!(!db.has_current_tui_projection(projection()).unwrap());
        db.connection()
            .execute(
                "UPDATE tui_actions SET phase = 'committed', applied_revision = 1",
                [],
            )
            .unwrap();
        db.connection()
            .execute(
                "UPDATE findings SET outcome_action_id = 'act', outcome_revision = 1",
                [],
            )
            .unwrap();
        assert!(db.has_current_tui_projection(projection()).unwrap());
        let plain = RecallHit {
            id: "plain".into(),
            text: "ordinary recall".into(),
            score: 1.0,
            tags: Vec::new(),
        };
        let mut current = plain.clone();
        current.id = "current".into();
        current.tags = [
            "source:tui",
            "action:act",
            "run:run",
            "phase:apply",
            "outcome:accepted",
            "retention:2",
        ]
        .iter()
        .map(|tag| (*tag).to_owned())
        .chain([format!("target:{FP}")])
        .collect();
        let mut duplicate = current.clone();
        duplicate.tags.push("run:other".into());
        assert_eq!(
            build_tui_hit_filter(None)(REPO, vec![plain.clone(), current.clone()]),
            std::slice::from_ref(&plain)
        );
        assert_eq!(
            build_tui_hit_filter(Some(&db))(
                " EXAMPLE/PROJECT ",
                vec![plain.clone(), duplicate, current.clone()]
            ),
            [plain.clone(), current.clone()]
        );
        assert!(
            !db.has_current_tui_projection(TuiProjection {
                run_id: "other",
                ..projection()
            })
            .unwrap()
        );
        assert!(
            !db.has_current_tui_projection(TuiProjection {
                outcome: Outcome::Rejected,
                ..projection()
            })
            .unwrap()
        );
        db.connection()
            .execute("UPDATE findings SET outcome_revision = 2", [])
            .unwrap();
        assert!(!db.has_current_tui_projection(projection()).unwrap());
        db.connection()
            .execute("UPDATE findings SET outcome_revision = 1", [])
            .unwrap();
        let mut changed = finding();
        changed.file = "other.rs".into();
        changed.line = 33;
        db.retain_outcome(REPO, &changed, Outcome::Fixed).unwrap();
        assert!(!db.has_current_tui_projection(projection()).unwrap());
        assert_eq!(
            build_tui_hit_filter(Some(&db))(REPO, vec![plain.clone(), current]),
            [plain]
        );
        assert_eq!(
            recall(&db)[0]["text"],
            "Outcome: fixed\nFile: src/main.rs:7\nRule: fixture-rule\nSeverity: medium"
        );
        let outcome_row = db
            .connection()
            .query_row(
                "SELECT outcome_revision, outcome_action_id, outcome_source FROM findings",
                [],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(outcome_row, (2, None, None));
        check_schema(&db);
    }
}

#[test]
#[ignore = "invoked explicitly by parity/providers/capture.sh verify"]
fn export_provider_state() {
    let root = std::env::var_os("REVU_PROVIDER_PARITY_DIR").unwrap();
    let root = Path::new(&root);
    assert!(root.is_absolute());
    let path = root.join("rust.db");
    assert!(!path.exists());
    let mut db = StateDb::open(path).unwrap();
    db.set_repo_installation(REPO, 52).unwrap();
    db.retain_outcome(REPO, &finding(), Outcome::Fixed).unwrap();
    check_schema(&db);
}
