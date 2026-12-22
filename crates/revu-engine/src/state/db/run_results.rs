//! Narrow read-only access to persisted local review results and legacy identities.

use std::{fs, io, path::Path};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;

use super::{BUSY_TIMEOUT, StateError, check_version};
use crate::output::protocol::{MAX_OUTPUT_EVENT_BYTES, valid_run_id};

#[derive(Serialize)]
pub struct FoundRun<'a> {
    id: String,
    repo: &'a str,
    mode: &'a str,
    base_sha: &'a str,
    head_sha: &'a str,
    status: &'static str,
    finished_at: String,
    result_available: bool,
}

pub fn find<'a>(
    path: &Path,
    repo: &'a str,
    mode: &'a str,
    base_sha: &'a str,
    head_sha: &'a str,
) -> Result<Option<FoundRun<'a>>, StateError> {
    let Some(mut db) = open(path)? else {
        return Ok(None);
    };
    // Keep the saved-result lookup and legacy fallback on one read snapshot.
    let tx = db.transaction()?;
    let saved = has_results(&tx)?;
    let found = if saved {
        tx.query_row(
            "SELECT r.id, r.finished_at FROM run_results AS result JOIN runs AS r ON r.id = result.run_id
             WHERE result.repo = ?1 AND result.mode = ?2 AND result.base_sha = ?3 AND result.head_sha = ?4
             AND r.status = 'completed' AND r.finished_at <> ''
             ORDER BY r.finished_at DESC, r.id DESC LIMIT 1",
            params![repo, mode, base_sha, head_sha],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
    } else {
        None
    };
    let (found, result_available) = if found.is_some() {
        (found, true)
    } else {
        (
            find_legacy(&tx, saved, repo, mode, base_sha, head_sha)?,
            false,
        )
    };
    Ok(found.map(|(id, finished_at)| FoundRun {
        id,
        repo,
        mode,
        base_sha,
        head_sha,
        status: "completed",
        finished_at,
        result_available,
    }))
}

fn find_legacy(
    db: &Connection,
    has_results: bool,
    repo: &str,
    mode: &str,
    base_sha: &str,
    head_sha: &str,
) -> rusqlite::Result<Option<(String, String)>> {
    let unsaved = if has_results {
        "AND NOT EXISTS (SELECT 1 FROM run_results WHERE run_id = runs.id)"
    } else {
        ""
    };
    let mut runs = db.prepare(&format!(
        "SELECT id, finished_at FROM runs WHERE repo = ?1 AND mode = ?2
         AND status = 'completed' AND finished_at <> '' {unsaved}
         ORDER BY finished_at DESC, id DESC"
    ))?;
    let mut first_event = db.prepare(
        "SELECT CASE WHEN length(CAST(event_json AS BLOB)) <= ?2 THEN event_json END
         FROM run_events WHERE run_id = ?1 ORDER BY sequence LIMIT 1",
    )?;
    let mut rows = runs.query([repo, mode])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let event = first_event
            .query_row(params![id, MAX_OUTPUT_EVENT_BYTES], |row| {
                row.get::<_, Option<String>>(0)
            })
            .optional()?
            .flatten();
        // Changes reviews also use a branch row, but not a branch event.
        if let Some(event) = event
            && let Ok(event) = serde_json::from_str::<Value>(&event)
            && event["type"] == "run.started"
            && event["mode"] == mode
            && event["repo"] == repo
            && event["base_sha"] == base_sha
            && event["head_sha"] == head_sha
        {
            return Ok(Some((id, row.get(1)?)));
        }
    }
    Ok(None)
}

#[derive(Debug, thiserror::Error)]
pub enum ReadResultError {
    #[error("invalid run id")]
    RunId,
    #[error(transparent)]
    State(#[from] StateError),
}

pub fn result(path: &Path, id: &str) -> Result<Option<String>, ReadResultError> {
    if !valid_run_id(id) {
        return Err(ReadResultError::RunId);
    }
    Ok(read_result(path, id)?)
}

fn read_result(path: &Path, id: &str) -> Result<Option<String>, StateError> {
    let Some(db) = open(path)? else {
        return Ok(None);
    };
    if !has_results(&db)? {
        return Ok(None);
    }
    Ok(db
        .query_row(
            "SELECT stdout_json FROM run_results WHERE run_id = ?",
            [id],
            |row| row.get(0),
        )
        .optional()?)
}

fn has_results(db: &Connection) -> rusqlite::Result<bool> {
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'run_results'")?
        .exists([])
}

fn open(path: &Path) -> Result<Option<Connection>, StateError> {
    let fail = |source| StateError::Open {
        path: path.into(),
        source,
    };
    match fs::symlink_metadata(path) {
        // No review has created state yet. Do not create it on lookup.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(fail(Box::new(error))),
        Ok(_) => (),
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| fail(Box::new(error)))?;
    db.busy_timeout(BUSY_TIMEOUT)?;
    db.execute_batch("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON")?;
    check_version(&db)?;
    Ok(Some(db))
}
