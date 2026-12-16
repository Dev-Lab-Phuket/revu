use revu_core::test_support::TestContext;
use revu_engine::state::{StateDb, db::SCHEMA_VERSION};
use rusqlite::params;
use serde_json::Value;

const DB: &[u8] = include_bytes!("../../../parity/cache/seed/cache.db");
const VECTORS: &str = include_str!("../../../parity/cache/seed/cache.json");

fn seeded() -> (TestContext, StateDb, Value) {
    let ctx = TestContext::new().unwrap();
    std::fs::write(&ctx.state, DB).unwrap();
    let db = StateDb::open(&ctx.state).unwrap();
    let version: i64 = db
        .connection()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    (ctx, db, serde_json::from_str(VECTORS).unwrap())
}

#[test]
fn cache_cross_runtime_fixture_preserves_ts_payload() {
    let (_ctx, db, vectors) = seeded();
    let hit = &vectors["hit"];
    let (run, stamp, group, usage, components): (String, String, String, String, String) = db
        .connection()
        .query_row(
            "SELECT run_id, created_at, findings_json, usage_json, key_components_json \
             FROM chunk_results WHERE repo = ? AND chunk_key = ? AND verified = 1",
            params![
                hit["repo"].as_str().unwrap(),
                hit["chunk_key"].as_str().unwrap()
            ],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(run, hit["run_id"]);
    assert_eq!(stamp, hit["created_at"]);
    assert_eq!(serde_json::from_str::<Value>(&group).unwrap(), hit["group"]);
    assert_eq!(
        serde_json::from_str::<Value>(&usage).unwrap(),
        serde_json::json!({ "version": 1, "usage": hit["usage"] }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&components).unwrap(),
        vectors["key_components"],
    );
}

#[test]
fn cache_failures_fixture_preserves_distinct_negative_rows() {
    let (_ctx, db, vectors) = seeded();
    let read = |case: &str| -> (String, i64, String) {
        db.connection()
            .query_row(
                "SELECT created_at, verified, findings_json FROM chunk_results WHERE chunk_key = ?",
                [vectors["cases"][case].as_str().unwrap()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
    };
    let (valid_at, verified, valid_group) = read("valid");
    assert_eq!(verified, 1);
    let (stale_at, verified, stale_group) = read("stale");
    assert_eq!(verified, 1);
    assert_eq!(stale_group, valid_group);
    let elapsed = chrono::DateTime::parse_from_rfc3339(&valid_at).unwrap()
        - chrono::DateTime::parse_from_rfc3339(&stale_at).unwrap();
    assert_eq!(elapsed.num_milliseconds(), 7 * 24 * 60 * 60 * 1000 + 1);
    assert_eq!(read("unverified"), (valid_at.clone(), 0, valid_group));
    assert_eq!(read("malformed"), (valid_at, 1, "{}".into()));
}
