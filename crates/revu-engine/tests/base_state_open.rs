use revu_core::test_support::TestContext;
use revu_engine::state::{StateDb, StateError, state_path};
use rusqlite::Connection;
use std::ffi::OsStr;
use std::fs;

#[test]
fn base_state_paths_and_pragmas() {
    let fixture = TestContext::new().unwrap();
    let default = fixture.home.join(".local/state/revu/state.db");
    assert_eq!(state_path(&fixture.home, None).unwrap(), default);
    for invalid in ["", "relative.db"] {
        assert!(matches!(
            state_path(&fixture.home, Some(OsStr::new(invalid))),
            Err(StateError::InvalidOverride)
        ));
    }
    assert!(!default.exists());
    assert_eq!(
        state_path(&fixture.home, Some(fixture.state.as_os_str())).unwrap(),
        fixture.state
    );
    let db = StateDb::open(&fixture.state).unwrap();
    let c = db.connection();
    for (key, expected) in [
        ("user_version", 32),
        ("foreign_keys", 1),
        ("busy_timeout", 5000),
    ] {
        assert_eq!(
            c.pragma_query_value(None, key, |r| r.get::<_, i64>(0))
                .unwrap(),
            expected
        );
    }
    assert_eq!(
        c.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    drop(db);
    StateDb::open(&fixture.state).unwrap();
}

#[test]
fn base_state_invalid_files_and_current_schema_fail_closed() {
    let fixture = TestContext::new().unwrap();
    assert!(StateDb::open(&fixture.repo).is_err());
    fs::write(&fixture.state, b"not a database").unwrap();
    assert!(StateDb::open(&fixture.state).is_err());
    assert_eq!(fs::read(&fixture.state).unwrap(), b"not a database");
    fs::remove_file(&fixture.state).unwrap();
    let db = StateDb::open(&fixture.state).unwrap();
    db.connection()
        .execute_batch("ALTER TABLE runs DROP COLUMN cached_input_tokens")
        .unwrap();
    drop(db);
    assert!(
        matches!(StateDb::open(&fixture.state), Err(StateError::Schema(message)) if message.contains("cached_input_tokens"))
    );
    let raw = Connection::open(&fixture.state).unwrap();
    raw.execute_batch("ALTER TABLE runs ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 1")
        .unwrap();
    drop(raw);
    assert!(
        matches!(StateDb::open(&fixture.state), Err(StateError::Schema(message)) if message.contains("cached_input_tokens"))
    );
}

#[test]
#[ignore = "offline cross-runtime parity setup; invoke explicitly with an owned absolute path"]
fn base_state_export_rust_schema() {
    let path =
        std::env::var_os("REVU_PARITY_EXPORT_PATH").expect("explicit disposable export path");
    let path = std::path::Path::new(&path);
    let temp = std::env::temp_dir();
    let parent = path.parent().expect("export must have a parent");
    assert!(path.is_absolute() && !path.exists());
    assert_eq!(parent.canonicalize().unwrap(), temp.canonicalize().unwrap());
    StateDb::open(path).unwrap();
}

#[test]
fn base_state_future_version_is_not_mutated() {
    let fixture = TestContext::new().unwrap();
    let raw = Connection::open(&fixture.state).unwrap();
    raw.execute_batch("CREATE TABLE marker(v TEXT); INSERT INTO marker VALUES ('original'); PRAGMA user_version=33").unwrap();
    drop(raw);
    assert!(matches!(
        StateDb::open(&fixture.state),
        Err(StateError::UnsupportedVersion(33))
    ));
    let raw = Connection::open(&fixture.state).unwrap();
    assert_eq!(
        raw.query_row("SELECT v FROM marker", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "original"
    );
    assert_eq!(
        raw.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
            .unwrap(),
        33
    );
    assert_eq!(
        raw.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type='table'",
            [],
            |r| r.get::<_, u32>(0)
        )
        .unwrap(),
        1
    );
}
