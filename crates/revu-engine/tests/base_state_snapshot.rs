use std::{fs, os::unix::fs::symlink, path::Path};

use revu_core::test_support::TestContext;
use revu_engine::state::{StateDb, db::snapshot::SnapshotError};

const GIB: u64 = 1024 * 1024 * 1024;

#[test]
fn base_state_snapshot_reads_committed_wal_without_touching_source() {
    let tmp = TestContext::new().unwrap();
    let db = StateDb::open(&tmp.state).unwrap();
    let c = db.connection();
    c.execute_batch("PRAGMA wal_autocheckpoint=0;
        INSERT INTO runs(id,repo,mode,started_at,updated_at,status) VALUES ('committed','owner/repo','pr','at','at','completed');
        BEGIN IMMEDIATE;
        INSERT INTO runs(id,repo,mode,started_at,updated_at,status) VALUES ('uncommitted','owner/repo','pr','at','at','running');").unwrap();
    let capture = || {
        [
            "state.db",
            "state.db-wal",
            "state.db-shm",
            "state.db-journal",
        ]
        .map(|name| fs::read(tmp.root().join(name)).ok())
    };
    let before = capture();
    assert!(before[..3].iter().all(Option::is_some));
    assert!(before[3].is_none());
    let snapshot = StateDb::open_read_only(&tmp.state).unwrap();
    assert!(snapshot.state().get_run("committed").unwrap().is_some());
    assert!(snapshot.state().get_run("uncommitted").unwrap().is_none());
    let read_only = snapshot.state().connection();
    assert!(read_only.execute("DELETE FROM runs", []).is_err());
    read_only.pragma_update(None, "query_only", false).unwrap();
    assert_eq!(
        read_only
            .execute("DELETE FROM runs", [])
            .unwrap_err()
            .sqlite_error_code(),
        Some(rusqlite::ErrorCode::ReadOnly)
    );
    drop(snapshot);
    assert_eq!(capture(), before);
}

fn invalid(path: &Path, expected: &str) {
    let result = StateDb::open_read_only(path);
    assert!(
        matches!(result, Err(SnapshotError::Invalid(message)) if message == expected),
        "expected {expected}, got {:?}",
        result.err()
    );
}

#[test]
fn base_state_snapshot_validates_main_sidecars_headers_and_schemas() {
    let tmp = TestContext::new().unwrap();
    drop(StateDb::open(&tmp.state).unwrap());
    let link = tmp.root().join("link.db");
    symlink(&tmp.state, &link).unwrap();
    invalid(&link, "state database must be a regular file");
    invalid(tmp.root(), "state database must be a regular file");
    for name in ["state.db-wal", "state.db-shm", "state.db-journal"] {
        let sidecar = tmp.root().join(name);
        symlink(&tmp.state, &sidecar).unwrap();
        invalid(&tmp.state, "state database has unsafe sidecars");
        fs::remove_file(&sidecar).unwrap();
        fs::create_dir(&sidecar).unwrap();
        invalid(&tmp.state, "state database has unsafe sidecars");
        fs::remove_dir(&sidecar).unwrap();
    }
    let journal = tmp.root().join("state.db-journal");
    fs::write(&journal, [1]).unwrap();
    invalid(&tmp.state, "state database has an active rollback journal");
    fs::remove_file(journal).unwrap();
    let bad = tmp.root().join("bad.db");
    fs::write(&bad, [0; 100]).unwrap();
    invalid(&bad, "invalid state database");
    let unsupported = "unsupported state database schema for preview";
    let db = StateDb::open(&tmp.state).unwrap();
    db.connection()
        .execute_batch("PRAGMA user_version=31")
        .unwrap();
    invalid(&tmp.state, unsupported);
    db.connection()
        .execute_batch("PRAGMA user_version=32; CREATE VIEW unsupported AS SELECT 1")
        .unwrap();
    invalid(&tmp.state, unsupported);
    db.connection().execute_batch("DROP VIEW unsupported; CREATE TRIGGER unsupported AFTER UPDATE ON runs BEGIN SELECT 1; END").unwrap();
    invalid(&tmp.state, unsupported);
}

#[test]
fn base_state_snapshot_combined_input_limit_is_independent_of_main_limit() {
    let tmp = TestContext::new().unwrap();
    drop(StateDb::open(&tmp.state).unwrap());
    let size = fs::metadata(&tmp.state).unwrap().len();
    let file = fs::File::create(tmp.root().join("state.db-wal")).unwrap();
    file.set_len(8 * GIB - size + 1).unwrap();
    invalid(
        &tmp.state,
        "state database combined main/WAL snapshot exceeds 8 GiB preview limit",
    );
}

fn word(bytes: &[u8]) -> u32 {
    u32::from_be_bytes(bytes.try_into().unwrap())
}

fn checksum(input: &[u8], little: bool, [mut s1, mut s2]: [u32; 2]) -> [u32; 2] {
    let word = |bytes: &[u8]| {
        if little {
            u32::from_le_bytes(bytes.try_into().unwrap())
        } else {
            word(bytes)
        }
    };
    let (chunks, rest) = input.as_chunks::<8>();
    assert!(rest.is_empty());
    for chunk in chunks {
        s1 = s1.wrapping_add(word(&chunk[..4])).wrapping_add(s2);
        s2 = s2.wrapping_add(word(&chunk[4..])).wrapping_add(s1);
    }
    [s1, s2]
}

#[test]
fn base_state_snapshot_checks_recovered_size_before_checkpoint() {
    let tmp = TestContext::new().unwrap();
    let db = StateDb::open(&tmp.state).unwrap();
    db.connection().execute_batch("PRAGMA wal_autocheckpoint=0;
        INSERT INTO runs(id,repo,mode,started_at,updated_at) VALUES ('seed','owner/repo','pr','at','at');
        PRAGMA user_version=32;").unwrap();
    let copy = tmp.root().join("sparse-logical.db");
    fs::copy(&tmp.state, &copy).unwrap();
    let mut wal = fs::read(tmp.root().join("state.db-wal")).unwrap();
    let page = word(&wal[8..12]);
    let little = word(&wal[..4]) == 0x377f_0682;
    let frame = 24 + page as usize;
    let final_offset = wal.len() - frame;
    assert_ne!(word(&wal[final_offset + 4..final_offset + 8]), 0);
    let pages = (8 * GIB / u64::from(page) + 1) as u32;
    assert_eq!(word(&wal[final_offset..final_offset + 4]), 1);
    wal[final_offset + 4..final_offset + 8].copy_from_slice(&pages.to_be_bytes());
    // SQLite reads the logical size from page 1 when both header counters agree.
    wal[final_offset + 24 + 28..final_offset + 24 + 32].copy_from_slice(&pages.to_be_bytes());
    let mut sum = checksum(&wal[..24], little, [0, 0]);
    for bytes in wal[32..].chunks_exact_mut(frame) {
        sum = checksum(&bytes[..8], little, sum);
        sum = checksum(&bytes[24..], little, sum);
        bytes[16..20].copy_from_slice(&sum[0].to_be_bytes());
        bytes[20..24].copy_from_slice(&sum[1].to_be_bytes());
    }
    let main_size = fs::metadata(&copy).unwrap().len();
    assert!(main_size + (wal.len() as u64) < 8 * GIB);
    fs::write(tmp.root().join("sparse-logical.db-wal"), &wal).unwrap();
    invalid(
        &copy,
        "recovered state database exceeds 8 GiB preview limit",
    );
    assert_eq!(fs::metadata(copy).unwrap().len(), main_size);
    assert!(!tmp.root().join("sparse-logical.db-shm").exists());
}
