//! Storage-only memory diagnostics. No prompt, repo, bank, or receipt data is stored here.
//!
//! Shared integration contracts:
//! - `stages::recall::build_scoped_recall_queries(&ReviewInput, impl IntoIterator<Item = &str>,
//!   Option<&RiskReport>) -> Vec<String>` consumes the selected input and risk scoped to it.
//! - `cli::pr::run_admitted_pr(options, stream, intent, guards, admitted_repo)` is the service
//!   entry point; pass the independently admitted repository, not a value derived from origin.
//! - `memory::retention::drain_pr_retention(&Config, &mut StateDb, &Gh, &PrRef, head: &str,
//!   run_id: &str, &FixCheckResult, CommandGuards<'_>, &CancellationToken)` is async and returns
//!   `RetentionCounts`. Only the delivery writer qualifies receipts, checks the live pin,
//!   establishes deduplication, and decides which observed outcomes to count.
//! - Inspect projects `StateDb::memory_diagnostics(run_id)` under schema 1. Reserved
//!   `memory-diagnostics:*` stage rows are not ordinary pipeline lifecycle events.

use std::time::Duration;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;

use super::{StateDb, db::events::EventStorageError};
use crate::{
    memory::RecallSource,
    output::protocol::{OutputEvent, valid_run_id},
};

// All cumulative counts saturate rather than overflowing or leaking arbitrary metadata.
const MAX_COUNT: u32 = 1_000_000;
const MAX_CHECKPOINT_BYTES: usize = 2_048;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u32", into = "u32")]
pub struct Count(u32);

impl Count {
    pub fn add(&mut self, n: usize) {
        self.0 = self
            .0
            .saturating_add(u32::try_from(n).unwrap_or(u32::MAX))
            .min(MAX_COUNT);
    }
}

impl TryFrom<u32> for Count {
    type Error = &'static str;

    fn try_from(n: u32) -> Result<Self, Self::Error> {
        (n <= MAX_COUNT)
            .then_some(Self(n))
            .ok_or("memory count exceeds bound")
    }
}

impl From<Count> for u32 {
    fn from(count: Count) -> Self {
        count.0
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceCounts {
    pub review: Count,
    pub developer: Count,
}

impl SourceCounts {
    pub(crate) fn add(&mut self, source: &RecallSource, n: usize) {
        match source {
            RecallSource::Review => self.review.add(n),
            RecallSource::Dev => self.developer.add(n),
        }
    }

    pub(crate) fn merge(&mut self, other: Self) {
        self.review.add(other.review.0 as usize);
        self.developer.add(other.developer.0 as usize);
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecallSourceCounts {
    pub attempted_requests: Count,
    /// Raw rows in recognizable successful envelopes, before parsing and ranking.
    pub returned_hits: Option<Count>,
    /// Hits surviving transport and current-TUI filtering, before prompt rendering.
    pub usable_hits: Option<Count>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecallCounts {
    pub selected_queries: Count,
    pub review: Option<RecallSourceCounts>,
    pub developer: Option<RecallSourceCounts>,
}

impl RecallCounts {
    pub(crate) fn source_mut(&mut self, source: &RecallSource) -> &mut Option<RecallSourceCounts> {
        match source {
            RecallSource::Review => &mut self.review,
            RecallSource::Dev => &mut self.developer,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewerMemoryCounts {
    pub fresh_submissions: Count,
    /// Initial attempts whose result did not establish whether dispatch occurred.
    pub uncertain_submissions: Count,
    pub rendered_hits: SourceCounts,
}

/// Outcome-delivery interface shared by the late PR drain and standalone feedback.
/// All counts are per invocation. The feedback command reports its own counts;
/// it must not add them to the parent PR review checkpoint.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RetentionCounts {
    pub attempted: Count,
    pub retained: Count,
    pub failed: Count,
    pub uncertain: Count,
    pub skipped: Count,
}

/// `None` is unknown or not observed; an observed empty stage contains zero counts.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct MemoryDiagnostics {
    pub recall: Option<RecallCounts>,
    pub reviewer: Option<ReviewerMemoryCounts>,
    pub retention: Option<RetentionCounts>,
}

pub(crate) enum MemoryCheckpoint {
    Recall(RecallCounts),
    Reviewer(ReviewerMemoryCounts),
    Retention(RetentionCounts),
}

const RECALL: &str = "memory-diagnostics:recall";
const REVIEWER: &str = "memory-diagnostics:reviewer";
const RETENTION: &str = "memory-diagnostics:retention";

impl StateDb {
    /// A closed payload stored as an existing event kind, never passed to a live
    /// event sink. Call before the run's terminal event and at most once per stage.
    pub(crate) fn checkpoint_memory(
        &self,
        id: &str,
        checkpoint: MemoryCheckpoint,
    ) -> Result<(), EventStorageError> {
        let (stage, counts) = match checkpoint {
            MemoryCheckpoint::Recall(counts) => (RECALL, json!(counts)),
            MemoryCheckpoint::Reviewer(counts) => (REVIEWER, json!(counts)),
            MemoryCheckpoint::Retention(counts) => (RETENTION, json!(counts)),
        };
        let event = OutputEvent::new(
            &chrono::Utc::now().to_rfc3339(),
            id,
            &json!({"type":"stage.completed", "stage":stage, "counts":counts}),
        )?;
        if !valid_run_id(id) {
            return Err(EventStorageError::RunId);
        }
        let payload = event.validated_json()?;
        let conn = self.connection();
        let insert = || {
            // Start private rows at zero so replay ignores them and the first
            // public event still receives sequence one, even if stored later.
            conn.execute(
                "INSERT INTO run_events(run_id, sequence, event_json)
                 VALUES (?1, COALESCE((SELECT MIN(sequence) - 1 FROM run_events
                                      WHERE run_id=?1 AND sequence<=0), 0), ?2)",
                (id, &payload),
            )
        };
        if stage == RETENTION {
            // The optional checkpoint must not extend the retention drain's deadline.
            let previous: u64 = conn.query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
            conn.busy_timeout(Duration::ZERO)?;
            let result = insert();
            let restored = conn.busy_timeout(Duration::from_millis(previous));
            result?;
            restored?;
        } else {
            insert()?;
        }
        Ok(())
    }

    /// Schema-1 inspect projection seam. Malformed, oversized, duplicated or
    /// absent checkpoints are unknown; other axes remain independently readable.
    pub fn memory_diagnostics(&self, id: &str) -> MemoryDiagnostics {
        MemoryDiagnostics {
            recall: self.read_memory_checkpoint(id, RECALL),
            reviewer: self.read_memory_checkpoint(id, REVIEWER),
            retention: self.read_memory_checkpoint(id, RETENTION),
        }
    }

    fn read_memory_checkpoint<T: DeserializeOwned>(&self, id: &str, stage: &str) -> Option<T> {
        let mut query = self
            .connection()
            .prepare(
                "SELECT event_json FROM run_events WHERE run_id=?1 AND
             CASE WHEN length(CAST(event_json AS BLOB)) <= ?3 AND json_valid(event_json)
                  THEN json_extract(event_json,'$.stage')=?2 END LIMIT 2",
            )
            .ok()?;
        let mut rows = query.query((id, stage, MAX_CHECKPOINT_BYTES)).ok()?;
        let payload: String = rows.next().ok()??.get(0).ok()?;
        if rows.next().ok()?.is_some() {
            return None;
        }
        let event = OutputEvent::from_json(&payload).ok()?;
        if event.run_id() != id
            || event.kind() != crate::output::protocol::EventKind::StageCompleted
        {
            return None;
        }
        let mut value: serde_json::Value = serde_json::from_str(&payload).ok()?;
        serde_json::from_value(value.get_mut("counts")?.take()).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{output::protocol::JsonEventSink, state::db::transactions::StartRun};

    #[test]
    fn private_checkpoints_preserve_ndjson_replay_and_sequence() {
        let db = StateDb::open(":memory:").unwrap();
        let id = "private-checkpoints";
        let mut sink = JsonEventSink::new(
            id,
            || "2025-02-03T04:05:06.789Z".into(),
            Vec::new(),
            |message: &str| panic!("{message}"),
        );
        sink.attach_state(&db);
        db.checkpoint_memory(id, MemoryCheckpoint::Recall(RecallCounts::default()))
            .unwrap();
        assert!(
            db.list_output_events(id, Default::default())
                .unwrap()
                .is_empty()
        );
        sink.emit(&json!({"type":"run.started","mode":"changes","repo":"o/r",
            "profile":"standard","reason":"fixture",
            "plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}}))
            .unwrap();
        db.checkpoint_memory(
            id,
            MemoryCheckpoint::Reviewer(ReviewerMemoryCounts::default()),
        )
        .unwrap();
        db.checkpoint_memory(id, MemoryCheckpoint::Retention(RetentionCounts::default()))
            .unwrap();
        sink.emit(&json!({"type":"run.completed","exit_code":0,"stats":{"findings_n":0}}))
            .unwrap();
        let live = String::from_utf8(sink.into_writer()).unwrap();
        let replay = db.list_output_events(id, Default::default()).unwrap();
        assert_eq!(
            replay.iter().map(|row| row.sequence).collect::<Vec<_>>(),
            [1, 2]
        );
        assert_eq!(
            replay
                .iter()
                .map(|row| row.event.to_json())
                .collect::<Vec<_>>(),
            live.lines().collect::<Vec<_>>()
        );
        assert_eq!(
            db.memory_diagnostics(id),
            MemoryDiagnostics {
                recall: Some(RecallCounts::default()),
                reviewer: Some(ReviewerMemoryCounts::default()),
                retention: Some(RetentionCounts::default()),
            }
        );
    }

    #[test]
    fn retention_checkpoint_fails_fast_on_contention_and_restores_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let db = StateDb::open(&path).unwrap();
        let writer = StateDb::open(&path).unwrap();
        let timeout = Duration::from_secs(5);
        db.connection().busy_timeout(timeout).unwrap();
        let busy_timeout = || {
            db.connection()
                .query_row("PRAGMA busy_timeout", [], |row| row.get::<_, u64>(0))
                .unwrap()
        };
        let checkpoint = || {
            db.checkpoint_memory(
                "contended",
                MemoryCheckpoint::Retention(RetentionCounts::default()),
            )
        };
        writer
            .connection()
            .execute_batch("BEGIN IMMEDIATE")
            .unwrap();
        let start = std::time::Instant::now();
        assert!(matches!(checkpoint(), Err(EventStorageError::Sqlite(error))
            if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)));
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_eq!(busy_timeout(), 5_000);
        assert_eq!(db.memory_diagnostics("contended").retention, None);
        writer.connection().execute_batch("ROLLBACK").unwrap();
        checkpoint().unwrap();
        assert_eq!(busy_timeout(), 5_000);
        assert_eq!(
            db.memory_diagnostics("contended").retention,
            Some(RetentionCounts::default())
        );
    }

    #[test]
    fn memory_diagnostics_are_bounded_and_run_local() {
        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path().join("state.db")).unwrap();
        for id in ["first", "second"] {
            db.start_run(StartRun {
                id,
                repo: "org/repo",
                pr: None,
                mode: "changes",
                started_at: None,
                pid: None,
                metrics: Default::default(),
            })
            .unwrap();
        }
        assert_eq!(db.memory_diagnostics("first"), MemoryDiagnostics::default());
        let mut count = Count::default();
        count.add(usize::MAX);
        let recall = RecallCounts {
            selected_queries: Count(1),
            review: Some(RecallSourceCounts {
                attempted_requests: Count(1),
                returned_hits: Some(count),
                usable_hits: Some(Count(0)),
            }),
            developer: None,
        };
        db.checkpoint_memory("first", MemoryCheckpoint::Recall(recall))
            .unwrap();
        db.checkpoint_memory(
            "first",
            MemoryCheckpoint::Reviewer(ReviewerMemoryCounts::default()),
        )
        .unwrap();
        assert_eq!(db.memory_diagnostics("first").recall, Some(recall));
        assert_eq!(
            serde_json::to_value(db.memory_diagnostics("first")).unwrap(),
            json!({
                "recall": {"selected_queries":1,"review":{"attempted_requests":1,"returned_hits":MAX_COUNT,"usable_hits":0},"developer":null},
                "reviewer": {"fresh_submissions":0,"uncertain_submissions":0,"rendered_hits":{"review":0,"developer":0}},
                "retention": null
            })
        );
        assert_eq!(
            db.memory_diagnostics("second"),
            MemoryDiagnostics::default()
        );
        db.connection().execute("UPDATE run_events SET event_json=replace(event_json,'1000000','1000001') WHERE run_id='first'", []).unwrap();
        let corrupted = db.memory_diagnostics("first");
        assert_eq!(corrupted.recall, None);
        assert_eq!(corrupted.reviewer, Some(ReviewerMemoryCounts::default()));
    }
}
