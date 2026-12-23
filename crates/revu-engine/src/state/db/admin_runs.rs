//! Stored run queries and chunk-result administration; no live planner is involved.

#[cfg(test)]
mod stalled_tests;

use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use revu_core::{
    cost::{CostValidationError, validate_cost_components, validate_stage_costs},
    state::{IdentityError, normalize_repo},
    types::{CacheSummary, ReviewerInstanceStats},
};
use rusqlite::Row;
use serde_json::{Map, Value, json};

use super::StateDb;

const SUMMARY_FIELDS: &str = "id, started_at, repo, pr, mode, profile, planned, completed, \
    successful, failed, chunks_reused, tasks_reused, tasks_total, findings_n, tokens_input, \
    tokens_cache_read, tokens_output, cost_usd, cost_complete, prefix_cache_hits, \
    prefix_cache_measured, bench_recall, bench_precision, bench_coverage, bench_status, status";
const DETAIL_FIELDS: &str = "finished_at, cache_status, cost_components_json, stage_attempts_json, instance_stats_json, skipped_json";

#[derive(Debug, thiserror::Error)]
pub enum AdminRunError {
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Repo(#[from] IdentityError),
    #[error(transparent)]
    Cost(#[from] CostValidationError),
    #[error("invalid run id")]
    RunId,
}

pub struct StoredAdminRun {
    pub summary: Value,
    pub finished_at: Value,
    pub instances: Vec<ReviewerInstanceStats>,
    pub skipped: Value,
    pub stages: Vec<Value>,
}

impl StateDb {
    pub fn admin_runs(
        &self,
        since: &str,
        repo: Option<&str>,
    ) -> Result<Vec<StoredAdminRun>, AdminRunError> {
        let repo = repo
            .filter(|repo| !repo.is_empty())
            .map(normalize_repo)
            .transpose()?;
        let (filter, args) = match &repo {
            Some(repo) => ("AND repo = ?2", vec![since, repo.as_str()]),
            None => ("", vec![since]),
        };
        let mut stmt = self.connection().prepare(&format!(
            "SELECT {SUMMARY_FIELDS}, {DETAIL_FIELDS} FROM runs WHERE started_at >= ?1 {filter} ORDER BY started_at DESC"
        ))?;
        let mut rows = stmt.query(rusqlite::params_from_iter(args))?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            result.push(read_run(row)?);
        }
        Ok(result)
    }

    pub fn admin_run(&self, id: &str) -> Result<Option<StoredAdminRun>, AdminRunError> {
        if !crate::output::protocol::valid_run_id(id) {
            return Err(AdminRunError::RunId);
        }
        let mut stmt = self.connection().prepare(&format!(
            "SELECT {SUMMARY_FIELDS}, {DETAIL_FIELDS} FROM runs WHERE id = ?"
        ))?;
        let mut rows = stmt.query([id])?;
        rows.next()?.map(read_run).transpose()
    }

    pub fn clear_chunk_results(&self, repo: Option<&str>) -> Result<usize, AdminRunError> {
        Ok(match repo {
            Some(repo) => self.connection().execute(
                "DELETE FROM chunk_results WHERE repo = ?",
                [normalize_repo(repo)?],
            )?,
            None => self.connection().execute("DELETE FROM chunk_results", [])?,
        })
    }

    pub fn prune_chunk_results_before(&self, cutoff: &str) -> rusqlite::Result<usize> {
        self.connection()
            .execute("DELETE FROM chunk_results WHERE created_at < ?", [cutoff])
    }

    pub fn admin_accounting(&self, since: &str) -> rusqlite::Result<AdminAccounting> {
        self.connection().query_row(
            "SELECT count(*), count(NULLIF(finished_at, '')), coalesce(sum(findings_n), 0), \
             coalesce(sum(max(verifier_reused, 0)), 0), coalesce(sum(cost_usd), 0.0), \
             count(CASE WHEN cost_complete = 0 THEN 1 END) = 0 FROM runs WHERE started_at >= ?",
            [since],
            |row| {
                Ok(AdminAccounting {
                    count: row.get(0)?,
                    completed: row.get(1)?,
                    findings: row.get(2)?,
                    verifier_reused: row.get(3)?,
                    cost: row.get(4)?,
                    cost_complete: row.get(5)?,
                })
            },
        )
    }

    pub fn admin_in_flight(&self, now: DateTime<Utc>) -> rusqlite::Result<Vec<AdminInFlight>> {
        let db = self.connection();
        let age = |text: String| stamp_ms(&text).map(|ms| (now.timestamp_millis() - ms).max(0));
        let mut stmt = db.prepare("SELECT id, repo, mode, planned, completed, started_at, updated_at, pid FROM runs WHERE status = 'running' ORDER BY started_at, id")?;
        const FLOOR_MS: i64 = 15 * 60 * 1000;
        let mut runs = stmt
            .query_map([], |row| {
                let started = row.get(5).ok().and_then(age);
                let updated = row.get(6).ok().and_then(age);
                let pid = row
                    .get::<_, i64>(7)
                    .ok()
                    .and_then(|pid| i32::try_from(pid).ok());
                let stalled = started.is_some()
                    && updated.is_some_and(|ms| ms >= FLOOR_MS)
                    && pid
                        .filter(|&pid| pid > 0)
                        .and_then(rustix::process::Pid::from_raw)
                        .is_some_and(|pid| {
                            rustix::process::test_kill_process(pid) == Err(rustix::io::Errno::SRCH)
                        });
                Ok(AdminInFlight {
                    id: row.get(0)?,
                    repo: row.get(1)?,
                    mode: row.get(2)?,
                    planned: row.get(3)?,
                    completed: row.get(4)?,
                    age: started,
                    updated,
                    stalled,
                    pid,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if !runs.iter().any(|run| run.stalled) {
            return Ok(runs);
        }
        let mut history = db.prepare("SELECT started_at, finished_at, planned FROM runs WHERE finished_at IS NOT NULL AND planned > 0 AND status IS NOT 'aborted'")?;
        let mut durations = history.query([])?;
        let (mut sum, mut count) = (0.0, 0);
        while let Some(row) = durations.next()? {
            let start: String = row.get(0)?;
            let end: String = row.get(1)?;
            let planned: f64 = row.get(2)?;
            if let Some(ms) = stamp_ms(&start)
                .zip(stamp_ms(&end))
                .map(|(a, b)| (b - a) as f64 / planned)
                && ms > 0.0
            {
                sum += ms;
                count += 1;
            }
        }
        if count > 0 {
            let threshold = 3.0 * sum / f64::from(count);
            for run in &mut runs {
                run.stalled &= run.updated.is_some_and(|ms| ms as f64 >= threshold);
            }
        }
        Ok(runs)
    }

    /// Abort only the stalled rows whose identity still matches the observed process.
    pub fn recover_stalled_runs(
        &mut self,
        now: DateTime<Utc>,
        minimum_inactivity: Duration,
    ) -> rusqlite::Result<Vec<AdminInFlight>> {
        // Review startup must not wait for a lock on behalf of optional upkeep.
        let previous = self
            .conn
            .pragma_query_value(None, "busy_timeout", |row| row.get(0))?;
        self.conn.busy_timeout(Duration::ZERO)?;
        let result = self.admin_in_flight(now).and_then(|mut runs| {
            runs.retain(|run| {
                run.stalled
                    && run
                        .updated
                        .is_some_and(|ms| ms as u128 >= minimum_inactivity.as_millis())
            });
            self.abort_stalled_candidates(now, runs)
        });
        let restored = self.conn.busy_timeout(Duration::from_millis(previous));
        result.and_then(|runs| restored.map(|()| runs))
    }

    fn abort_stalled_candidates(
        &mut self,
        now: DateTime<Utc>,
        runs: Vec<AdminInFlight>,
    ) -> rusqlite::Result<Vec<AdminInFlight>> {
        if runs.is_empty() {
            return Ok(runs);
        }
        let now = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut recovered = Vec::new();
        {
            let mut update = tx.prepare("UPDATE runs SET status = 'aborted', finished_at = ?1, updated_at = ?1, pid = NULL, cost_complete = 0 WHERE id = ?2 AND status = 'running' AND pid = ?3")?;
            for run in runs {
                if update.execute(rusqlite::params![now, run.id, run.pid])? == 1 {
                    recovered.push(run);
                }
            }
        }
        tx.commit()?;
        Ok(recovered)
    }
}

pub struct AdminAccounting {
    pub count: u64,
    pub completed: u64,
    pub findings: i64,
    pub verifier_reused: i64,
    pub cost: f64,
    pub cost_complete: bool,
}

pub struct AdminInFlight {
    pub id: String,
    pub repo: String,
    pub mode: String,
    pub planned: i64,
    pub completed: i64,
    pub age: Option<i64>,
    pub updated: Option<i64>,
    pub stalled: bool,
    pid: Option<i32>,
}

fn stamp_ms(text: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.timestamp_millis())
}

fn read_run(row: &Row<'_>) -> Result<StoredAdminRun, AdminRunError> {
    let mut summary = Map::new();
    for (index, field) in SUMMARY_FIELDS.split(',').map(str::trim).enumerate() {
        use rusqlite::types::ValueRef;
        let value = match row.get_ref(index)? {
            ValueRef::Null if field == "status" => json!("completed"),
            ValueRef::Null => Value::Null,
            ValueRef::Integer(value) if field == "cost_complete" => json!(value != 0),
            ValueRef::Integer(value) => json!(value),
            ValueRef::Real(value) => json!(value),
            ValueRef::Text(_) => json!(row.get::<_, String>(index)?),
            ValueRef::Blob(_) => {
                return Err(rusqlite::Error::InvalidColumnType(
                    index,
                    field.into(),
                    rusqlite::types::Type::Blob,
                )
                .into());
            }
        };
        summary.insert(field.into(), value);
    }
    let cache = row
        .get::<_, Option<String>>("cache_status")?
        .as_deref()
        .and_then(read_cache);
    summary.insert("cache".into(), json!(cache));
    if let Some(cost) = row.get::<_, Option<String>>("cost_components_json")? {
        let cost = serde_json::from_str(&cost).map_err(|_| CostValidationError::Components)?;
        validate_cost_components(Some(&cost))?;
        summary.insert("cost_components".into(), cost);
    }
    let stages = if let Some(stages) = row.get::<_, Option<String>>("stage_attempts_json")? {
        let stages = serde_json::from_str(&stages).map_err(|_| CostValidationError::Stages)?;
        validate_stage_costs(Some(&stages))?;
        if let Value::Array(stages) = stages {
            stages
        } else {
            unreachable!("validated array")
        }
    } else {
        Vec::new()
    };
    let instances: String = row.get("instance_stats_json")?;
    let skipped: String = row.get("skipped_json")?;
    Ok(StoredAdminRun {
        summary: Value::Object(summary),
        finished_at: json!(row.get::<_, Option<String>>("finished_at")?),
        instances: read_instances(&instances),
        stages,
        skipped: read_skipped(&skipped),
    })
}

fn read_instances(text: &str) -> Vec<ReviewerInstanceStats> {
    if text.encode_utf16().count() > 128 * 1024 {
        return Vec::new();
    }
    serde_json::from_str::<Vec<Value>>(text)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|value| serde_json::from_value(value).ok())
        .collect()
}

fn read_skipped(text: &str) -> Value {
    let mut output = Map::new();
    if text.encode_utf16().count() <= 200
        && let Ok(value) = serde_json::from_str::<Value>(text)
    {
        for key in ["correctness", "guidelines", "security", "maintainability"] {
            if value[key].as_u64().is_some_and(|count| count > 0) {
                output.insert(key.into(), value[key].clone());
            }
        }
        if let Some(reason) = value["refusal"]["reason"].as_str() {
            output.insert("refusal".into(), json!({"reason": reason}));
        }
    }
    Value::Object(output)
}

fn read_cache(text: &str) -> Option<CacheSummary> {
    if text.len() > 32 * 1024 {
        return None;
    }
    let value: Value = serde_json::from_str(text).ok()?;
    let count = |value: &Value| value.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991);
    if value.get("reason").is_none() || ["reused", "total"].iter().any(|key| !count(&value[key])) {
        return None;
    }
    for key in ["written", "rejected"] {
        if value.get(key).is_some_and(|v| !count(v)) {
            return None;
        }
    }
    for key in ["miss_components", "rejections"] {
        if value.get(key).is_some_and(|v| {
            !v.as_object().is_some_and(|entries| {
                entries.len() <= 64
                    && entries
                        .iter()
                        .all(|(k, v)| !k.is_empty() && k.encode_utf16().count() <= 200 && count(v))
            })
        }) {
            return None;
        }
    }
    let cache: CacheSummary = serde_json::from_value(value).ok()?;
    (cache.reused <= cache.total).then_some(cache)
}
