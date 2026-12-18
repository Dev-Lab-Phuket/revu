//! Immutable benchmark evidence and metrics in the existing state schema.

use rusqlite::{OptionalExtension, TransactionBehavior, params};

use super::StateDb;
use crate::{
    bench::{
        MAX_SNAPSHOT_BYTES, canonical, digest,
        golden::Golden,
        snapshot::{PredictionSnapshot, Scope, SnapshotMode, normalize_snapshot, snapshot_fits},
    },
    input::chunk_cache::valid_digest,
};

#[derive(Debug, thiserror::Error)]
pub enum BenchmarkError {
    #[error("corrupt benchmark snapshot")]
    Corrupt,
    #[error("invalid run id")]
    InvalidRunId,
    #[error("invalid benchmark snapshot")]
    InvalidSnapshot,
    #[error("benchmark snapshot conflict")]
    Conflict,
    #[error("run not found: {0}")]
    RunNotFound(String),
    #[error("benchmark snapshot repository mismatch")]
    RepositoryMismatch,
    #[error("invalid {0}")]
    InvalidMetric(&'static str),
    #[error(transparent)]
    Run(#[from] super::transactions::TransactionError),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct BenchmarkMetrics {
    pub bench_recall: Option<f64>,
    pub bench_precision: Option<f64>,
    pub bench_coverage: Option<f64>,
    pub bench_golden_digest: Option<String>,
    pub bench_status: Option<String>,
}

impl BenchmarkMetrics {
    fn validate(&self) -> Result<(), BenchmarkError> {
        for (name, value) in [
            ("bench_recall", self.bench_recall),
            ("bench_precision", self.bench_precision),
            ("bench_coverage", self.bench_coverage),
        ] {
            if value.is_some_and(|v| !(0.0..=1.0).contains(&v)) {
                return Err(BenchmarkError::InvalidMetric(name));
            }
        }
        if self
            .bench_golden_digest
            .as_deref()
            .is_some_and(|s| !valid_digest(s))
        {
            return Err(BenchmarkError::InvalidMetric("bench_golden_digest"));
        }
        if self
            .bench_status
            .as_deref()
            .is_some_and(|s| !matches!(s, "ok" | "unscorable"))
        {
            return Err(BenchmarkError::InvalidMetric("bench_status"));
        }
        Ok(())
    }
}

#[derive(Debug)]
pub struct StoredSnapshot {
    pub snapshot: PredictionSnapshot,
    pub digest: String,
}

fn encode(snapshot: &PredictionSnapshot) -> Result<String, BenchmarkError> {
    if !super::valid_provider_id(&snapshot.run_id) {
        return Err(BenchmarkError::InvalidRunId);
    }
    if !snapshot.validated() || !snapshot_fits(snapshot) {
        return Err(BenchmarkError::InvalidSnapshot);
    }
    let normalized = normalize_snapshot(snapshot.clone());
    if normalized.predictions != snapshot.predictions || !snapshot_fits(&normalized) {
        return Err(BenchmarkError::InvalidSnapshot);
    }
    Ok(canonical(&normalized))
}

impl StoredSnapshot {
    fn parse((bytes, hash): (String, String)) -> Result<Self, BenchmarkError> {
        if bytes.len() > MAX_SNAPSHOT_BYTES || hash != digest(&bytes) {
            return Err(BenchmarkError::Corrupt);
        }
        let snapshot: PredictionSnapshot =
            serde_json::from_str(&bytes).map_err(|_| BenchmarkError::Corrupt)?;
        if encode(&snapshot).ok().as_deref() != Some(&bytes) {
            return Err(BenchmarkError::Corrupt);
        }
        Ok(Self {
            snapshot,
            digest: hash,
        })
    }
}

fn payload(row: &rusqlite::Row<'_>) -> rusqlite::Result<(String, String)> {
    Ok((row.get(0)?, row.get(1)?))
}

impl StateDb {
    pub fn record_benchmark_snapshot(
        &mut self,
        snapshot: &PredictionSnapshot,
        metrics: Option<&BenchmarkMetrics>,
    ) -> Result<String, BenchmarkError> {
        let bytes = encode(snapshot)?;
        let digest = digest(&bytes);
        if let Some(metrics) = metrics {
            metrics.validate()?;
        }
        let tx = self
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let prior = tx
            .query_row(
                "SELECT payload_json, digest FROM benchmark_snapshots WHERE run_id = ?",
                [&snapshot.run_id],
                payload,
            )
            .optional()?;
        if let Some((prior_bytes, prior_digest)) = prior {
            if prior_bytes != bytes || prior_digest != digest {
                return Err(BenchmarkError::Conflict);
            }
        } else {
            let repo: Option<String> = tx
                .query_row(
                    "SELECT repo FROM runs WHERE id = ?",
                    [&snapshot.run_id],
                    |r| r.get(0),
                )
                .optional()?;
            let repo = repo.ok_or_else(|| BenchmarkError::RunNotFound(snapshot.run_id.clone()))?;
            if repo != snapshot.repo {
                return Err(BenchmarkError::RepositoryMismatch);
            }
            tx.execute("INSERT INTO benchmark_snapshots (run_id, repo, pr, head_sha, base_sha, target_base_sha, scope, captured_at, complete, payload_json, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![snapshot.run_id, snapshot.repo, snapshot.pr, snapshot.head_sha, snapshot.base_sha, snapshot.target_base_sha, snapshot.scope.as_str(), snapshot.captured_at, snapshot.complete, bytes, digest])?;
        }
        if let Some(m) = metrics {
            let changed = tx.execute("UPDATE runs SET bench_recall = ?, bench_precision = ?, bench_coverage = ?, bench_golden_digest = ?, bench_status = ? WHERE id = ?", params![m.bench_recall, m.bench_precision, m.bench_coverage, m.bench_golden_digest, m.bench_status, snapshot.run_id])?;
            if changed != 1 {
                return Err(BenchmarkError::RunNotFound(snapshot.run_id.clone()));
            }
        }
        tx.commit()?;
        Ok(digest)
    }

    pub fn get_benchmark_snapshot(
        &self,
        run_id: &str,
    ) -> Result<Option<StoredSnapshot>, BenchmarkError> {
        if !super::valid_provider_id(run_id) {
            return Err(BenchmarkError::InvalidRunId);
        }
        self.connection()
            .query_row(
                "SELECT payload_json, digest FROM benchmark_snapshots WHERE run_id = ?",
                [run_id],
                payload,
            )
            .optional()
            .map_err(read_error)?
            .map(StoredSnapshot::parse)
            .transpose()
    }

    pub fn find_benchmark_snapshot(
        &self,
        golden: &Golden,
    ) -> Result<Option<StoredSnapshot>, BenchmarkError> {
        self.connection().query_row("SELECT snapshots.payload_json, snapshots.digest FROM benchmark_snapshots AS snapshots JOIN runs ON runs.id = snapshots.run_id WHERE snapshots.repo = ? AND snapshots.pr = ? AND snapshots.head_sha = ? AND snapshots.target_base_sha = ? AND snapshots.scope = 'full' AND snapshots.complete = 1 AND runs.status = 'completed' AND runs.mode = 'pr' ORDER BY snapshots.captured_at DESC, snapshots.run_id DESC LIMIT 1",
            params![golden.repo, golden.pr, golden.head_sha, golden.base_sha], payload)
            .optional()
            .map_err(read_error)?
            .map(StoredSnapshot::parse)
            .transpose()
    }
}

fn read_error(error: rusqlite::Error) -> BenchmarkError {
    if matches!(
        error,
        rusqlite::Error::FromSqlConversionFailure(..)
            | rusqlite::Error::Utf8Error(..)
            | rusqlite::Error::InvalidColumnType(..)
    ) {
        BenchmarkError::Corrupt
    } else {
        BenchmarkError::Sqlite(error)
    }
}

pub fn select_snapshot(
    state: &StateDb,
    golden: &Golden,
    exact: Option<&str>,
) -> Result<Result<StoredSnapshot, &'static str>, BenchmarkError> {
    let (completed, selected) = if let Some(id) = exact.filter(|id| !id.is_empty()) {
        if !super::valid_provider_id(id) {
            return Err(BenchmarkError::InvalidRunId);
        }
        match state.get_run(id)?.map(|run| run.status) {
            None => return Ok(Err("run snapshot not found")),
            Some(status) if status == "partial" => return Ok(Err("partial run")),
            Some(status) => (status == "completed", state.get_benchmark_snapshot(id)?),
        }
    } else {
        let Some(selected) = state.find_benchmark_snapshot(golden)? else {
            return Ok(Err("no compatible complete full PR snapshot"));
        };
        let completed = state
            .get_run(&selected.snapshot.run_id)?
            .is_some_and(|run| run.status == "completed");
        (completed, Some(selected))
    };
    if let Some(selected) = selected {
        let snapshot = &selected.snapshot;
        if completed
            && snapshot.complete
            && snapshot.mode == SnapshotMode::Pr
            && snapshot.scope == Scope::Full
            && snapshot.repo == golden.repo
            && snapshot.pr == Some(golden.pr)
            && snapshot.head_sha.as_deref() == Some(&golden.head_sha)
            && snapshot.target_base_sha.as_deref() == Some(&golden.base_sha)
        {
            return Ok(Ok(selected));
        }
    }
    Ok(Err("run snapshot is incompatible"))
}
