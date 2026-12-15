#[path = "support/codex_fixture.rs"]
mod fixture;

use std::{fs, os::unix::fs::PermissionsExt, time::Duration};

use revu_engine::state::subscription::{Error, SubscriptionCoordinator};
use rusqlite::Connection;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn codex_admission_initialization_is_compatible_and_corruption_is_not_repaired() {
    let fixture = fixture::CodexFixture::new().unwrap();
    let c = SubscriptionCoordinator::new(&fixture.auth_file, 1).unwrap();
    let gate = c.gate_path();
    let journal = gate.with_file_name(format!(
        "{}-journal",
        gate.file_name().unwrap().to_string_lossy()
    ));
    fs::write(&journal, b"fixture stray journal").unwrap();
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o600)).unwrap();
    let cancel = CancellationToken::new();
    assert_eq!(
        c.cooldown(100, Duration::ZERO, &cancel).await,
        Err(Error::Storage)
    );
    assert!(!gate.exists(), "failed bootstrap published a database");
    fs::remove_file(journal).unwrap();
    assert_eq!(c.cooldown(100, Duration::ZERO, &cancel).await, Ok(None));
    let db = Connection::open(&gate).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, u8>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row(
            "SELECT id,version,capacity,classification,resets_at FROM subscription_state",
            [],
            |r| Ok((
                r.get::<_, u8>(0)?,
                r.get::<_, u8>(1)?,
                r.get::<_, u8>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<i64>>(4)?
            ))
        )
        .unwrap(),
        (1, 1, 1, None, None)
    );
    db.execute_batch("PRAGMA user_version=2").unwrap();
    drop(db);
    let before = fs::read(&gate).unwrap();
    assert_eq!(
        c.cooldown(100, Duration::ZERO, &cancel).await,
        Err(Error::Storage)
    );
    assert_eq!(fs::read(gate).unwrap(), before);
    assert!(!fixture.context.state.exists());
}
