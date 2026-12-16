//! Read and write the existing v32 `chunk_results` table.

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use revu_core::{runner::RunUsage, types::CacheFailureCause};
use rusqlite::{ErrorCode, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::{StateDb, valid_provider_id};
use crate::input::chunk_cache::{CachedGroup, ChunkCacheKeyComponents, valid_digest};

pub const CACHE_TTL: Duration = Duration::days(7);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ChunkResult {
    pub chunk_key: String,
    pub repo: String,
    pub run_id: String,
    pub created_at: String,
    pub group: CachedGroup,
    pub usage: RunUsage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_components: Option<ChunkCacheKeyComponents>,
}

#[derive(Debug, thiserror::Error)]
pub enum ChunkCacheError {
    #[error("invalid chunk cache {0}")]
    Invalid(&'static str),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

impl ChunkCacheError {
    pub fn cause(&self) -> CacheFailureCause {
        use CacheFailureCause as Cause;
        match self {
            Self::Sqlite(error) => match error.sqlite_error_code() {
                Some(ErrorCode::DatabaseBusy) => Cause::Busy,
                Some(ErrorCode::DatabaseLocked) => Cause::Locked,
                Some(ErrorCode::ConstraintViolation) => Cause::Constraint,
                Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => Cause::Corrupt,
                Some(ErrorCode::ReadOnly) => Cause::Readonly,
                Some(ErrorCode::SystemIoFailure) => Cause::Io,
                Some(ErrorCode::PermissionDenied) => Cause::Permission,
                Some(ErrorCode::CannotOpen) => Cause::Unavailable,
                _ => Cause::Unknown,
            },
            Self::Io(error) => match error.kind() {
                std::io::ErrorKind::PermissionDenied => Cause::Permission,
                std::io::ErrorKind::NotFound => Cause::Unavailable,
                _ if error.raw_os_error() == Some(libc::EIO) => Cause::Io,
                _ => Cause::Unknown,
            },
            Self::Invalid(_) => Cause::Unknown,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct UsageEnvelope {
    version: u32,
    usage: StoredUsage,
}

// The persisted v1 envelope never includes Direct's first-turn telemetry.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredUsage {
    input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    reasoning: u64,
    turns: u64,
}

impl StoredUsage {
    fn from_usage(usage: &RunUsage) -> Self {
        Self {
            input: usage.input,
            cache_read: usage.cache_read,
            cache_write: usage.cache_write,
            output: usage.output,
            reasoning: usage.reasoning,
            turns: usage.turns,
        }
    }

    fn into_usage(self) -> RunUsage {
        RunUsage {
            input: self.input,
            cache_read: self.cache_read,
            cache_write: self.cache_write,
            output: self.output,
            reasoning: self.reasoning,
            turns: self.turns,
            first_turn_cache_read: None,
        }
    }
}

pub trait CacheState {
    fn get_chunk_result(
        &self,
        repo: &str,
        key: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<ChunkResult>, ChunkCacheError>;
    fn latest_key_components_by_bucket(
        &self,
        repo: &str,
        now: DateTime<Utc>,
    ) -> Result<BTreeMap<String, ChunkCacheKeyComponents>, ChunkCacheError>;
    fn put_verified_chunk_result(&self, input: &ChunkResult) -> Result<(), ChunkCacheError>;
}

impl CacheState for StateDb {
    fn get_chunk_result(
        &self,
        repo: &str,
        key: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<ChunkResult>, ChunkCacheError> {
        self.get_chunk_result(repo, key, now)
    }

    fn latest_key_components_by_bucket(
        &self,
        repo: &str,
        now: DateTime<Utc>,
    ) -> Result<BTreeMap<String, ChunkCacheKeyComponents>, ChunkCacheError> {
        self.latest_key_components_by_bucket(repo, now)
    }

    fn put_verified_chunk_result(&self, input: &ChunkResult) -> Result<(), ChunkCacheError> {
        self.put_verified_chunk_result(input)
    }
}

impl StateDb {
    pub fn get_chunk_result(
        &self,
        repo: &str,
        key: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<ChunkResult>, ChunkCacheError> {
        if !valid_digest(key) {
            return Ok(None);
        }
        let repo = normalize_repo(repo)?;
        let (lower, upper) = bounds(now)?;
        let row = self.connection().query_row(
            "SELECT run_id, created_at, findings_json, usage_json, key_components_json FROM chunk_results
             WHERE repo = ? AND chunk_key = ? AND verified = 1 AND created_at BETWEEN ? AND ?",
            params![repo, key, lower, upper], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, Option<String>>(4).ok().flatten()))
            }).optional();
        let row = match row {
            // A malformed cell is a bad row, not a failed lookup.
            Err(
                rusqlite::Error::InvalidColumnType(..)
                | rusqlite::Error::FromSqlConversionFailure(..),
            ) => return Ok(None),
            other => other?,
        };
        Ok(row.and_then(
            |(run_id, created_at, findings_json, usage_json, components)| {
                valid_timestamp(&created_at).then_some(())?;
                let group = CachedGroup::parse(&findings_json)?;
                let usage: UsageEnvelope = serde_json::from_str(&usage_json).ok()?;
                if usage.version != 1 {
                    return None;
                }
                Some(ChunkResult {
                    chunk_key: key.to_owned(),
                    repo,
                    run_id,
                    created_at,
                    group,
                    usage: usage.usage.into_usage(),
                    key_components: components.as_deref().and_then(parse_components),
                })
            },
        ))
    }

    pub fn latest_key_components_by_bucket(
        &self,
        repo: &str,
        now: DateTime<Utc>,
    ) -> Result<BTreeMap<String, ChunkCacheKeyComponents>, ChunkCacheError> {
        let (lower, upper) = bounds(now)?;
        let mut query = self.connection().prepare(
            "SELECT key_components_json FROM chunk_results WHERE repo = ? AND verified = 1
             AND key_components_json IS NOT NULL AND created_at BETWEEN ? AND ? ORDER BY created_at DESC")?;
        let mut rows = query.query(params![normalize_repo(repo)?, lower, upper])?;
        let mut baselines = BTreeMap::new();
        while let Some(row) = rows.next()? {
            if let Ok(json) = row.get::<_, String>(0)
                && let Some(components) = parse_components(&json)
            {
                baselines.entry(components.bucket()).or_insert(components);
            }
        }
        Ok(baselines)
    }

    pub fn put_verified_chunk_result(&self, input: &ChunkResult) -> Result<(), ChunkCacheError> {
        if !valid_digest(&input.chunk_key) {
            return Err(ChunkCacheError::Invalid("key"));
        }
        let repo = normalize_repo(&input.repo)?;
        if !valid_provider_id(&input.run_id) {
            return Err(ChunkCacheError::Invalid("run id"));
        }
        if !valid_timestamp(&input.created_at) {
            return Err(ChunkCacheError::Invalid("timestamp"));
        }
        let group = serde_json::to_string(&input.group)
            .ok()
            .and_then(|json| CachedGroup::parse(&json))
            .ok_or(ChunkCacheError::Invalid("group"))?;
        let usage = UsageEnvelope {
            version: 1,
            usage: StoredUsage::from_usage(&input.usage),
        };
        let encode = |error: serde_json::Error| {
            let _ = error;
            ChunkCacheError::Invalid("payload")
        };
        self.connection().execute(
            "INSERT INTO chunk_results(chunk_key, repo, run_id, created_at, findings_json, usage_json, verified, key_components_json)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT(chunk_key) DO UPDATE SET repo = excluded.repo, run_id = excluded.run_id,
             created_at = excluded.created_at, findings_json = excluded.findings_json, usage_json = excluded.usage_json,
             verified = 1, key_components_json = excluded.key_components_json",
            params![input.chunk_key, repo, input.run_id, input.created_at,
                serde_json::to_string(&group).map_err(encode)?, serde_json::to_string(&usage).map_err(encode)?,
                input.key_components.as_ref().map(serde_json::to_string).transpose().map_err(encode)?],
        )?;
        Ok(())
    }
}

fn parse_components(json: &str) -> Option<ChunkCacheKeyComponents> {
    if json.len() > 64 * 1024 {
        return None;
    }
    serde_json::from_str(json).ok()
}

fn normalize_repo(repo: &str) -> Result<String, ChunkCacheError> {
    repo.split_once('/')
        .filter(|(a, b)| !a.is_empty() && !b.is_empty() && !b.contains('/'))
        .map(|_| repo.to_lowercase())
        .ok_or(ChunkCacheError::Invalid("repository"))
}

pub(crate) fn valid_timestamp(timestamp: &str) -> bool {
    DateTime::parse_from_rfc3339(timestamp).is_ok_and(|date| {
        date.with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
            == timestamp
    })
}

fn bounds(now: DateTime<Utc>) -> Result<(String, String), ChunkCacheError> {
    let lower = now
        .checked_sub_signed(CACHE_TTL)
        .ok_or(ChunkCacheError::Invalid("clock"))?;
    Ok((
        lower.to_rfc3339_opts(SecondsFormat::Millis, true),
        now.to_rfc3339_opts(SecondsFormat::Millis, true),
    ))
}
