use std::{collections::BTreeSet, fs, path::Path};

use revu_core::test_support::TestContext;
use revu_engine::state::{SCHEMA_VERSION, StateDb, StateError};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;

#[derive(Deserialize)]
struct Inventory {
    typescript_revision: String,
    foundation_capture: String,
    supplemental_capture: String,
    fixtures: Vec<Fixture>,
}
#[derive(Deserialize)]
struct Fixture {
    version: i64,
    source_version: Option<i64>,
}

#[test]
fn base_state_inventory_opens_every_typescript_input_version() {
    let inventory: Inventory =
        serde_json::from_str(include_str!("../../../parity/state/inventory.json")).unwrap();
    let expected = "9edfdfb";
    assert_eq!(inventory.typescript_revision, expected);
    assert_eq!(
        inventory.foundation_capture,
        "bun parity/state/history/legacy.ts"
    );
    assert_eq!(
        inventory.supplemental_capture,
        "bun parity/state/verify/capture-versions.ts"
    );
    let versions: BTreeSet<_> = inventory.fixtures.iter().map(|f| f.version).collect();
    for version in 0..=SCHEMA_VERSION {
        assert!(
            versions.contains(&version),
            "missing TypeScript inventory v{version}"
        );
    }
    assert_eq!(versions.len(), inventory.fixtures.len());
    assert_eq!(versions.last(), Some(&SCHEMA_VERSION));

    let test = TestContext::new().unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let fresh = StateDb::open(test.root().join("fresh.db")).unwrap();
    let objects = |conn: &Connection| {
        conn.prepare(
            "SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY 1,2",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    };
    let fresh_objects = objects(fresh.connection());
    let user_version = |conn: &Connection| {
        conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap()
    };
    assert_eq!(user_version(fresh.connection()), SCHEMA_VERSION);
    for entry in inventory.fixtures {
        let v = entry.version;
        let directory = if entry.source_version.is_some() {
            "tests/fixtures/state_operations"
        } else {
            "../../parity/state/history/fixtures"
        };
        let source = root.join(directory).join(format!("v{v}.db"));
        let path = test.root().join(format!("v{v}.db"));
        fs::copy(&source, &path).unwrap_or_else(|e| {
            panic!(
                "missing/unreadable TypeScript fixture v{v} at {}: {e}",
                source.display()
            )
        });
        let raw = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap_or_else(|e| panic!("TypeScript fixture v{v}: {e}"));
        assert_eq!(user_version(&raw), v, "TypeScript input v{v}");
        drop(raw);
        let db = StateDb::open(&path).unwrap_or_else(|e| {
            panic!("Rust could not open or migrate TypeScript fixture v{v}: {e}")
        });
        assert_eq!(user_version(db.connection()), SCHEMA_VERSION, "v{v}");
        assert_eq!(objects(db.connection()), fresh_objects, "v{v}");
        let run = db.get_run("historic").unwrap().unwrap();
        assert_eq!(
            (run.repo.as_str(), run.metrics.tokens_est),
            ("owner/repo", Some(42)),
            "v{v}"
        );
        assert_eq!(
            db.get_pr_state("owner/repo", 1)
                .unwrap()
                .unwrap()
                .summary_comment_id
                .as_deref(),
            Some("summary"),
            "v{v}"
        );
        assert_eq!(
            db.lookup_feedback_state("owner/repo", 1, &"a".repeat(40))
                .unwrap()
                .unwrap()
                .comment_id,
            "comment",
            "v{v}"
        );
    }
}

#[test]
fn base_state_compat_future_version_is_not_rewritten() {
    let test = TestContext::new().unwrap();
    let db = StateDb::open(&test.state).unwrap();
    db.connection()
        .pragma_update(None, "user_version", SCHEMA_VERSION + 1)
        .unwrap();
    drop(db);
    let bytes = fs::read(&test.state).unwrap();
    assert!(
        matches!(StateDb::open(&test.state), Err(StateError::UnsupportedVersion(v)) if v == SCHEMA_VERSION + 1)
    );
    assert_eq!(fs::read(&test.state).unwrap(), bytes);
}
