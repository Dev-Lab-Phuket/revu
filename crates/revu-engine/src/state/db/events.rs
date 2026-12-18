//! Ordered event replay on the shared SQLite schema.

use rusqlite::params;
use thiserror::Error;

use super::StateDb;
use crate::output::{
    protocol::{MAX_OUTPUT_EVENT_BYTES, OutputEvent, ProtocolError, valid_run_id},
    stored_event::StoredOutputEvent,
};

#[derive(Debug, Error)]
pub enum EventStorageError {
    #[error("invalid run id")]
    RunId,
    #[error("invalid event sequence")]
    Sequence,
    #[error("invalid event limit")]
    Limit,
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

/// Use the reference's numeric input domain, rejecting fractional values before SQL.
#[derive(Clone, Copy, Debug, Default)]
pub struct OutputEventPage {
    pub after: Option<f64>,
    pub limit: Option<f64>,
}

impl StateDb {
    pub fn append_output_event(&self, event: &OutputEvent) -> Result<u64, EventStorageError> {
        let run_id = event.run_id();
        if !valid_run_id(run_id) {
            return Err(EventStorageError::RunId);
        }
        let payload = event.validated_json()?;
        if payload.len() > MAX_OUTPUT_EVENT_BYTES {
            return Err(ProtocolError::Oversized.into());
        }
        // Allocation and insertion are one atomic statement, also across connections.
        Ok(self.conn.query_row(
            "INSERT INTO run_events(run_id, sequence, event_json) \
             VALUES (?1, COALESCE((SELECT MAX(sequence) + 1 FROM run_events WHERE run_id = ?1), 1), ?2) \
             RETURNING sequence",
            params![run_id, payload],
            |row| row.get(0),
        )?)
    }

    pub fn list_output_events(
        &self,
        run_id: &str,
        page: OutputEventPage,
    ) -> Result<Vec<StoredOutputEvent>, EventStorageError> {
        let after = page.after.unwrap_or(0.0);
        let limit = page.limit.unwrap_or(100.0);
        if after < 0.0 || after.fract() != 0.0 {
            return Err(EventStorageError::Sequence);
        }
        if !(1.0..=1000.0).contains(&limit) || limit.fract() != 0.0 {
            return Err(EventStorageError::Limit);
        }
        if !valid_run_id(run_id) {
            return Err(EventStorageError::RunId);
        }
        // Clamp a valid cursor beyond SQLite's integer domain to the largest sequence.
        let mut query = self.conn.prepare(
            "SELECT sequence, CASE WHEN length(CAST(event_json AS BLOB)) <= ?4 THEN event_json END \
             FROM run_events WHERE run_id = ?1 AND sequence > ?2 ORDER BY sequence LIMIT ?3",
        )?;
        let rows = query.query_map(
            params![run_id, after as i64, limit as u32, MAX_OUTPUT_EVENT_BYTES],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, Option<String>>(1)?)),
        )?;
        rows.map(|row| {
            let (sequence, json) = row?;
            let json = json.ok_or(ProtocolError::Oversized)?;
            Ok(StoredOutputEvent {
                sequence,
                event: OutputEvent::decode_json(&json)?,
            })
        })
        .collect()
    }
}
