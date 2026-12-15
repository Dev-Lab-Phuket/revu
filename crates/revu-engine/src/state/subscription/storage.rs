use std::path::Path;

use rusqlite::Connection;

use super::{Classification, Cooldown, Error, timestamp};
use crate::state::codex_lock::{
    LOCK_SCHEMA, Lock, LockFailure, check_sidecars, open_sqlite, private_file, suffix,
    sync_directory,
};

const STATE_SCHEMA: &str = "CREATE TABLE subscription_state (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, capacity INTEGER NOT NULL, classification TEXT, resets_at INTEGER); PRAGMA user_version=1";

impl From<LockFailure> for Error {
    fn from(error: LockFailure) -> Self {
        match error {
            LockFailure::Busy => Self::Busy,
            LockFailure::Storage => Self::Storage,
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        LockFailure::from(error).into()
    }
}

fn add_state(db: &Connection, cap: u8) -> Result<(), Error> {
    db.execute_batch(STATE_SCHEMA)?;
    db.execute(
        "INSERT INTO subscription_state VALUES (1,1,?,NULL,NULL)",
        [cap],
    )?;
    Ok(())
}

pub(super) fn acquire(path: &Path, uid: u32, cap: u8) -> Result<Lock, Error> {
    if private_file(path, uid)?.is_none() {
        let bootstrap = Lock::open(&suffix(path, ".bootstrap.lock"), uid, true)?;
        validate_lock(&bootstrap.db, false, false)?;
        if private_file(path, uid)?.is_none() {
            check_sidecars(path, uid, true)?;
            let dir = path.parent().ok_or(Error::Storage)?;
            let temporary = tempfile::Builder::new()
                .prefix(".codex-tmp-subscription-")
                .tempfile_in(dir)
                .map_err(|_| Error::Storage)?;
            let db = open_sqlite(temporary.path())?;
            db.execute_batch("BEGIN IMMEDIATE")?;
            db.execute_batch(LOCK_SCHEMA)?;
            add_state(&db, cap)?;
            db.execute_batch("COMMIT")?;
            db.close().map_err(|(_, e)| e)?;
            temporary.as_file().sync_all().map_err(|_| Error::Storage)?;
            // The bootstrap transaction excludes both Rust and TypeScript publishers.
            if private_file(path, uid)?.is_some() {
                return Err(Error::Storage);
            }
            temporary.persist(path).map_err(|_| Error::Storage)?;
            sync_directory(dir).map_err(|_| Error::Storage)?;
        }
        bootstrap.commit()?;
    }
    Ok(Lock::open(path, uid, false)?)
}

fn validate_lock(db: &Connection, state: bool, allow_legacy: bool) -> Result<bool, Error> {
    let mut stmt =
        db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let exists = names == ["revu_auth_lock", "subscription_state"];
    if !((state && exists) || ((!state || allow_legacy) && names == ["revu_auth_lock"])) {
        return Err(Error::Storage);
    }
    let mut stmt = db.prepare("PRAGMA table_info(revu_auth_lock)")?;
    let columns = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(5)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let count: i64 = db.query_row("SELECT count(*) FROM revu_auth_lock", [], |r| r.get(0))?;
    let check: String = db.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    if columns != [("id".into(), "INTEGER".into(), 1)] || count != 0 || check != "ok" {
        return Err(Error::Storage);
    }
    Ok(exists)
}

pub(super) struct State {
    pub capacity: u8,
    pub cooldown: Option<Cooldown>,
}

pub(super) fn state(lock: &Lock, cap: u8, allow_legacy: bool) -> Result<State, Error> {
    let db = &lock.db;
    let exists = validate_lock(db, true, allow_legacy)?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version != i64::from(exists) {
        return Err(Error::Storage);
    }
    if !exists {
        add_state(db, cap)?;
    }
    let mut stmt = db.prepare("PRAGMA table_info(subscription_state)")?;
    let columns = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    if !columns
        .iter()
        .map(|(key, ty)| (key.as_str(), ty.as_str()))
        .eq([
            ("id", "INTEGER"),
            ("version", "INTEGER"),
            ("capacity", "INTEGER"),
            ("classification", "TEXT"),
            ("resets_at", "INTEGER"),
        ])
    {
        return Err(Error::Storage);
    }
    let mut stmt = db.prepare(
        "SELECT id, version, capacity, classification, resets_at FROM subscription_state",
    )?;
    let mut rows = stmt.query([])?;
    let row = rows.next()?.ok_or(Error::Storage)?;
    let id: i64 = row.get(0)?;
    let version: i64 = row.get(1)?;
    let capacity: u8 = row.get(2)?;
    let class: Option<String> = row.get(3)?;
    let reset: Option<i64> = row.get(4)?;
    if id != 1 || version != 1 || !(1..=32).contains(&capacity) || rows.next()?.is_some() {
        return Err(Error::Storage);
    }
    let cooldown = match (class.as_deref(), reset) {
        (None, None) => None,
        (Some(classification @ ("known" | "uncertain")), Some(resets_at))
            if timestamp(resets_at) =>
        {
            Some(Cooldown {
                classification: if classification == "known" {
                    Classification::Known
                } else {
                    Classification::Uncertain
                },
                resets_at,
            })
        }
        _ => return Err(Error::Storage),
    };
    Ok(State { capacity, cooldown })
}

pub(super) fn set_cooldown(lock: &Lock, cooldown: Option<Cooldown>) -> Result<(), Error> {
    let (class, reset) = cooldown
        .map(|c| (Some(c.classification.as_str()), Some(c.resets_at)))
        .unwrap_or_default();
    lock.db.execute(
        "UPDATE subscription_state SET classification=?, resets_at=? WHERE id=1",
        (class, reset),
    )?;
    Ok(())
}
