use std::{
    collections::HashSet,
    ffi::OsString,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::Duration,
};

use rusqlite::{Connection, ErrorCode, OpenFlags};

use super::{Classification, Cooldown, Error, timestamp};

const LOCK_SCHEMA: &str = "CREATE TABLE revu_auth_lock (id INTEGER PRIMARY KEY)";
const STATE_SCHEMA: &str = "CREATE TABLE subscription_state (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, capacity INTEGER NOT NULL, classification TEXT, resets_at INTEGER); PRAGMA user_version=1";
#[derive(Default)]
struct Ownership {
    paths: HashSet<PathBuf>,
    inodes: HashSet<(u64, u64)>,
}
static OWNED: LazyLock<Mutex<Ownership>> = LazyLock::new(Mutex::default);

pub(super) fn suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut out = OsString::from(path);
    out.push(suffix);
    out.into()
}

pub(super) fn sql(error: rusqlite::Error) -> Error {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Error::Busy,
        _ => Error::Storage,
    }
}

pub(super) fn private_file(path: &Path, uid: u32) -> Result<Option<Metadata>, Error> {
    match fs::symlink_metadata(path) {
        Ok(meta)
            if meta.is_file()
                && meta.uid() == uid
                && meta.mode() & 0o7777 == 0o600
                && meta.nlink() == 1 =>
        {
            Ok(Some(meta))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(Error::Storage),
    }
}

pub(super) fn open_snapshot(path: &Path, original: &Metadata) -> Result<File, Error> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| Error::Storage)?;
    let meta = file.metadata().map_err(|_| Error::Storage)?;
    if (
        meta.dev(),
        meta.ino(),
        meta.len(),
        meta.mode(),
        meta.nlink(),
        meta.uid(),
    ) != (
        original.dev(),
        original.ino(),
        original.len(),
        original.mode(),
        original.nlink(),
        original.uid(),
    ) {
        return Err(Error::Storage);
    }
    Ok(file)
}

pub(super) fn directory_sync(path: &Path) -> Result<(), Error> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| Error::Storage)
}

fn check_sidecars(path: &Path, uid: u32, initializing: bool) -> Result<(), Error> {
    for name in ["-journal", "-wal", "-shm"] {
        let sidecar = suffix(path, name);
        if let Some(meta) = private_file(&sidecar, uid)? {
            if initializing || name != "-journal" {
                return Err(Error::Storage);
            }
            if meta.len() != 0 {
                // The journal may be committed and removed between lstat and open.
                let file = match OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(&sidecar)
                {
                    Ok(file) => file,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(_) => return Err(Error::Storage),
                };
                let opened = file.metadata().map_err(|_| Error::Storage)?;
                if (opened.dev(), opened.ino()) != (meta.dev(), meta.ino()) {
                    return Err(Error::Busy);
                }
                let mut header = Vec::new();
                file.take(8)
                    .read_to_end(&mut header)
                    .map_err(|_| Error::Storage)?;
                if !header.iter().all(|byte| *byte == 0)
                    && header != [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]
                {
                    return Err(Error::Storage);
                }
            }
        }
    }
    Ok(())
}

struct LocalOwner {
    path: PathBuf,
    inode: Option<(u64, u64)>,
}
impl LocalOwner {
    fn reserve(path: &Path) -> Result<Self, Error> {
        if !OWNED
            .lock()
            .map_err(|_| Error::Storage)?
            .paths
            .insert(path.into())
        {
            return Err(Error::Busy);
        }
        Ok(Self {
            path: path.into(),
            inode: None,
        })
    }

    fn reserve_inode(&mut self, meta: &Metadata) -> Result<(), Error> {
        // Case-insensitive paths or mounts can name an already-held SQLite inode.
        // Never open a second descriptor for it, even to validate the header.
        let inode = (meta.dev(), meta.ino());
        if !OWNED
            .lock()
            .map_err(|_| Error::Storage)?
            .inodes
            .insert(inode)
        {
            return Err(Error::Busy);
        }
        self.inode = Some(inode);
        Ok(())
    }
}
impl Drop for LocalOwner {
    fn drop(&mut self) {
        if let Ok(mut owners) = OWNED.lock() {
            owners.paths.remove(&self.path);
            if let Some(inode) = self.inode {
                owners.inodes.remove(&inode);
            }
        }
    }
}

pub(super) struct Lock {
    // Close SQLite before relinquishing local ownership.
    db: Connection,
    _owner: LocalOwner,
}

impl Lock {
    fn open(path: &Path, uid: u32, bootstrap: bool) -> Result<Self, Error> {
        let mut owner = LocalOwner::reserve(path)?;
        check_sidecars(path, uid, false)?;
        if bootstrap && private_file(path, uid)?.is_none() {
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)
            {
                Ok(file) => {
                    file.sync_all().map_err(|_| Error::Storage)?;
                    directory_sync(path.parent().ok_or(Error::Storage)?)?;
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(_) => return Err(Error::Storage),
            }
        }
        let original = private_file(path, uid)?.ok_or(Error::Storage)?;
        owner.reserve_inode(&original)?;
        if original.len() > 65_536 || (!bootstrap && original.len() == 0) {
            return Err(Error::Storage);
        }
        let db = open_sqlite(path)?;
        db.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
        let mode: String = db
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .map_err(sql)?;
        if mode != "delete" {
            return Err(Error::Storage);
        }
        let current = private_file(path, uid)?.ok_or(Error::Storage)?;
        if (current.dev(), current.ino()) != (original.dev(), original.ino()) {
            return Err(Error::Storage);
        }
        if bootstrap {
            db.execute_batch("CREATE TABLE IF NOT EXISTS revu_auth_lock (id INTEGER PRIMARY KEY)")
                .map_err(sql)?;
            validate_lock(&db, false, false)?;
        }
        Ok(Self { db, _owner: owner })
    }

    pub(super) fn commit(self) -> Result<(), Error> {
        // A busy COMMIT leaves the transaction active. Callers must not consider
        // the publication durable on error; dropping the connection rolls it back.
        self.db.execute_batch("COMMIT").map_err(sql)
    }

    pub(super) fn db(&self) -> &Connection {
        &self.db
    }
}

fn open_sqlite(path: &Path) -> Result<Connection, Error> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(sql)?;
    db.busy_timeout(Duration::ZERO).map_err(sql)?;
    db.execute_batch("PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF")
        .map_err(sql)?;
    Ok(db)
}

fn add_state(db: &Connection, cap: u8) -> Result<(), Error> {
    db.execute_batch(STATE_SCHEMA).map_err(sql)?;
    db.execute(
        "INSERT INTO subscription_state VALUES (1,1,?,NULL,NULL)",
        [cap],
    )
    .map_err(sql)?;
    Ok(())
}

pub(super) fn acquire(path: &Path, uid: u32, cap: u8) -> Result<Lock, Error> {
    if private_file(path, uid)?.is_none() {
        let bootstrap = Lock::open(&suffix(path, ".bootstrap.lock"), uid, true)?;
        if private_file(path, uid)?.is_none() {
            check_sidecars(path, uid, true)?;
            let temporary = tempfile::Builder::new()
                .prefix(".codex-tmp-subscription-")
                .tempfile_in(path.parent().ok_or(Error::Storage)?)
                .map_err(|_| Error::Storage)?;
            let db = open_sqlite(temporary.path())?;
            db.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
            db.execute_batch(LOCK_SCHEMA).map_err(sql)?;
            add_state(&db, cap)?;
            db.execute_batch("COMMIT").map_err(sql)?;
            db.close().map_err(|(_, e)| sql(e))?;
            temporary.as_file().sync_all().map_err(|_| Error::Storage)?;
            // Our bootstrap transaction excludes both Rust and TypeScript publishers.
            if private_file(path, uid)?.is_some() {
                return Err(Error::Storage);
            }
            temporary.persist(path).map_err(|_| Error::Storage)?;
            directory_sync(path.parent().ok_or(Error::Storage)?)?;
        }
        bootstrap.commit()?;
    }
    Lock::open(path, uid, false)
}

fn validate_lock(db: &Connection, state: bool, allow_legacy: bool) -> Result<bool, Error> {
    let mut stmt = db
        .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(sql)?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql)?;
    let exists = names == ["revu_auth_lock", "subscription_state"];
    if (state && exists) || ((!state || allow_legacy) && names == ["revu_auth_lock"]) {
        let mut stmt = db
            .prepare("PRAGMA table_info(revu_auth_lock)")
            .map_err(sql)?;
        let columns = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(5)?,
                ))
            })
            .map_err(sql)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql)?;
        let count: i64 = db
            .query_row("SELECT count(*) FROM revu_auth_lock", [], |r| r.get(0))
            .map_err(sql)?;
        let check: String = db
            .query_row("PRAGMA quick_check", [], |r| r.get(0))
            .map_err(sql)?;
        if columns == [("id".into(), "INTEGER".into(), 1)] && count == 0 && check == "ok" {
            return Ok(exists);
        }
    }
    Err(Error::Storage)
}

pub(super) struct State {
    pub capacity: u8,
    pub cooldown: Option<Cooldown>,
}

pub(super) fn state(lock: &Lock, cap: u8, allow_legacy: bool) -> Result<State, Error> {
    let db = lock.db();
    let exists = validate_lock(db, true, allow_legacy)?;
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(sql)?;
    if exists && version != 1 || !exists && version != 0 {
        return Err(Error::Storage);
    }
    if !exists {
        add_state(db, cap)?;
    }
    let mut stmt = db
        .prepare("PRAGMA table_info(subscription_state)")
        .map_err(sql)?;
    let columns = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .map_err(sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql)?;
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
    let mut stmt = db
        .prepare("SELECT id, version, capacity, classification, resets_at FROM subscription_state")
        .map_err(sql)?;
    let mut rows = stmt.query([]).map_err(sql)?;
    let row = rows.next().map_err(sql)?.ok_or(Error::Storage)?;
    let id: i64 = row.get(0).map_err(sql)?;
    let version: i64 = row.get(1).map_err(sql)?;
    let capacity: u8 = row.get(2).map_err(sql)?;
    let class: Option<String> = row.get(3).map_err(sql)?;
    let reset: Option<i64> = row.get(4).map_err(sql)?;
    if id != 1
        || version != 1
        || !(1..=32).contains(&capacity)
        || rows.next().map_err(sql)?.is_some()
    {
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
    lock.db()
        .execute(
            "UPDATE subscription_state SET classification=?, resets_at=? WHERE id=1",
            (class, reset),
        )
        .map_err(sql)?;
    Ok(())
}
