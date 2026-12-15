//! Detached read-only SQLite preview. SQLite never opens a source path.

use std::ffi::OsString;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use tempfile::TempDir;
use thiserror::Error;

use super::{SCHEMA_VERSION, StateDb, StateError, schema};

const LIMIT: u64 = 8 * 1024 * 1024 * 1024;
const RECOVERED_LIMIT: &str = "recovered state database exceeds 8 GiB preview limit";

#[derive(Debug, Error)]
pub enum SnapshotError {
    #[error("state database changed during preview")]
    Changed,
    #[error("{0}")]
    Invalid(&'static str),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Schema(#[from] StateError),
}

/// Owns both the read-only state and its private directory. The connection is
/// dropped before the directory, and no public API hands out the private path.
pub struct StateSnapshot {
    db: StateDb,
    _directory: TempDir,
}

impl StateSnapshot {
    pub fn state(&self) -> &StateDb {
        &self.db
    }
    pub fn connection(&self) -> &Connection {
        self.db.connection()
    }
}

impl StateDb {
    pub fn open_read_only(path: impl AsRef<Path>) -> Result<StateSnapshot, SnapshotError> {
        open_in(path.as_ref(), &std::env::temp_dir(), |_, _| Ok(()))
    }
}

fn open_in(
    path: &Path,
    root: &Path,
    mut before_open: impl FnMut(usize, &Path) -> io::Result<()>,
) -> Result<StateSnapshot, SnapshotError> {
    for attempt in 1..=3 {
        let directory = tempfile::Builder::new()
            .prefix("revu-state-preview-")
            .tempdir_in(root)?;
        let copy = directory.path().join("state.db");
        match capture(path, &copy, &mut before_open) {
            Err(SnapshotError::Changed) if attempt < 3 => continue,
            result => {
                let conn = recover(&copy, result?)?;
                return Ok(StateSnapshot {
                    db: StateDb { conn },
                    _directory: directory,
                });
            }
        }
    }
    unreachable!("the last capture returns success or its error")
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = OsString::from(path.as_os_str());
    name.push(suffix);
    name.into()
}

fn inspect(paths: &[PathBuf; 4]) -> Result<[Option<Metadata>; 4], SnapshotError> {
    let mut entries = [None, None, None, None];
    for (index, path) in paths.iter().enumerate() {
        let info = match fs::symlink_metadata(path) {
            Err(error) if index != 0 && error.kind() == io::ErrorKind::NotFound => continue,
            other => other?,
        };
        if !info.is_file() {
            return Err(SnapshotError::Invalid(if index == 0 {
                "state database must be a regular file"
            } else {
                "state database has unsafe sidecars"
            }));
        }
        match (index, info.len()) {
            (0, size) if size > LIMIT => {
                return Err(SnapshotError::Invalid(
                    "state database main file exceeds 8 GiB preview limit",
                ));
            }
            (0, size) if size < 100 => {
                return Err(SnapshotError::Invalid("invalid state database"));
            }
            (2, size) if size > LIMIT => {
                return Err(SnapshotError::Invalid(
                    "state database has oversized unsafe sidecars",
                ));
            }
            (3, size) if size != 0 => {
                return Err(SnapshotError::Invalid(
                    "state database has an active rollback journal",
                ));
            }
            _ => (),
        }
        entries[index] = Some(info);
    }
    Ok(entries)
}

fn same(a: &Metadata, b: &Metadata) -> bool {
    b.is_file()
        && a.dev() == b.dev()
        && a.ino() == b.ino()
        && a.len() == b.len()
        && a.mtime() == b.mtime()
        && a.mtime_nsec() == b.mtime_nsec()
        && a.ctime() == b.ctime()
        && a.ctime_nsec() == b.ctime_nsec()
}

fn capture(
    path: &Path,
    copy: &Path,
    before_open: &mut impl FnMut(usize, &Path) -> io::Result<()>,
) -> Result<bool, SnapshotError> {
    let paths = [
        path.to_path_buf(),
        sidecar(path, "-wal"),
        sidecar(path, "-shm"),
        sidecar(path, "-journal"),
    ];
    let before = inspect(&paths)?;
    let main_size = before[0].as_ref().map_or(0, Metadata::len);
    let wal_size = before[1].as_ref().map_or(0, Metadata::len);
    if wal_size > LIMIT - main_size {
        return Err(SnapshotError::Invalid(
            "state database combined main/WAL snapshot exceeds 8 GiB preview limit",
        ));
    }
    let mut buffer = vec![0; 1024 * 1024];
    for index in 0..2 {
        let Some(info) = &before[index] else { continue };
        before_open(index, &paths[index])?;
        let mut source = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&paths[index])
        {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Err(SnapshotError::Changed);
            }
            other => other?,
        };
        if !same(info, &source.metadata()?) {
            return Err(SnapshotError::Changed);
        }
        let dest = if index == 0 {
            copy.to_path_buf()
        } else {
            sidecar(copy, "-wal")
        };
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(dest)?;
        let mut remaining = info.len();
        while remaining > 0 {
            let count = remaining.min(buffer.len() as u64) as usize;
            let n = source.read(&mut buffer[..count])?;
            if n == 0 {
                return Err(SnapshotError::Changed);
            }
            output.write_all(&buffer[..n])?;
            remaining -= n as u64;
        }
        if !same(info, &source.metadata()?) {
            return Err(SnapshotError::Changed);
        }
    }
    let after = match inspect(&paths) {
        Err(SnapshotError::Io(error)) if error.kind() == io::ErrorKind::NotFound => {
            return Err(SnapshotError::Changed);
        }
        other => other?,
    };
    // SHM is only a transient index. Never copy it or compare its timestamps.
    for (index, (from, to)) in before.iter().zip(after.iter()).enumerate() {
        let stable = match (from, to) {
            (None, None) => true,
            (Some(a), Some(b)) if index == 2 => a.len() == b.len(),
            (Some(a), Some(b)) => same(a, b),
            _ => false,
        };
        if !stable {
            return Err(SnapshotError::Changed);
        }
    }
    Ok(wal_size > 0)
}

fn read_only(copy: &Path) -> Result<Connection, SnapshotError> {
    let db = Connection::open_with_flags(copy, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON")?;
    Ok(db)
}

fn recover(copy: &Path, has_wal: bool) -> Result<Connection, SnapshotError> {
    {
        let mut file = File::options().read(true).write(true).open(copy)?;
        let mut header = [0; 100];
        file.read_exact(&mut header)?;
        if &header[..16] != b"SQLite format 3\0" {
            return Err(SnapshotError::Invalid("invalid state database"));
        }
        if !has_wal {
            // A WAL-mode main without frames can be read without recovery.
            file.seek(SeekFrom::Start(18))?;
            file.write_all(&[1, 1])?;
        }
    }
    if has_wal {
        let probe = read_only(copy)?;
        let pages: u64 = probe.pragma_query_value(None, "page_count", |r| r.get(0))?;
        let size: u64 = probe.pragma_query_value(None, "page_size", |r| r.get(0))?;
        if size == 0 || pages > LIMIT / size {
            return Err(SnapshotError::Invalid(RECOVERED_LIMIT));
        }
        drop(probe);
        let recovery = Connection::open(copy)?;
        recovery.pragma_update(None, "trusted_schema", false)?;
        recovery.pragma_update(None, "max_page_count", LIMIT / size)?;
        let busy: i64 = recovery.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        if busy != 0 {
            return Err(SnapshotError::Invalid(
                "could not recover private state database preview",
            ));
        }
        recovery.pragma_update(None, "journal_mode", "DELETE")?;
        drop(recovery);
        if fs::metadata(copy)?.len() > LIMIT {
            return Err(SnapshotError::Invalid(RECOVERED_LIMIT));
        }
    }
    let db = read_only(copy)?;
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let executable_schema = db
        .query_row(
            "SELECT 1 FROM sqlite_schema WHERE type IN ('view', 'trigger') LIMIT 1",
            [],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if version != SCHEMA_VERSION || executable_schema {
        return Err(SnapshotError::Invalid(
            "unsupported state database schema for preview",
        ));
    }
    schema::verify(&db)?;
    Ok(db)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn base_state_snapshot_retries_replacements_and_cleans_its_own_paths() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("db");
        drop(StateDb::open(&db).unwrap());
        let unowned = root.path().join("revu-state-preview-unowned");
        fs::create_dir(&unowned).unwrap();
        fs::write(unowned.join("sentinel"), b"keep").unwrap();
        for index in 0..=1 {
            let wal = sidecar(&db, "-wal");
            fs::write(&wal, []).unwrap();
            let mut attempts = 0;
            let snapshot = open_in(&db, root.path(), |i, path| {
                if i == index {
                    attempts += 1;
                    if attempts == 1 {
                        let next = root.path().join("next");
                        fs::copy(path, &next)?;
                        fs::rename(next, path)?;
                    }
                }
                Ok(())
            })
            .unwrap();
            let owned = snapshot._directory.path().to_owned();
            assert_eq!(attempts, 2);
            assert!(owned.is_dir());
            drop(snapshot);
            assert!(!owned.exists());
            fs::remove_file(wal).unwrap();
        }
        let mut attempts = 0;
        let result = open_in(&db, root.path(), |_, path| {
            attempts += 1;
            let next = root.path().join("next");
            fs::copy(path, &next)?;
            fs::rename(next, path)
        });
        assert!(matches!(result, Err(SnapshotError::Changed)));
        assert_eq!(attempts, 3);
        assert_eq!(fs::read(unowned.join("sentinel")).unwrap(), b"keep");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn base_state_snapshot_open_refuses_symlink_swap_for_both_inputs() {
        for target in 0..=1 {
            let root = tempfile::tempdir().unwrap();
            let db = root.path().join("db");
            drop(StateDb::open(&db).unwrap());
            fs::write(sidecar(&db, "-wal"), []).unwrap();
            let replacement = root.path().join("replacement");
            fs::write(&replacement, b"must not be opened").unwrap();
            let mut attempts = 0;
            let result = open_in(&db, root.path(), |index, path| {
                if index == target {
                    attempts += 1;
                    fs::remove_file(path)?;
                    symlink(&replacement, path)?;
                }
                Ok(())
            });
            assert!(
                matches!(result, Err(SnapshotError::Io(e)) if e.raw_os_error() == Some(libc::ELOOP))
            );
            assert_eq!(attempts, 1);
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), 3);
        }
    }

    #[test]
    fn base_state_snapshot_permission_errors_do_not_retry() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("db");
        drop(StateDb::open(&db).unwrap());
        let mut attempts = 0;
        let result = open_in(&db, root.path(), |_, _| {
            attempts += 1;
            Err(io::ErrorKind::PermissionDenied.into())
        });
        assert!(
            matches!(result, Err(SnapshotError::Io(e)) if e.kind() == io::ErrorKind::PermissionDenied)
        );
        assert_eq!(attempts, 1);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }
}
