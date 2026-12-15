//! Native SQLite ownership shared by credential mutation and subscription admission.

use std::{
    collections::HashSet,
    ffi::{OsStr, OsString},
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::Duration,
};

use rusqlite::{Connection, ErrorCode, OpenFlags};

pub(crate) const LOCK_SCHEMA: &str = "CREATE TABLE revu_auth_lock (id INTEGER PRIMARY KEY)";
const CREATE_LOCK: &str = "CREATE TABLE IF NOT EXISTS revu_auth_lock (id INTEGER PRIMARY KEY)";

#[derive(Clone, Copy)]
pub(crate) enum LockFailure {
    Busy,
    Storage,
}

impl From<rusqlite::Error> for LockFailure {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::Busy,
            _ => Self::Storage,
        }
    }
}

// Closing a second descriptor to an owned inode can release this process's locks.
static OWNED: LazyLock<Mutex<HashSet<(u64, u64)>>> = LazyLock::new(Mutex::default);

struct Owner((u64, u64));

impl Drop for Owner {
    fn drop(&mut self) {
        if let Ok(mut owners) = OWNED.lock() {
            owners.remove(&self.0);
        }
    }
}

pub(crate) struct Lock {
    pub db: Connection,
    // Close SQLite before relinquishing local ownership.
    _owner: Owner,
}

impl Lock {
    pub(crate) fn open(path: &Path, uid: u32, bootstrap: bool) -> Result<Self, LockFailure> {
        check_sidecars(path, uid, false)?;
        let owner = {
            // Serialize the empty file's creation/close with local inode reservation.
            let mut owners = OWNED.lock().map_err(|_| LockFailure::Storage)?;
            if bootstrap && private_file(path, uid)?.is_none() {
                match OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(path)
                {
                    Ok(file) => {
                        file.sync_all().map_err(|_| LockFailure::Storage)?;
                        sync_directory(path.parent().ok_or(LockFailure::Storage)?)
                            .map_err(|_| LockFailure::Storage)?;
                    }
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(_) => return Err(LockFailure::Storage),
                }
            }
            let meta = private_file(path, uid)?.ok_or(LockFailure::Storage)?;
            if meta.len() > 65_536 || (!bootstrap && meta.len() == 0) {
                return Err(LockFailure::Storage);
            }
            let id = inode(&meta);
            if !owners.insert(id) {
                return Err(LockFailure::Busy);
            }
            Owner(id)
        };
        let db = open_sqlite(path)?;
        let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        if mode != "delete" {
            return Err(LockFailure::Storage);
        }
        db.execute_batch("BEGIN IMMEDIATE")?;
        if bootstrap {
            db.execute_batch(CREATE_LOCK)?;
        }
        check_sidecars(path, uid, false)?;
        if private_file(path, uid)?.as_ref().map(inode) != Some(owner.0) {
            return Err(LockFailure::Storage);
        }
        Ok(Self { db, _owner: owner })
    }

    pub(crate) fn commit(self) -> Result<(), LockFailure> {
        Ok(self.db.execute_batch("COMMIT")?)
    }
}

pub(crate) fn open_sqlite(path: &Path) -> Result<Connection, LockFailure> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::ZERO)?;
    db.execute_batch("PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF")?;
    Ok(db)
}

pub(crate) fn check_sidecars(path: &Path, uid: u32, initializing: bool) -> Result<(), LockFailure> {
    for name in ["-journal", "-wal", "-shm"] {
        let sidecar = suffix(path, name);
        let Some(meta) = private_file(&sidecar, uid)? else {
            continue;
        };
        if initializing || name != "-journal" {
            return Err(LockFailure::Storage);
        }
        if meta.len() == 0 {
            continue;
        }
        let file = match open_read(&sidecar) {
            Ok(file) => file,
            // A peer may have committed and removed the journal.
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Err(LockFailure::Storage),
        };
        if inode(&file.metadata().map_err(|_| LockFailure::Storage)?) != inode(&meta) {
            return Err(LockFailure::Busy);
        }
        let mut header = Vec::new();
        file.take(8)
            .read_to_end(&mut header)
            .map_err(|_| LockFailure::Storage)?;
        if !header.iter().all(|b| *b == 0)
            && header != [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]
        {
            return Err(LockFailure::Storage);
        }
    }
    Ok(())
}

pub(crate) fn private_file(path: &Path, uid: u32) -> Result<Option<Metadata>, LockFailure> {
    match fs::symlink_metadata(path) {
        Ok(meta) if private_metadata(&meta, uid, false) => Ok(Some(meta)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(LockFailure::Storage),
    }
}

pub(crate) fn private_metadata(meta: &Metadata, uid: u32, allow_unlinked: bool) -> bool {
    meta.is_file()
        && meta.uid() == uid
        && meta.mode() & 0o7777 == 0o600
        && (meta.nlink() == 1 || (allow_unlinked && meta.nlink() == 0))
}

pub(crate) fn inode(meta: &Metadata) -> (u64, u64) {
    (meta.dev(), meta.ino())
}

pub(crate) fn suffix(path: &Path, suffix: impl AsRef<OsStr>) -> PathBuf {
    let mut out = OsString::from(path);
    out.push(suffix);
    out.into()
}

pub(crate) fn open_read(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

pub(crate) fn sync_directory(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)?
        .sync_all()
}
