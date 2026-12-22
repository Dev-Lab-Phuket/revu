//! Private, serialized and durable hosted-only accounting and publication ledger.

use super::{
    admission::{private_directory, verify_private_file},
    contracts::{HostedError, HostedResult, PublicationReceipt, RunIdentity, valid_id},
};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use std::{
    fs::{self, File, OpenOptions},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

const SCHEMA: &str = "
CREATE TABLE spend (
    run_id TEXT NOT NULL PRIMARY KEY,
    identity TEXT NOT NULL,
    day TEXT NOT NULL,
    reserved INTEGER NOT NULL CHECK (reserved > 0),
    actual INTEGER CHECK (actual >= 0),
    uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1))
) STRICT;
CREATE INDEX spend_day ON spend(day);
CREATE TABLE publication (
    repository_id INTEGER NOT NULL,
    pr INTEGER NOT NULL,
    head TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES spend(run_id),
    review_id INTEGER CHECK (review_id > 0),
    PRIMARY KEY (repository_id, pr, head)
) STRICT;
PRAGMA application_id = 1381386323;
PRAGMA user_version = 1;
";
const APPLICATION_ID: i64 = 1_381_386_323;

pub struct HostedState {
    db: Connection,
    // Declared after the DB so the connection closes before releasing the lock.
    _lock: StateLock,
}

struct StateLock(File);

impl Drop for StateLock {
    fn drop(&mut self) {
        // Closing alone is not enough: a child forked for a Docker command
        // shares this open file, and so the lock, until it execs.
        let _ = self.0.unlock();
    }
}

impl HostedState {
    pub fn open(dir: &Path) -> HostedResult<Self> {
        private_directory(dir)?;
        let lock_path = dir.join("hosted.lock");
        let db_path = dir.join("hosted.sqlite3");
        let lock = open_file(&lock_path, true)?;
        lock.try_lock().map_err(|_| {
            HostedError("hosted runtime state is already in use or locking is unavailable")
        })?;
        let guard = StateLock(lock);
        let lock = &guard.0;

        let new = !exists(&db_path)?;
        for entry in fs::read_dir(dir).map_err(|_| state_error())? {
            let entry = entry.map_err(|_| state_error())?;
            match entry.file_name().to_str() {
                Some("hosted.lock" | "hosted.sqlite3" | "hosted.sqlite3-journal") => {
                    open_file(&entry.path(), false)?;
                }
                _ => {
                    return Err(HostedError(
                        "hosted state directory contains unexpected entries",
                    ));
                }
            }
        }
        if new {
            if lock.metadata().map_err(|_| state_error())?.len() != 0
                || exists(&dir.join("hosted.sqlite3-journal"))?
            {
                return Err(HostedError("hosted accounting database is missing"));
            }
            open_file(&db_path, true)?;
        }
        let mut db = sql(Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        ))?;
        let journal: String =
            sql(db.pragma_update_and_check(None, "journal_mode", "DELETE", |r| r.get(0)))?;
        if journal != "delete" {
            return Err(state_error());
        }
        sql(db.pragma_update(None, "synchronous", "EXTRA"))?;
        sql(db.pragma_update(None, "fullfsync", true))?;
        sql(db.pragma_update(None, "foreign_keys", true))?;
        sql(db.pragma_update(None, "trusted_schema", false))?;
        // The lock file is marked only after the schema commits, so an unmarked
        // directory with an empty database is an interrupted first start. It
        // cannot have recorded any spend.
        let unmarked = lock.metadata().map_err(|_| state_error())?.len() == 0;
        if unmarked && is_blank(&db)? {
            let tx = sql(db.transaction())?;
            sql(tx.execute_batch(SCHEMA))?;
            sql(tx.commit())?;
        }
        let application: i64 = sql(db.pragma_query_value(None, "application_id", |r| r.get(0)))?;
        let version: i64 = sql(db.pragma_query_value(None, "user_version", |r| r.get(0)))?;
        if application != APPLICATION_ID || version != 1 {
            return Err(HostedError("unsupported hosted state database"));
        }
        if unmarked {
            use std::io::Write;
            let mut writer = lock;
            writer
                .write_all(b"hosted-state-v1\n")
                .map_err(|_| state_error())?;
            lock.sync_all().map_err(|_| state_error())?;
            File::open(dir)
                .and_then(|file| file.sync_all())
                .map_err(|_| state_error())?;
        }
        Ok(Self { db, _lock: guard })
    }

    pub fn reserve(
        &mut self,
        run: &RunIdentity,
        amount: u64,
        per_run_limit: u64,
        daily_limit: u64,
    ) -> HostedResult<()> {
        self.reserve_on(
            run,
            amount,
            per_run_limit,
            daily_limit,
            &Utc::now().date_naive().to_string(),
        )
    }

    fn reserve_on(
        &mut self,
        run: &RunIdentity,
        amount: u64,
        per_run_limit: u64,
        daily_limit: u64,
        day: &str,
    ) -> HostedResult<()> {
        let id = identity(run)?;
        if amount == 0
            || amount > per_run_limit
            || per_run_limit > daily_limit
            || daily_limit > i64::MAX as u64
        {
            return Err(HostedError(
                "hosted reservation exceeds configured spend limits",
            ));
        }
        let amount = amount as i64;
        let tx = sql(self.db.transaction())?;
        let blocked: bool = sql(tx.query_row("SELECT EXISTS(SELECT 1 FROM spend WHERE actual IS NULL OR actual > reserved OR day > ?1)", [day], |r| r.get(0)))?;
        if blocked {
            return Err(HostedError(
                "hosted spend blocked by unreconciled usage, overrun or clock regression",
            ));
        }
        let spent: i64 = sql(tx.query_row(
            "SELECT COALESCE(SUM(actual), 0) FROM spend WHERE day = ?1",
            [day],
            |r| r.get(0),
        ))?;
        if spent
            .checked_add(amount)
            .is_none_or(|total| total > daily_limit as i64)
        {
            return Err(HostedError("hosted daily spend limit exceeded"));
        }
        let inserted = sql(tx.execute(
            "INSERT INTO spend (run_id, identity, day, reserved) VALUES (?1, ?2, ?3, ?4)",
            params![run.run_id, id, day, amount],
        ))?;
        if inserted != 1 {
            return Err(state_error());
        }
        sql(tx.commit())
    }

    pub fn reconcile(
        &mut self,
        run: &RunIdentity,
        actual_microusd: Option<u64>,
    ) -> HostedResult<()> {
        let id = identity(run)?;
        let tx = sql(self.db.transaction())?;
        let reserved: i64 = sql(tx.query_row(
            "SELECT reserved FROM spend WHERE run_id = ?1 AND identity = ?2 AND actual IS NULL AND uncertain = 0",
            params![run.run_id, id],
            |r| r.get(0),
        ))?;
        let actual = actual_microusd.and_then(|v| i64::try_from(v).ok());
        let updated = sql(tx.execute(
            "UPDATE spend SET actual = ?1, uncertain = ?2 WHERE run_id = ?3",
            params![actual, actual.is_none(), run.run_id],
        ))?;
        if updated != 1 {
            return Err(state_error());
        }
        sql(tx.commit())?;
        let Some(actual) = actual else {
            return Err(HostedError(
                "hosted usage is uncertain; future spend blocked",
            ));
        };
        if actual > reserved {
            return Err(HostedError(
                "hosted accounting overrun; future spend blocked",
            ));
        }
        Ok(())
    }

    pub(super) fn check_publication(&self, run: &RunIdentity) -> HostedResult<()> {
        check_publication(&self.db, run)
    }

    pub fn begin_publication(&mut self, run: &RunIdentity) -> HostedResult<()> {
        let id = identity(run)?;
        let tx = sql(self.db.transaction())?;
        check_publication(&tx, run)?;
        let accounted: bool = sql(tx.query_row("SELECT EXISTS(SELECT 1 FROM spend WHERE run_id = ?1 AND identity = ?2 AND actual <= reserved)", params![run.run_id, id], |r| r.get(0)))?;
        if !accounted {
            return Err(HostedError("hosted publication not accounted"));
        }
        let inserted = sql(tx.execute(
            "INSERT INTO publication (repository_id, pr, head, run_id) VALUES (?1, ?2, ?3, ?4)",
            params![run.repository_id, run.pr, run.head, run.run_id],
        ))?;
        if inserted != 1 {
            return Err(HostedError("hosted publication intent was not recorded"));
        }
        sql(tx.commit())
    }

    /// Withdraw an intent whose write was provably never dispatched.
    pub(super) fn withdraw_publication(&mut self, run: &RunIdentity) -> HostedResult<()> {
        let tx = sql(self.db.transaction())?;
        let removed = sql(tx.execute(
            "DELETE FROM publication WHERE repository_id = ?1 AND pr = ?2 AND head = ?3 AND run_id = ?4 AND review_id IS NULL",
            params![run.repository_id, run.pr, run.head, run.run_id],
        ))?;
        if removed != 1 {
            return Err(HostedError("no matching hosted publication intent"));
        }
        sql(tx.commit())
    }

    pub fn finish_publication(
        &mut self,
        run: &RunIdentity,
        receipt: &PublicationReceipt,
    ) -> HostedResult<()> {
        let id = identity(run)?;
        if receipt.head != run.head || !valid_id(receipt.review_id) {
            return Err(HostedError("invalid hosted publication receipt"));
        }
        let tx = sql(self.db.transaction())?;
        let recorded: Option<String> = sql(tx
            .query_row(
                "SELECT identity FROM spend WHERE run_id = ?1",
                [&run.run_id],
                |r| r.get(0),
            )
            .optional())?;
        if recorded.as_deref() != Some(id.as_str()) {
            return Err(HostedError("hosted publication identity mismatch"));
        }
        let changed = sql(tx.execute("UPDATE publication SET review_id = ?1 WHERE repository_id = ?2 AND pr = ?3 AND head = ?4 AND run_id = ?5 AND review_id IS NULL", params![receipt.review_id, run.repository_id, run.pr, run.head, run.run_id]))?;
        if changed != 1 {
            return Err(HostedError("no matching hosted publication intent"));
        }
        sql(tx.commit())
    }
}

fn check_publication(db: &Connection, run: &RunIdentity) -> HostedResult<()> {
    let used: bool = sql(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM publication WHERE repository_id = ?1 AND pr = ?2 AND (head = ?3 OR review_id IS NULL))",
        params![run.repository_id, run.pr, run.head],
        |r| r.get(0),
    ))?;
    if used {
        return Err(HostedError(
            "hosted publication already attempted or uncertain",
        ));
    }
    Ok(())
}

fn is_blank(db: &Connection) -> HostedResult<bool> {
    sql(db.query_row(
        "SELECT (SELECT COUNT(*) FROM sqlite_schema) = 0 \
         AND (SELECT application_id FROM pragma_application_id) = 0 \
         AND (SELECT user_version FROM pragma_user_version) = 0",
        [],
        |r| r.get(0),
    ))
}

fn exists(path: &Path) -> HostedResult<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(state_error()),
    }
}

fn open_file(path: &Path, create: bool) -> HostedResult<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(create)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| state_error())?;
    verify_private_file(&file)?;
    Ok(file)
}

fn identity(run: &RunIdentity) -> HostedResult<String> {
    if !run.is_valid() {
        return Err(HostedError("invalid hosted ledger run identity"));
    }
    serde_json::to_string(run).map_err(|_| state_error())
}

fn sql<T>(result: rusqlite::Result<T>) -> HostedResult<T> {
    result.map_err(|_| state_error())
}

fn state_error() -> HostedError {
    HostedError("hosted durable state operation failed")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fixture() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let path = dir.path().canonicalize().unwrap();
        (dir, path)
    }

    fn run() -> RunIdentity {
        RunIdentity {
            run_id: uuid::Uuid::new_v4().to_string(),
            installation_id: 1,
            repository_id: 2,
            pr: 3,
            base: "a".repeat(40),
            head: "b".repeat(40),
        }
    }

    #[test]
    fn rollover_and_lock_are_independent_of_local_state() {
        let (_dir, path) = fixture();
        let mut store = HostedState::open(&path).unwrap();
        assert!(HostedState::open(&path).is_err());
        let run = run();
        store.reserve_on(&run, 90, 90, 100, "2026-12-22").unwrap();
        store.reconcile(&run, Some(80)).unwrap();
        let next = RunIdentity {
            run_id: uuid::Uuid::new_v4().to_string(),
            ..run
        };
        assert!(store.reserve_on(&next, 21, 90, 100, "2026-12-22").is_err());
        assert!(store.reserve_on(&next, 21, 90, 100, "2026-12-21").is_err());
        store.reserve_on(&next, 90, 90, 100, "2026-12-23").unwrap();
    }

    #[test]
    fn closing_state_releases_the_lock_despite_an_inherited_descriptor() {
        let (_dir, path) = fixture();
        let store = HostedState::open(&path).unwrap();
        // A concurrently forked child shares this open file until it execs.
        let inherited = store._lock.0.try_clone().unwrap();
        assert!(HostedState::open(&path).is_err());
        drop(store);
        assert!(HostedState::open(&path).is_ok());
        drop(inherited);
    }

    #[test]
    fn unreconciled_reservation_blocks_after_restart_and_rollover() {
        let (_dir, path) = fixture();
        let mut store = HostedState::open(&path).unwrap();
        store.reserve_on(&run(), 90, 90, 100, "2026-12-22").unwrap();
        drop(store);

        let mut store = HostedState::open(&path).unwrap();
        let error = store
            .reserve_on(&run(), 1, 90, 100, "2026-12-23")
            .unwrap_err();
        assert_eq!(
            error.0,
            "hosted spend blocked by unreconciled usage, overrun or clock regression"
        );
    }

    #[test]
    fn uncertain_usage_and_overruns_block_after_restart() {
        for actual in [None, Some(91)] {
            let (_dir, path) = fixture();
            let mut store = HostedState::open(&path).unwrap();
            let first = run();
            store.reserve_on(&first, 90, 90, 100, "2026-12-22").unwrap();
            let mut forged = first.clone();
            forged.base = "c".repeat(40);
            assert!(store.reconcile(&forged, Some(0)).is_err());
            assert!(store.reconcile(&first, actual).is_err());
            drop(store);
            let mut store = HostedState::open(&path).unwrap();
            assert!(store.reconcile(&first, Some(0)).is_err());
            assert!(store.reserve_on(&run(), 1, 90, 100, "2026-12-23").is_err());
            assert!(store.begin_publication(&first).is_err());
        }
    }

    #[test]
    fn publication_intent_blocks_replay_and_checks_receipt_identity() {
        let (_dir, path) = fixture();
        let mut store = HostedState::open(&path).unwrap();
        let first = run();
        store.reserve_on(&first, 90, 90, 100, "2026-12-22").unwrap();
        assert!(store.begin_publication(&first).is_err());
        store.reconcile(&first, Some(1)).unwrap();
        store.begin_publication(&first).unwrap();
        drop(store);
        let mut store = HostedState::open(&path).unwrap();
        let second = run();
        store
            .reserve_on(&second, 90, 90, 100, "2026-12-22")
            .unwrap();
        store.reconcile(&second, Some(1)).unwrap();
        assert!(store.begin_publication(&second).is_err());
        assert!(
            store
                .finish_publication(
                    &first,
                    &PublicationReceipt {
                        review_id: 9,
                        head: "d".repeat(40)
                    }
                )
                .is_err()
        );
        let receipt = PublicationReceipt {
            review_id: 9,
            head: first.head.clone(),
        };
        assert!(store.finish_publication(&second, &receipt).is_err());
        store.finish_publication(&first, &receipt).unwrap();
        assert!(store.finish_publication(&first, &receipt).is_err());
        assert!(store.begin_publication(&second).is_err());
    }

    #[test]
    fn interrupted_first_start_recovers_without_reinitializing_a_used_ledger() {
        let (_dir, path) = fixture();
        // A crash after creating both files, before committing the schema.
        open_file(&path.join("hosted.lock"), true).unwrap();
        open_file(&path.join("hosted.sqlite3"), true).unwrap();
        let mut store = HostedState::open(&path).unwrap();
        store.reserve_on(&run(), 90, 90, 100, "2026-12-22").unwrap();
        drop(store);

        // A crash after the commit, before the marker, must keep the ledger.
        let lock = path.join("hosted.lock");
        OpenOptions::new()
            .write(true)
            .open(&lock)
            .unwrap()
            .set_len(0)
            .unwrap();
        let mut store = HostedState::open(&path).unwrap();
        assert!(store.reserve_on(&run(), 1, 90, 100, "2026-12-22").is_err());
        drop(store);
        assert_ne!(fs::metadata(&lock).unwrap().len(), 0);

        // Once marked, an emptied database is lost accounting, not a new start.
        fs::File::options()
            .write(true)
            .open(path.join("hosted.sqlite3"))
            .unwrap()
            .set_len(0)
            .unwrap();
        assert!(HostedState::open(&path).is_err());
    }

    #[test]
    fn deleted_db_is_not_silently_reinitialized() {
        let (_dir, path) = fixture();
        drop(HostedState::open(&path).unwrap());
        fs::remove_file(path.join("hosted.sqlite3")).unwrap();
        assert!(HostedState::open(&path).is_err());
    }
}
