//! Bounded artifact retention and operator-confirmed database compaction.

use std::collections::BTreeSet;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::StateDb;

const DAY: f64 = 86_400_000.0;
const ROW_BUDGET: i64 = 100;
const BYTE_BUDGET: i64 = 16 * 1024 * 1024;
const SCAN_BUDGET: i64 = 200;
const CACHE_SCAN_BUDGET: i64 = 100;
const OLD: &str = "r.status = 'completed' AND r.finished_at IS NOT NULL AND julianday(r.finished_at) < julianday(?1) AND julianday(r.updated_at) < julianday(?1)";
const PROTECTED: &str = "EXISTS (SELECT 1 FROM pr_commands c WHERE c.run_id = r.id AND c.repo = r.repo AND c.pr = COALESCE(r.pr,0) AND (c.status IN ('pending','claimed') OR (c.retirement_reason IS NULL AND c.acked_at IS NULL))) OR EXISTS (SELECT 1 FROM pr_commands c WHERE c.repo = r.repo AND c.pr = COALESCE(r.pr,0) AND c.run_id IS NULL AND c.status IN ('pending','claimed')) OR EXISTS (SELECT 1 FROM tui_actions a WHERE a.run_id = r.id AND (a.phase IN ('prepared','undoing') OR a.cleanup_pending = 1 OR a.cleanup_conflict = 1 OR (a.phase = 'committed' AND a.apply_synced = 0) OR (a.phase = 'undone' AND a.undo_synced = 0))) OR EXISTS (SELECT 1 FROM feedback_claims f WHERE f.repo = r.repo AND f.pr = COALESCE(r.pr,0)) OR EXISTS (SELECT 1 FROM pr_review_leases l WHERE l.repo = r.repo AND l.pr = COALESCE(r.pr,0))";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Artifact {
    RunInputs,
    ReviewerOutputs,
}

impl Artifact {
    const ALL: [Self; 2] = [Self::RunInputs, Self::ReviewerOutputs];
    fn table(self) -> &'static str {
        match self {
            Self::RunInputs => "run_inputs",
            Self::ReviewerOutputs => "reviewer_outputs",
        }
    }
    fn bytes(self) -> &'static str {
        match self {
            Self::RunInputs => "length(CAST(a.payload_json AS BLOB))",
            Self::ReviewerOutputs => "length(CAST(a.text AS BLOB))",
        }
    }
}

#[derive(Debug, Error)]
pub enum RetentionError {
    #[error("invalid database retention policy")]
    InvalidPolicy,
    #[error("invalid retention clock")]
    InvalidClock,
    #[error("Saved {} expired under database retention; run summaries and findings remain available", .0.table())]
    Expired(Artifact),
    #[error("database compaction requires --confirm; stop all Revu processes first")]
    ConfirmationRequired,
    #[error("database compaction requires an idle connection")]
    TransactionActive,
    #[error(
        "database compaction refused: active runs, workflows or leases; stop Revu and settle work first"
    )]
    WorkActive,
    #[error("database compaction refused: database is busy")]
    Busy,
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Debug, Deserialize)]
pub struct RetentionPolicy {
    pub days: u32,
    pub enabled: bool,
}

impl Default for RetentionPolicy {
    fn default() -> Self {
        Self {
            days: 30,
            enabled: true,
        }
    }
}

#[derive(Default)]
pub struct PruneOptions {
    pub policy: RetentionPolicy,
    pub now_ms: Option<f64>,
    pub dry_run: bool,
    pub automatic: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RetentionStatus {
    Pruned,
    DryRun,
    NotDue,
    Disabled,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportScope {
    Complete,
    Sampled,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct PayloadCount {
    pub rows: i64,
    pub payload_bytes: i64,
}

impl PayloadCount {
    fn add(&mut self, other: Self) {
        self.rows += other.rows;
        self.payload_bytes += other.payload_bytes;
    }
    fn row(&mut self, bytes: i64) {
        self.add(Self {
            rows: 1,
            payload_bytes: bytes,
        });
    }
    fn read(r: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            rows: r.get(0)?,
            payload_bytes: r.get(1)?,
        })
    }
}

#[derive(Debug, Serialize)]
pub struct RetentionReport {
    pub status: RetentionStatus,
    pub cutoff: String,
    pub report_scope: ReportScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scanned_rows: Option<usize>,
    pub eligible: PayloadCount,
    pub protected_runs: usize,
    pub deleted: PayloadCount,
    pub remaining: i64,
    pub oversized: PayloadCount,
    pub deferred_rows: i64,
    pub tombstoned_remaining: PayloadCount,
}

impl StateDb {
    pub fn prune_artifacts(
        &mut self,
        options: PruneOptions,
    ) -> Result<RetentionReport, RetentionError> {
        prune_artifacts(self.connection_mut(), options)
    }
    pub fn compact_database(&self, confirmed: bool) -> Result<(), RetentionError> {
        compact_database(self.connection(), confirmed)
    }

    /// Returns the bounded stored reviewer output only if the *whole* artifact is available.
    pub fn list_reviewer_outputs(
        &self,
        run_id: &str,
    ) -> Result<Vec<ReviewerOutput>, RetentionError> {
        let c = self.connection();
        // Keep the tombstone lookup and payload read on the same SQLite snapshot.
        let tx = c.unchecked_transaction()?;
        assert_artifact_available(&tx, run_id, Artifact::ReviewerOutputs)?;
        let rows = {
            let mut stmt = tx.prepare("SELECT task_id, substr(text,1,16384), candidate_count, CASE WHEN length(CAST(text AS BLOB)) > 16384 THEN 1 ELSE truncated END FROM reviewer_outputs WHERE run_id = ? ORDER BY task_id LIMIT 1001")?;
            stmt.query_map([run_id], |r| {
                let stored: String = r.get(1)?;
                let mut text = redact_reviewer_output(&stored);
                let truncated = r.get::<_, bool>(3)? || text.len() > 16384;
                if text.len() > 16384 {
                    let mut end = 16384;
                    while !text.is_char_boundary(end) {
                        end -= 1;
                    }
                    text.truncate(end);
                }
                Ok(ReviewerOutput {
                    task_id: r.get(0)?,
                    text,
                    candidate_count: r.get(2)?,
                    truncated,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?
        };
        tx.commit()?;
        Ok(rows)
    }

    pub fn get_run_input_payload(
        &self,
        run_id: &str,
        repo: &str,
        digest: &str,
    ) -> Result<Option<String>, RetentionError> {
        let tx = self.connection().unchecked_transaction()?;
        assert_artifact_available(&tx, run_id, Artifact::RunInputs)?;
        let row = tx
            .query_row(
                "SELECT payload_json FROM run_inputs WHERE run_id = ? AND repo = ? AND digest = ?",
                params![run_id, repo.to_lowercase(), digest],
                |r| r.get(0),
            )
            .optional()?;
        tx.commit()?;
        Ok(row)
    }
}

// Match the TypeScript transport redactor without a configured key. Mask before
// applying the byte cap so even a credential that straddles it is not exposed.
fn redact_reviewer_output(text: &str) -> String {
    const MASK: &str = "[REDACTED]";
    // JavaScript's \s includes BOM but not NEXT LINE.
    let whitespace = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    let mut bearer = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest
        .as_bytes()
        .windows(6)
        .position(|w| w.eq_ignore_ascii_case(b"Bearer"))
    {
        let after = &rest[at + 6..];
        let token = after.trim_start_matches(whitespace);
        if token.len() < after.len() && !token.is_empty() {
            let end = token.find(whitespace).unwrap_or(token.len());
            bearer.push_str(&rest[..at]);
            bearer.push_str("Bearer ");
            bearer.push_str(MASK);
            rest = &token[end..];
        } else {
            bearer.push_str(&rest[..at + 6]);
            rest = after;
        }
    }
    bearer.push_str(rest);

    let mut result = String::with_capacity(bearer.len());
    let mut rest = bearer.as_str();
    let mut previous_word = false;
    while let Some(c) = rest.chars().next() {
        let word = c.is_ascii_alphanumeric() || c == '_';
        if word
            && !previous_word
            && let Some(end) = credential_end(rest.as_bytes())
        {
            result.push_str(MASK);
            rest = &rest[end..];
            previous_word = true;
        } else {
            result.push(c);
            rest = &rest[c.len_utf8()..];
            previous_word = word;
        }
    }
    result
}

fn credential_end(bytes: &[u8]) -> Option<usize> {
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let alnum = |b: &u8| b.is_ascii_alphanumeric();
    let url_len = |part: &[u8]| part.iter().take_while(|&&b| word(b) || b == b'-').count();
    let (start, min, mut end) = if matches!(
        bytes.get(..4)?,
        b"ghp_" | b"gho_" | b"ghu_" | b"ghs_" | b"ghr_"
    ) {
        if !bytes.get(4..40)?.iter().all(alnum) {
            return None;
        }
        (4, 36, 40)
    } else if let Some(rest) = bytes.strip_prefix(b"github_pat_") {
        if !rest.get(..22)?.iter().all(alnum)
            || rest.get(22) != Some(&b'_')
            || !rest.get(23..82)?.iter().all(alnum)
        {
            return None;
        }
        (11, 82, 93)
    } else if let Some(rest) = bytes
        .strip_prefix(b"sk_live_")
        .or_else(|| bytes.strip_prefix(b"rk_live_"))
    {
        let len = rest.iter().take(256).take_while(|b| alnum(b)).count();
        (8, 24, 8 + len)
    } else if let Some(rest) = bytes.strip_prefix(b"sk-") {
        (3, 16, 3 + url_len(rest))
    } else if let Some(rest) = bytes.strip_prefix(b"eyJ") {
        let first = url_len(rest);
        let second = rest.get(first..)?.strip_prefix(b".")?;
        let second_len = url_len(second);
        let third = second.get(second_len..)?.strip_prefix(b".")?;
        if first == 0 || second_len == 0 {
            return None;
        }
        let start = 3 + first + 1 + second_len + 1;
        (start, 1, start + url_len(third))
    } else {
        return None;
    };
    // JavaScript's ASCII word boundary may backtrack over trailing hyphens.
    while end >= start + min {
        if word(bytes[end - 1]) != bytes.get(end).copied().is_some_and(word) {
            return Some(end);
        }
        end -= 1;
    }
    None
}

#[derive(Debug, PartialEq, Eq)]
pub struct ReviewerOutput {
    pub task_id: String,
    pub text: String,
    pub candidate_count: Option<i64>,
    pub truncated: bool,
}

pub fn assert_artifact_available(
    c: &Connection,
    run_id: &str,
    artifact: Artifact,
) -> Result<(), RetentionError> {
    if expiry_table_exists(c)?
        && c.query_row(
            "SELECT 1 FROM artifact_expiry WHERE run_id = ? AND artifact = ?",
            params![run_id, artifact.table()],
            |_| Ok(()),
        )
        .optional()?
        .is_some()
    {
        return Err(RetentionError::Expired(artifact));
    }
    Ok(())
}

fn expiry_table_exists(c: &Connection) -> rusqlite::Result<bool> {
    Ok(c.query_row(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_expiry'",
        [],
        |_| Ok(()),
    )
    .optional()?
    .is_some())
}

fn date(ms: f64) -> Result<String, RetentionError> {
    if !ms.is_finite() || ms.abs() > 8_640_000_000_000_000.0 {
        return Err(RetentionError::InvalidClock);
    }
    let dt =
        DateTime::<Utc>::from_timestamp_millis(ms as i64).ok_or(RetentionError::InvalidClock)?;
    Ok(dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub fn prune_artifacts(
    c: &mut Connection,
    options: PruneOptions,
) -> Result<RetentionReport, RetentionError> {
    if !(1..=3650).contains(&options.policy.days) {
        return Err(RetentionError::InvalidPolicy);
    }
    let now = options.now_ms.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(f64::NAN, |d| d.as_millis() as f64)
    });
    let at = date(now)?;
    let mut report = RetentionReport {
        status: if options.dry_run {
            RetentionStatus::DryRun
        } else {
            RetentionStatus::Pruned
        },
        cutoff: date(now - f64::from(options.policy.days) * DAY)?,
        report_scope: if options.automatic && !options.dry_run {
            ReportScope::Sampled
        } else {
            ReportScope::Complete
        },
        scanned_rows: None,
        eligible: PayloadCount::default(),
        protected_runs: 0,
        deleted: PayloadCount::default(),
        remaining: 0,
        oversized: PayloadCount::default(),
        deferred_rows: 0,
        tombstoned_remaining: PayloadCount::default(),
    };
    let tx = c.transaction_with_behavior(if options.dry_run {
        TransactionBehavior::Deferred
    } else {
        TransactionBehavior::Immediate
    })?;
    if options.automatic && !options.policy.enabled {
        report.status = RetentionStatus::Disabled;
    } else if options.automatic && not_due(&tx, now)? {
        report.status = RetentionStatus::NotDue;
    } else if options.automatic && !options.dry_run {
        prune_automatic(&tx, &mut report, &at, &date(now - 7.0 * DAY)?)?;
        tx.execute("INSERT INTO artifact_maintenance(name,last_at) VALUES ('daily',?) ON CONFLICT(name) DO UPDATE SET last_at = excluded.last_at", [&at])?;
    } else {
        prune_manual(&tx, &mut report, &at, options.dry_run)?;
    }
    report.remaining = report.eligible.rows - report.deleted.rows;
    report.deferred_rows = report.remaining - report.oversized.rows;
    tx.commit()?;
    Ok(report)
}

fn not_due(c: &Connection, now: f64) -> rusqlite::Result<bool> {
    let previous = c
        .query_row(
            "SELECT last_at FROM artifact_maintenance WHERE name = 'daily'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    Ok(previous
        .and_then(|s| DateTime::parse_from_rfc3339(&s).ok())
        .is_some_and(|t| now - (t.timestamp_millis() as f64) < DAY))
}

fn remove(c: &Connection, a: Artifact, run: &str, rowid: i64, at: &str) -> rusqlite::Result<()> {
    c.execute("INSERT INTO artifact_expiry(run_id, artifact, expired_at) VALUES (?,?,?) ON CONFLICT DO NOTHING", params![run, a.table(), at])?;
    c.execute(
        &format!("DELETE FROM {} WHERE rowid = ?", a.table()),
        [rowid],
    )?;
    Ok(())
}

fn prune_manual(
    c: &Connection,
    report: &mut RetentionReport,
    at: &str,
    dry_run: bool,
) -> rusqlite::Result<()> {
    let cutoff = &report.cutoff;
    report.protected_runs = c.query_row(
        &format!("SELECT count(*) FROM runs r WHERE {OLD} AND ({PROTECTED})"),
        [cutoff],
        |r| r.get(0),
    )?;
    for a in Artifact::ALL {
        let (table, bytes) = (a.table(), a.bytes());
        let from = format!(
            "FROM {table} a JOIN runs r ON r.id = a.run_id WHERE {OLD} AND NOT ({PROTECTED})"
        );
        let count = format!("SELECT count(*), COALESCE(sum({bytes}),0) {from}");
        report
            .eligible
            .add(c.query_row(&count, [cutoff], PayloadCount::read)?);
        report.oversized.add(c.query_row(
            &format!("{count} AND {bytes} > ?2"),
            params![cutoff, BYTE_BUDGET],
            PayloadCount::read,
        )?);
        if dry_run || report.deleted.rows >= ROW_BUDGET {
            continue;
        }
        let mut next = c.prepare(&format!("SELECT a.rowid, a.run_id, {bytes} {from} AND {bytes} <= ?2 ORDER BY r.finished_at, r.id, a.rowid LIMIT 1"))?;
        while report.deleted.rows < ROW_BUDGET {
            let row = next
                .query_row(
                    params![cutoff, BYTE_BUDGET - report.deleted.payload_bytes],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    },
                )
                .optional()?;
            let Some((rowid, run, bytes)) = row else {
                break;
            };
            remove(c, a, &run, rowid, at)?;
            report.deleted.row(bytes);
        }
    }
    if expiry_table_exists(c)? {
        for a in Artifact::ALL {
            let (table, bytes) = (a.table(), a.bytes());
            report.tombstoned_remaining.add(c.query_row(&format!("SELECT count(*), COALESCE(sum({bytes}),0) FROM {table} a JOIN artifact_expiry e ON e.run_id = a.run_id AND e.artifact = ?"), [table], PayloadCount::read)?);
        }
    }
    Ok(())
}

fn candidate_window(c: &Connection, table: &str, limit: i64) -> rusqlite::Result<Vec<i64>> {
    let cursor = c
        .query_row(
            "SELECT last_rowid FROM artifact_scan_cursors WHERE name = ?",
            [table],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .unwrap_or_default();
    let mut stmt = c.prepare(&format!(
        "SELECT rowid FROM {table} WHERE rowid > ? ORDER BY rowid LIMIT ?"
    ))?;
    let rows: Vec<i64> = stmt
        .query_map(params![cursor, limit], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let next = if rows.len() as i64 == limit {
        rows.last().copied().unwrap_or_default()
    } else {
        0
    };
    c.execute("INSERT INTO artifact_scan_cursors(name,last_rowid) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET last_rowid = excluded.last_rowid", params![table, next])?;
    Ok(rows)
}

fn prune_automatic(
    c: &Connection,
    report: &mut RetentionReport,
    at: &str,
    cache_cutoff: &str,
) -> rusqlite::Result<()> {
    let mut protected_runs = BTreeSet::new();
    let mut scanned_rows = 0;
    for a in Artifact::ALL {
        let (table, bytes) = (a.table(), a.bytes());
        let candidates = candidate_window(c, table, SCAN_BUDGET)?;
        scanned_rows += candidates.len();
        let mut eligible = c.prepare(&format!("SELECT a.run_id, {bytes}, ({PROTECTED}) FROM {table} a JOIN runs r ON r.id = a.run_id WHERE a.rowid = ?2 AND {OLD}"))?;
        for id in &candidates {
            let row = eligible
                .query_row(params![report.cutoff, id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                })
                .optional()?;
            if let Some((run, bytes, protected)) = row {
                if protected {
                    protected_runs.insert(run);
                    continue;
                }
                report.eligible.row(bytes);
                if bytes > BYTE_BUDGET {
                    report.oversized.row(bytes);
                } else if report.deleted.rows < ROW_BUDGET
                    && bytes <= BYTE_BUDGET - report.deleted.payload_bytes
                {
                    remove(c, a, &run, *id, at)?;
                    report.deleted.row(bytes);
                }
            }
        }
        let mut remnant = c.prepare(&format!("SELECT {bytes} FROM {table} a JOIN artifact_expiry e ON e.run_id = a.run_id AND e.artifact = ? WHERE a.rowid = ?"))?;
        for id in candidates {
            if let Some(bytes) = remnant
                .query_row(params![table, id], |r| r.get(0))
                .optional()?
            {
                report.tombstoned_remaining.row(bytes);
            }
        }
    }
    report.protected_runs = protected_runs.len();
    report.scanned_rows = Some(scanned_rows);
    let mut delete = c.prepare("DELETE FROM chunk_results WHERE rowid = ? AND created_at < ?")?;
    for id in candidate_window(c, "chunk_results", CACHE_SCAN_BUDGET)? {
        delete.execute(params![id, cache_cutoff])?;
    }
    Ok(())
}

pub fn compact_database(c: &Connection, confirmed: bool) -> Result<(), RetentionError> {
    if !confirmed {
        return Err(RetentionError::ConfirmationRequired);
    }
    if !c.is_autocommit() {
        return Err(RetentionError::TransactionActive);
    }
    let active = c.query_row("SELECT 1 FROM runs WHERE status = 'running' UNION ALL SELECT 1 FROM service_leases UNION ALL SELECT 1 FROM pr_review_leases UNION ALL SELECT 1 FROM scan_leases UNION ALL SELECT 1 FROM feedback_claims UNION ALL SELECT 1 FROM command_effect_leases UNION ALL SELECT 1 FROM pr_commands WHERE status IN ('pending','claimed') OR delivery_owner IS NOT NULL UNION ALL SELECT 1 FROM webhook_deliveries WHERE status IN ('pending_ack','queued','running','deferred') UNION ALL SELECT 1 FROM tui_actions WHERE phase IN ('prepared','undoing') OR cleanup_pending = 1 OR cleanup_conflict = 1 OR (phase = 'committed' AND apply_synced = 0) OR (phase = 'undone' AND undo_synced = 0) LIMIT 1", [], |_| Ok(())).optional()?.is_some();
    if active {
        return Err(RetentionError::WorkActive);
    }
    let busy: i64 = c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
    if busy != 0 {
        return Err(RetentionError::Busy);
    }
    c.execute_batch("VACUUM")?;
    Ok(())
}
