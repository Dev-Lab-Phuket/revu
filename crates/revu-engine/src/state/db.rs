//! Connection ownership and SQLite open policy.

pub mod admin_runs;
pub mod ask;
pub mod benchmark;
pub mod chunk_cache;
pub mod decisions;
pub mod events;
pub mod fixcheck;
mod migrations;
pub mod providers;
pub mod run_results;
pub mod scan;
mod schema;
pub mod service;
pub mod snapshot;
pub mod stages;
pub mod transactions;
pub mod triage;

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::Connection;
use thiserror::Error;

pub(crate) fn valid_provider_id(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= 255
        && !revu_core::control::has_ascii_control(value)
}

pub const SCHEMA_VERSION: i64 = 32;
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Error)]
pub enum StateError {
    #[error("REVU_STATE_PATH must be an absolute file path")]
    InvalidOverride,
    #[error("could not open state database {path}: {source}")]
    Open {
        path: PathBuf,
        #[source]
        source: Box<dyn std::error::Error + Send + Sync>,
    },
    #[error("unsupported state db version: {0}")]
    UnsupportedVersion(i64),
    #[error("invalid state database schema: {0}")]
    Schema(String),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

pub fn state_path(home: &Path, override_path: Option<&OsStr>) -> Result<PathBuf, StateError> {
    match override_path.map(Path::new) {
        Some(path) if path.is_absolute() => Ok(path.to_owned()),
        Some(_) => Err(StateError::InvalidOverride),
        None => Ok(home.join(".local/state/revu/state.db")),
    }
}

pub struct StateDb {
    conn: Connection,
}

impl StateDb {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, StateError> {
        let path = path.as_ref();
        let fail = |source| StateError::Open {
            path: path.into(),
            source,
        };
        if path != Path::new(":memory:")
            && let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty())
        {
            fs::create_dir_all(parent).map_err(|e| fail(Box::new(e)))?;
        }
        let mut conn = Connection::open(path).map_err(|e| fail(Box::new(e)))?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        conn.pragma_update(None, "foreign_keys", true)?;
        match check_version(&conn) {
            Err(StateError::Sqlite(error)) => return Err(fail(Box::new(error))),
            other => {
                other?;
            }
        }
        if let Err(error) = conn.pragma_update(None, "journal_mode", "WAL")
            && !matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            )
        {
            return Err(fail(Box::new(error)));
        }
        migrations::migrate(&mut conn)?;
        Ok(Self { conn })
    }

    pub fn connection(&self) -> &Connection {
        &self.conn
    }
    pub fn connection_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }
}

fn check_version(conn: &Connection) -> Result<i64, StateError> {
    let version = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version > SCHEMA_VERSION {
        Err(StateError::UnsupportedVersion(version))
    } else {
        Ok(version)
    }
}
