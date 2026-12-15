//! Durable, adjacent SQLite mutation lock shared with TypeScript (`auth_file.lock`).
use std::{
    collections::HashSet,
    io::{self, Read},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::Duration,
};

use rusqlite::{Connection, ErrorCode, OpenFlags};
use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;

use super::codex_credentials::{
    CodexCredentialSnapshot, CodexCredentialStore, CodexCredentials, CredentialError, inode,
    open_read, suffix, sync_directory,
};

#[derive(Debug, thiserror::Error)]
pub enum LockError {
    #[error(
        "Timed out waiting for Codex auth mutation lock; retry after the other auth operation finishes"
    )]
    Busy,
    #[error("Codex authentication cancelled")]
    Cancelled,
    #[error(
        "Invalid or corrupt Codex auth lock database; choose a dedicated private auth path (do not delete an active lock)"
    )]
    Storage,
    #[error("Cannot release Codex auth lock durably; retry with private storage")]
    Release,
    #[error(transparent)]
    Credentials(#[from] CredentialError),
}

const POLL: Duration = Duration::from_millis(25);
static OWNED: LazyLock<Mutex<Owners>> = LazyLock::new(Mutex::default);
#[derive(Default)]
struct Owners {
    paths: HashSet<PathBuf>,
    inodes: HashSet<(u64, u64)>,
}
struct Owner {
    path: PathBuf,
    inode: Option<(u64, u64)>,
}
impl Owner {
    fn reserve(path: PathBuf) -> Result<Self, LockError> {
        if !OWNED
            .lock()
            .map_err(|_| LockError::Storage)?
            .paths
            .insert(path.clone())
        {
            return Err(LockError::Busy);
        }
        Ok(Self { path, inode: None })
    }
    fn claim_inode(&mut self, id: (u64, u64)) -> Result<(), LockError> {
        if !OWNED
            .lock()
            .map_err(|_| LockError::Storage)?
            .inodes
            .insert(id)
        {
            return Err(LockError::Busy);
        }
        self.inode = Some(id);
        Ok(())
    }
}
impl Drop for Owner {
    fn drop(&mut self) {
        if let Ok(mut owners) = OWNED.lock() {
            owners.paths.remove(&self.path);
            if let Some(id) = self.inode {
                owners.inodes.remove(&id);
            }
        }
    }
}
fn sql(err: rusqlite::Error) -> LockError {
    match err.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => LockError::Busy,
        _ => LockError::Storage,
    }
}

pub struct CodexAuthMutation {
    // SQLite must close before releasing the in-process inode reservation.
    db: Connection,
    _owner: Owner,
    store: CodexCredentialStore,
}
impl CodexAuthMutation {
    pub async fn acquire(
        store: &CodexCredentialStore,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> Result<Self, LockError> {
        loop {
            if cancel.is_cancelled() {
                return Err(LockError::Cancelled);
            }
            if Instant::now() >= deadline {
                return Err(LockError::Busy);
            }
            match Self::attempt(store) {
                Ok(lock) => {
                    if cancel.is_cancelled() || Instant::now() >= deadline {
                        return Err(if cancel.is_cancelled() {
                            LockError::Cancelled
                        } else {
                            LockError::Busy
                        });
                    }
                    if let Err(error) = store.recover_locked() {
                        return lock
                            .finish(Err::<Self, _>(LockError::Credentials(error)))
                            .await;
                    }
                    return Ok(lock);
                }
                Err(LockError::Busy) => (),
                Err(error) => return Err(error),
            }
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(LockError::Cancelled),
                () = sleep_until(deadline.min(Instant::now() + POLL)) => (),
            }
        }
    }

    fn attempt(store: &CodexCredentialStore) -> Result<Self, LockError> {
        // Refuse unsafe credential metadata before creating anything alongside it.
        store.identity()?;
        let path = store.lock_path();
        let mut owner = Owner::reserve(path.clone())?;
        store.prepare(true)?;
        check_journal(store, &path)?;
        // On case-insensitive filesystems an alias can name a just-created inode.
        // Close the create descriptor before any local connection can claim its inode.
        let bootstrap = OWNED.lock().map_err(|_| LockError::Storage)?;
        if store.private_file(&path)?.is_none() {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&path)
            {
                Ok(file) => {
                    file.sync_all().map_err(|_| LockError::Storage)?;
                    sync_directory(store.directory()).map_err(|_| LockError::Storage)?;
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(_) => return Err(LockError::Storage),
            }
        }
        let meta = store.private_file(&path)?.ok_or(LockError::Storage)?;
        if meta.len() > 65_536 {
            return Err(LockError::Storage);
        }
        let id = inode(&meta);
        drop(bootstrap);
        owner.claim_inode(id)?;
        let db = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(sql)?;
        db.busy_timeout(Duration::ZERO).map_err(sql)?;
        db.execute_batch("PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF")
            .map_err(sql)?;
        let mode: String = db
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .map_err(sql)?;
        if mode != "delete" {
            return Err(LockError::Storage);
        }
        db.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS revu_auth_lock (id INTEGER PRIMARY KEY)")
            .map_err(sql)?;
        validate_schema(&db)?;
        check_journal(store, &path)?;
        if store.private_file(&path)?.as_ref().map(inode) != Some(id) {
            return Err(LockError::Storage);
        }
        Ok(Self {
            db,
            _owner: owner,
            store: store.clone(),
        })
    }

    pub fn snapshot(&self) -> Result<Option<CodexCredentialSnapshot>, CredentialError> {
        self.store.snapshot()
    }
    pub fn write(&self, value: &CodexCredentials) -> Result<(), CredentialError> {
        self.store.write_locked(value)
    }
    pub fn logout(&self) -> Result<(), CredentialError> {
        self.store.logout_locked()
    }

    /// Release after a mutation and its durability/cleanup outcome are known. Dropping
    /// without finish rolls the SQLite transaction back, also releasing ownership.
    pub async fn finish<T, E: From<LockError>>(self, outcome: Result<T, E>) -> Result<T, E> {
        let deadline = Instant::now() + Duration::from_secs(60);
        let release = loop {
            match self.db.execute_batch("COMMIT").map_err(sql) {
                Ok(()) => break Ok(()),
                Err(LockError::Busy) if Instant::now() < deadline => {
                    sleep_until(deadline.min(Instant::now() + POLL)).await
                }
                Err(_) => break Err(E::from(LockError::Release)),
            }
        };
        outcome.and_then(|value| release.map(|()| value))
    }
}

fn validate_schema(db: &Connection) -> Result<(), LockError> {
    // The mutation database has no state rows or extension objects. Reject an
    // unexpected SQLite file before any browser work or token request.
    let mut stmt = db
        .prepare("SELECT type, name FROM sqlite_master ORDER BY name")
        .map_err(sql)?;
    let objects = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql)?;
    if objects != [(String::from("table"), String::from("revu_auth_lock"))] {
        return Err(LockError::Storage);
    }
    let mut stmt = db
        .prepare("PRAGMA table_info(revu_auth_lock)")
        .map_err(sql)?;
    let columns = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .map_err(sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql)?;
    let rows: i64 = db
        .query_row("SELECT count(*) FROM revu_auth_lock", [], |row| row.get(0))
        .map_err(sql)?;
    let integrity: String = db
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(sql)?;
    if columns == [("id".into(), "INTEGER".into(), 1)] && rows == 0 && integrity == "ok" {
        Ok(())
    } else {
        Err(LockError::Storage)
    }
}

fn check_journal(store: &CodexCredentialStore, path: &std::path::Path) -> Result<(), LockError> {
    for name in ["-wal", "-shm"] {
        if store.private_file(&suffix(path, name))?.is_some() {
            return Err(LockError::Storage);
        }
    }
    let journal = suffix(path, "-journal");
    let Some(meta) = store.private_file(&journal)? else {
        return Ok(());
    };
    if meta.len() == 0 {
        return Ok(());
    }
    let file = match open_read(&journal) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(LockError::Storage),
    };
    if inode(&file.metadata().map_err(|_| LockError::Storage)?) != inode(&meta) {
        return Err(LockError::Busy);
    }
    let mut header = Vec::new();
    file.take(8)
        .read_to_end(&mut header)
        .map_err(|_| LockError::Storage)?;
    if header.iter().all(|b| *b == 0) || header == [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]
    {
        Ok(())
    } else {
        Err(LockError::Storage)
    }
}
