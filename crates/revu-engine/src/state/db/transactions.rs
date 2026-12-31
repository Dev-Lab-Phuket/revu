//! Core run lifecycle and PR review persistence.

use std::collections::{BTreeMap, BTreeSet};
use std::time::SystemTime;

use chrono::{DateTime, SecondsFormat, Utc};
use revu_core::{
    control::has_ascii_control,
    state::{normalize_identity_path, normalize_repo},
    types::CacheAccounting,
};
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params, params_from_iter};
use serde::{Deserialize, Serialize};

use super::{
    StateDb,
    fixcheck::{LeaseKind, PullLease},
};
use crate::input::git::is_git_object_id;

#[derive(Debug, thiserror::Error)]
pub enum TransactionError {
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RunStatus {
    Running,
    #[default]
    Completed,
    Failed,
    Partial,
    Aborted,
    Refused,
}

impl RunStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Partial => "partial",
            Self::Aborted => "aborted",
            Self::Refused => "refused",
        }
    }
}

// The same set of columns drives start, readback and finish. Missing fields keep
// SQLite defaults on insert and leave existing values alone on update.
macro_rules! run_metrics {
    (counts {$($count:ident),+}, fields {$($field:ident: $kind:ty),+}) => {
        #[derive(Clone, Debug, Default, PartialEq, Serialize)]
        pub struct RunMetrics {
            $(pub $count: Option<i64>,)+
            $(pub $field: Option<$kind>,)+
        }
        impl RunMetrics {
            fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
                Ok(Self { $($count: row.get(stringify!($count))?,)+ $($field: row.get(stringify!($field))?,)+ })
            }
            fn columns(&self) -> Vec<(&'static str, Value)> {
                let mut result = Vec::new();
                $(if let Some(value) = self.$count { result.push((stringify!($count), value.into())); })+
                $(if let Some(value) = &self.$field { result.push((stringify!($field), value.clone().into())); })+
                result
            }
            fn validate(&self, old: &Self) -> Result<(), TransactionError> {
                $(if let Some(n) = self.$count { natural(n)?; })+
                let planned = self.planned.or(old.planned).unwrap_or(0);
                let completed = self.completed.or(old.completed).unwrap_or(0);
                let successful = self.successful.or(old.successful).unwrap_or(0);
                let failed = self.failed.or(old.failed).unwrap_or(0);
                if completed > planned || successful > completed.saturating_sub(failed) {
                    return Err(invalid("invalid task counts"));
                }
                if self.tasks_reused.or(old.tasks_reused).unwrap_or(0) > self.tasks_total.or(old.tasks_total).unwrap_or(0) {
                    return Err(invalid("invalid task cache counts"));
                }
                match (self.prefix_cache_hits.or(old.prefix_cache_hits), self.prefix_cache_measured.or(old.prefix_cache_measured)) {
                    (None, None) => (),
                    (Some(hits), Some(measured)) if hits <= measured => (),
                    _ => return Err(invalid("invalid prefix cache counts")),
                }
                if let Some(value) = &self.profile {
                    if value.is_empty() || value.len() > 80 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)) {
                        return Err(invalid(format!("invalid profile: {value}")));
                    }
                }
                Ok(())
            }
        }
    };
}

run_metrics! {
    counts { tokens_est, cached_input_tokens, tokens_input, tokens_cache_read, tokens_cache_write,
        tokens_output, tokens_reasoning, findings_n, chunks, chunks_reused, tasks_reused,
        tasks_total, samples, planned, completed, successful, failed, timed_out, finalized_after_cap,
        verifier_reused, fix_checks, dropped_low, inline_overflow, prefix_cache_hits, prefix_cache_measured },
    fields { profile: String, cost_usd: f64, cost_complete: bool, cache_status: String,
        stage_attempts_json: String, cost_components_json: String, instance_stats_json: String,
        skipped_json: String, model_stats_json: String }
}

impl RunMetrics {
    /// Use the reference JSON in the legacy-named cache_status column.
    pub fn set_cache_accounting(
        &mut self,
        accounting: &CacheAccounting,
    ) -> Result<(), TransactionError> {
        let cache = &accounting.cache;
        let invalid = || self::invalid("invalid cache summary");
        if cache.reused > cache.total
            || [cache.miss_components.as_ref(), cache.rejections.as_ref()]
                .into_iter()
                .flatten()
                .any(|parts| {
                    parts.len() > 64
                        || parts
                            .keys()
                            .any(|key| key.is_empty() || key.encode_utf16().count() > 200)
                })
        {
            return Err(invalid());
        }
        let json = serde_json::to_string(cache).map_err(|_| invalid())?;
        if json.len() > 32 * 1024 {
            return Err(invalid());
        }
        let tasks = || self::invalid("invalid task cache counts");
        let reused = i64::try_from(accounting.tasks_reused).map_err(|_| tasks())?;
        let total = i64::try_from(accounting.tasks_total).map_err(|_| tasks())?;
        if reused > total {
            return Err(tasks());
        }
        let chunks = i64::try_from(cache.reused).map_err(|_| invalid())?;
        self.cache_status = Some(json);
        self.chunks_reused = Some(chunks);
        self.tasks_reused = Some(reused);
        self.tasks_total = Some(total);
        Ok(())
    }
}

pub struct StartRun<'a> {
    pub id: &'a str,
    pub repo: &'a str,
    pub pr: Option<i64>,
    pub mode: &'a str,
    pub started_at: Option<&'a str>,
    pub pid: Option<i64>,
    pub metrics: RunMetrics,
}

#[derive(Default)]
pub struct FinishRun<'a> {
    pub status: RunStatus,
    pub finished_at: Option<&'a str>,
    pub metrics: RunMetrics,
    pub result: Option<RunResult<'a>>,
}

pub struct RunResult<'a> {
    pub base_sha: &'a str,
    pub head_sha: &'a str,
    pub stdout_json: &'a str,
}

#[derive(Serialize)]
pub struct RunRecord {
    pub id: String,
    pub repo: String,
    pub pr: Option<i64>,
    pub mode: String,
    pub status: String,
    pub started_at: String,
    pub updated_at: String,
    pub finished_at: Option<String>,
    pub pid: Option<i64>,
    #[serde(flatten)]
    pub metrics: RunMetrics,
}

#[derive(Serialize)]
pub struct PrState {
    pub repo: String,
    pub number: i64,
    pub last_reviewed_sha: Option<String>,
    pub summary_comment_id: Option<String>,
    pub last_polled_sha: Option<String>,
    pub last_attempted_sha: Option<String>,
    pub last_polled_nothing_reviewed_sha: Option<String>,
    pub updated_at: String,
    pub static_pending: bool,
    pub summary_markdown: Option<String>,
    #[serde(skip)]
    pub summary_run_id: Option<String>,
    #[serde(skip)]
    pub summary_head_sha: Option<String>,
    pub last_reviewed_tree: Option<String>,
    pub last_reviewed_profile: Option<String>,
    pub last_reviewed_base_sha: Option<String>,
    pub reviewed_blobs_json: Option<String>,
    pub ignored_at: Option<String>,
    pub commands_since: Option<String>,
    pub commands_since_id: Option<String>,
    pub commands_after_id: Option<String>,
}

pub struct PostedFinding<'a> {
    pub fingerprint: &'a str,
    pub file: &'a str,
    pub line: i64,
    pub rule_id: Option<&'a str>,
    pub severity: &'a str,
    pub comment_id: &'a str,
    pub thread_id: Option<&'a str>,
    pub last_seen_comment_id: Option<&'a str>,
    pub current_sha: Option<&'a str>,
    pub current_blob: Option<&'a str>,
}

#[derive(PartialEq, Eq, Serialize)]
pub struct FindingRecord {
    pub fingerprint: String,
    pub comment_id: String,
    pub thread_id: Option<String>,
    pub last_seen_comment_id: Option<String>,
    pub last_seen_at: Option<String>,
    pub outcome: Option<String>,
    pub outcome_at: Option<String>,
    pub learning_id: Option<String>,
    pub file: String,
    pub line: i64,
    pub rule_id: Option<String>,
    pub severity: String,
    pub current_line: Option<i64>,
    pub current_path: Option<String>,
    pub current_sha: Option<String>,
    pub current_blob: Option<String>,
    pub fix_notified: bool,
    pub fix_pending_effect: Option<String>,
}

#[derive(Default)]
pub struct ReviewedContinuity<'a> {
    pub base_sha: Option<&'a str>,
    pub tree_sha: Option<&'a str>,
    pub blobs_json: Option<&'a str>,
}

pub struct SuccessfulPost<'a> {
    pub repo: &'a str,
    pub pr: i64,
    pub head_sha: &'a str,
    pub summary_comment_id: &'a str,
    pub run_id: &'a str,
    pub findings: &'a [PostedFinding<'a>],
    pub static_pending: bool,
    pub summary_markdown: Option<&'a str>,
    pub continuity: ReviewedContinuity<'a>,
    pub finish: FinishRun<'a>,
}

impl StateDb {
    pub fn start_run(&self, input: StartRun<'_>) -> Result<(), TransactionError> {
        input.metrics.validate(&RunMetrics::default())?;
        if !matches!(
            input.mode,
            "pr" | "branch" | "commit" | "staged" | "scan" | "ask"
        ) {
            return Err(invalid(format!("invalid mode: {}", input.mode)));
        }
        let started = stamp(input.started_at)?;
        let mut fields = vec![
            ("id", provider_id(input.id, "run id")?.to_owned().into()),
            ("repo", repo(input.repo)?.into()),
            (
                "pr",
                input
                    .pr
                    .map(pr_number)
                    .transpose()?
                    .map_or(Value::Null, Value::Integer),
            ),
            ("mode", input.mode.to_owned().into()),
            ("started_at", started.clone().into()),
            ("updated_at", started.into()),
            (
                "pid",
                input
                    .pid
                    .map(natural)
                    .transpose()?
                    .map_or(Value::Null, Value::Integer),
            ),
        ];
        if input.metrics.skipped_json.is_none() {
            fields.push((
                "skipped_json",
                r#"{"correctness":0,"guidelines":0,"security":0}"#.to_owned().into(),
            ));
        }
        fields.extend(input.metrics.columns());
        let names: Vec<_> = fields.iter().map(|(key, _)| *key).collect();
        let marks = vec!["?"; fields.len()].join(",");
        self.conn.execute(
            &format!("INSERT INTO runs ({}) VALUES ({marks})", names.join(",")),
            params_from_iter(fields.iter().map(|(_, value)| value)),
        )?;
        Ok(())
    }

    pub fn get_run(&self, id: &str) -> Result<Option<RunRecord>, TransactionError> {
        get_run(&self.conn, id)
    }

    pub fn update_run_progress(
        &mut self,
        id: &str,
        completed: Option<i64>,
        increment: Option<i64>,
        updated_at: Option<&str>,
    ) -> Result<(), TransactionError> {
        if completed.is_none() && increment.is_none() {
            return Err(invalid("progress update needs completed or increment"));
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = required_run(&tx, id, None)?;
        let completed = match completed {
            Some(n) => n,
            None => current
                .metrics
                .completed
                .unwrap_or_default()
                .checked_add(natural(increment.unwrap_or_default())?)
                .ok_or_else(|| invalid("invalid task counts"))?,
        };
        RunMetrics {
            completed: Some(completed),
            ..RunMetrics::default()
        }
        .validate(&current.metrics)?;
        tx.execute(
            "UPDATE runs SET completed = ?, updated_at = ? WHERE id = ?",
            params![completed, stamp(updated_at)?, id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn finish_run(&mut self, id: &str, input: FinishRun<'_>) -> Result<(), TransactionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        finish_run(&tx, id, input, None)?;
        tx.commit()?;
        Ok(())
    }

    pub fn abort_run(
        &mut self,
        id: &str,
        mut input: FinishRun<'_>,
    ) -> Result<(), TransactionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if required_run(&tx, id, None)?.status == "running" {
            input.status = RunStatus::Aborted;
            finish_run(&tx, id, input, None)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_pr_state(
        &self,
        repository: &str,
        number: i64,
    ) -> Result<Option<PrState>, TransactionError> {
        Ok(self
            .conn
            .query_row(
                "SELECT * FROM prs WHERE repo = ? AND number = ?",
                params![repo(repository)?, pr_number(number)?],
                pr_row,
            )
            .optional()?)
    }

    pub fn get_pending_static_prs(
        &self,
        repository: &str,
    ) -> Result<Vec<PrState>, TransactionError> {
        let mut query = self
            .conn
            .prepare("SELECT * FROM prs WHERE repo = ? AND static_pending = 1")?;
        Ok(query
            .query_map([repo(repository)?], pr_row)?
            .collect::<Result<_, _>>()?)
    }

    pub fn upsert_pr_summary(
        &self,
        repository: &str,
        number: i64,
        summary_id: &str,
    ) -> Result<(), TransactionError> {
        upsert_pr(
            &self.conn,
            &repo(repository)?,
            pr_number(number)?,
            PrUpdate {
                summary_id: Some(provider_id(summary_id, "summary_comment_id")?),
                ..PrUpdate::default()
            },
        )
    }

    pub fn update_static_summary(
        &self,
        lease: PullLease<'_>,
        prior: &PrState,
        markdown: &str,
        pending: bool,
    ) -> Result<bool, TransactionError> {
        let repository = repo(lease.repo)?;
        let pr = pr_number(lease.pr)?;
        if !matches!(lease.kind, LeaseKind::Review)
            || prior.repo != repository
            || prior.number != pr
        {
            return Ok(false);
        }
        Ok(self.conn.execute(
            "UPDATE prs SET summary_markdown = ?1, static_pending = ?2, updated_at = ?3
             WHERE repo = ?4 AND number = ?5 AND last_reviewed_sha IS ?6 AND summary_comment_id = ?7
               AND summary_markdown = ?8 AND static_pending = ?9
               AND EXISTS (SELECT 1 FROM pr_review_leases WHERE repo = ?4 AND pr = ?5 AND owner = ?10)
               AND summary_run_id IS ?11 AND summary_head_sha IS ?12",
            params![markdown, pending, now(), repository, pr, prior.last_reviewed_sha,
                prior.summary_comment_id, prior.summary_markdown, prior.static_pending,
                provider_id(lease.owner, "lease owner")?, prior.summary_run_id, prior.summary_head_sha],
        )? == 1)
    }

    pub fn mark_polled(
        &mut self,
        repository: &str,
        number: i64,
        head_sha: &str,
        nothing_reviewed: bool,
    ) -> Result<(), TransactionError> {
        let repository = repo(repository)?;
        let number = pr_number(number)?;
        let head = sha(head_sha)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        upsert_pr(
            &tx,
            &repository,
            number,
            PrUpdate {
                polled_sha: Some(&head),
                ..PrUpdate::default()
            },
        )?;
        tx.execute(
            "UPDATE prs SET last_polled_nothing_reviewed_sha = ? WHERE repo = ? AND number = ?",
            params![nothing_reviewed.then_some(head), repository, number],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn posted_fingerprints(
        &self,
        repository: &str,
        pr: i64,
    ) -> Result<BTreeSet<String>, TransactionError> {
        let mut query = self.conn.prepare(
            "SELECT fingerprint FROM findings WHERE repo = ? AND pr = ? AND comment_id IS NOT NULL",
        )?;
        Ok(query
            .query_map(params![repo(repository)?, pr_number(pr)?], |r| r.get(0))?
            .collect::<Result<_, _>>()?)
    }

    pub fn lookup_feedback_state(
        &self,
        repository: &str,
        pr: i64,
        fingerprint: &str,
    ) -> Result<Option<FindingRecord>, TransactionError> {
        Ok(self.conn.query_row("SELECT * FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ? AND comment_id IS NOT NULL", params![repo(repository)?, pr_number(pr)?, oid(fingerprint, "fingerprint")?], finding_row).optional()?)
    }

    pub fn list_open_findings(
        &self,
        repository: &str,
        pr: i64,
    ) -> Result<Vec<FindingRecord>, TransactionError> {
        let mut query = self.conn.prepare("SELECT * FROM findings WHERE repo = ? AND pr = ? AND comment_id IS NOT NULL AND (outcome IS NULL OR outcome IN ('open', 'question'))")?;
        Ok(query
            .query_map(params![repo(repository)?, pr_number(pr)?], finding_row)?
            .collect::<Result<_, _>>()?)
    }

    pub fn record_successful_post(
        &mut self,
        mut input: SuccessfulPost<'_>,
    ) -> Result<(), TransactionError> {
        if !matches!(
            input.finish.status,
            RunStatus::Completed | RunStatus::Partial | RunStatus::Refused
        ) {
            return Err(invalid("invalid posted run status"));
        }
        validate_continuity(&input.continuity)?;
        let head = sha(input.head_sha)?;
        let repository = repo(input.repo)?;
        let pr = pr_number(input.pr)?;
        let completed = input.finish.status == RunStatus::Completed;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        upsert_pr(
            &tx,
            &repository,
            pr,
            PrUpdate {
                reviewed_sha: completed.then_some(head.as_str()),
                summary_id: Some(provider_id(input.summary_comment_id, "summary_comment_id")?),
                static_pending: Some(input.static_pending),
                markdown: input.summary_markdown,
                summary_run_id: input.summary_markdown.map(|_| input.run_id),
                summary_head_sha: input.summary_markdown.map(|_| head.as_str()),
                ..PrUpdate::default()
            },
        )?;
        tx.execute(
            "UPDATE prs SET last_polled_nothing_reviewed_sha = NULL WHERE repo = ? AND number = ?",
            params![repository, pr],
        )?;
        if completed {
            tx.execute("UPDATE prs SET last_reviewed_base_sha = ?, last_reviewed_tree = ?, reviewed_blobs_json = ?, last_reviewed_profile = ? WHERE repo = ? AND number = ?", params![input.continuity.base_sha, input.continuity.tree_sha, input.continuity.blobs_json, input.finish.metrics.profile, repository, pr])?;
        }
        for finding in input.findings {
            upsert_finding(&tx, &repository, pr, finding)?;
        }
        if input.finish.metrics.findings_n.is_none() {
            input.finish.metrics.findings_n = Some(
                i64::try_from(input.findings.len()).map_err(|_| invalid("too many findings"))?,
            );
        }
        // The guarded run update is deliberately last. Any failure rolls back
        // the PR continuity, earlier finding updates and the terminal update.
        finish_run(&tx, input.run_id, input.finish, Some((&repository, pr)))?;
        tx.commit()?;
        Ok(())
    }
}

fn get_run(conn: &Connection, id: &str) -> Result<Option<RunRecord>, TransactionError> {
    Ok(conn
        .query_row(
            "SELECT * FROM runs WHERE id = ?",
            [provider_id(id, "run id")?],
            |r| {
                Ok(RunRecord {
                    id: r.get("id")?,
                    repo: r.get("repo")?,
                    pr: r.get("pr")?,
                    mode: r.get("mode")?,
                    status: r.get("status")?,
                    started_at: r.get("started_at")?,
                    updated_at: r.get("updated_at")?,
                    finished_at: r.get("finished_at")?,
                    pid: r.get("pid")?,
                    metrics: RunMetrics::read(r)?,
                })
            },
        )
        .optional()?)
}

fn required_run(
    conn: &Connection,
    id: &str,
    posted: Option<(&str, i64)>,
) -> Result<RunRecord, TransactionError> {
    get_run(conn, id)?
        .filter(|r| {
            posted.is_none_or(|(repo, pr)| r.mode == "pr" && r.repo == repo && r.pr == Some(pr))
        })
        .ok_or_else(|| missing_run(id, posted))
}

fn missing_run(id: &str, posted: Option<(&str, i64)>) -> TransactionError {
    if posted.is_some() {
        invalid(format!("run not found for posted PR: {id}"))
    } else {
        invalid(format!("run not found: {id}"))
    }
}

fn finish_run(
    conn: &Connection,
    id: &str,
    input: FinishRun<'_>,
    posted: Option<(&str, i64)>,
) -> Result<(), TransactionError> {
    if input.status == RunStatus::Running {
        return Err(invalid("finishRun status cannot be running"));
    }
    let current = required_run(conn, id, posted)?;
    input.metrics.validate(&current.metrics)?;
    let finished = stamp(input.finished_at)?;
    let fields = input.metrics.columns();
    let mut assignments = vec![
        "finished_at = ?".to_owned(),
        "updated_at = ?".into(),
        "pid = NULL".into(),
        "status = ?".into(),
    ];
    assignments.extend(fields.iter().map(|(key, _)| format!("{key} = ?")));
    let mut values = vec![
        Value::Text(finished.clone()),
        finished.into(),
        input.status.as_str().to_owned().into(),
    ];
    values.extend(fields.into_iter().map(|(_, value)| value));
    values.push(id.to_owned().into());
    let changed = conn.execute(
        &format!("UPDATE runs SET {} WHERE id = ?", assignments.join(",")),
        params_from_iter(values.iter()),
    )?;
    if changed == 0 {
        return Err(missing_run(id, posted));
    }
    conn.execute("DELETE FROM run_results WHERE run_id = ?", [id])?;
    if let Some(result) = input.result {
        if !matches!(current.mode.as_str(), "branch" | "commit") {
            return Err(invalid("run results require branch or commit mode"));
        }
        conn.execute(
            "INSERT INTO run_results(run_id, repo, mode, base_sha, head_sha, stdout_json) VALUES (?, ?, ?, ?, ?, ?)",
            params![id, current.repo, current.mode, result.base_sha, result.head_sha, result.stdout_json],
        )?;
    }
    Ok(())
}

#[derive(Default)]
struct PrUpdate<'a> {
    reviewed_sha: Option<&'a str>,
    summary_id: Option<&'a str>,
    polled_sha: Option<&'a str>,
    static_pending: Option<bool>,
    markdown: Option<&'a str>,
    summary_run_id: Option<&'a str>,
    summary_head_sha: Option<&'a str>,
}

fn upsert_pr(
    conn: &Connection,
    repo: &str,
    number: i64,
    update: PrUpdate<'_>,
) -> Result<(), TransactionError> {
    conn.execute("INSERT INTO prs(repo, number, last_reviewed_sha, summary_comment_id, last_polled_sha, updated_at, static_pending, summary_markdown, summary_run_id, summary_head_sha)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, COALESCE(?7, 0), ?8, ?9, ?10)
        ON CONFLICT(repo, number) DO UPDATE SET
            last_reviewed_sha = COALESCE(excluded.last_reviewed_sha, prs.last_reviewed_sha),
            summary_comment_id = COALESCE(excluded.summary_comment_id, prs.summary_comment_id),
            last_polled_sha = COALESCE(excluded.last_polled_sha, prs.last_polled_sha),
            updated_at = excluded.updated_at, static_pending = COALESCE(?7, prs.static_pending),
            summary_markdown = COALESCE(excluded.summary_markdown, prs.summary_markdown),
            summary_run_id = COALESCE(excluded.summary_run_id, prs.summary_run_id),
            summary_head_sha = COALESCE(excluded.summary_head_sha, prs.summary_head_sha)",
        params![repo, number, update.reviewed_sha, update.summary_id, update.polled_sha, now(), update.static_pending, update.markdown, update.summary_run_id, update.summary_head_sha])?;
    Ok(())
}

macro_rules! from_row {
    ($row:ident, $struct:ident, $($field:ident),+ $(,)? $(; $($additive:ident),+)?) => {
        Ok::<_, rusqlite::Error>($struct {
            $($field: $row.get(stringify!($field))?,)+
            $($($additive: match $row.get(stringify!($additive)) {
                Err(rusqlite::Error::InvalidColumnName(_)) => None,
                other => other?,
            },)+)?
        })
    }
}

fn pr_row(r: &Row<'_>) -> rusqlite::Result<PrState> {
    from_row!(
        r,
        PrState,
        repo,
        number,
        last_reviewed_sha,
        summary_comment_id,
        last_polled_sha,
        last_attempted_sha,
        last_polled_nothing_reviewed_sha,
        updated_at,
        static_pending,
        summary_markdown,
        last_reviewed_tree,
        last_reviewed_profile,
        last_reviewed_base_sha,
        reviewed_blobs_json,
        ignored_at,
        commands_since,
        commands_since_id,
        commands_after_id;
        summary_run_id, summary_head_sha
    )
}

fn finding_row(r: &Row<'_>) -> rusqlite::Result<FindingRecord> {
    let mut finding = from_row!(
        r,
        FindingRecord,
        fingerprint,
        comment_id,
        thread_id,
        last_seen_comment_id,
        last_seen_at,
        outcome,
        outcome_at,
        learning_id,
        file,
        line,
        rule_id,
        severity,
        current_line,
        current_path,
        current_sha,
        current_blob,
        fix_notified,
        fix_pending_effect
    )?;
    if finding.outcome.as_deref() == Some("resolved") {
        finding.outcome = Some("fixed".into());
    }
    Ok(finding)
}

fn upsert_finding(
    conn: &Connection,
    repo: &str,
    pr: i64,
    f: &PostedFinding<'_>,
) -> Result<(), TransactionError> {
    let fingerprint = oid(f.fingerprint, "fingerprint")?;
    if !matches!(f.severity, "critical" | "high" | "medium" | "low") {
        return Err(invalid(format!("invalid severity: {}", f.severity)));
    }
    if f.line <= 0 {
        return Err(invalid(format!("invalid line: {}", f.line)));
    }
    let file = normalize_identity_path(f.file).map_err(|error| invalid(error.to_string()))?;
    conn.execute("INSERT INTO findings(fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, current_sha, current_blob) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)\n        ON CONFLICT(repo, pr, fingerprint) DO UPDATE SET comment_id = excluded.comment_id, thread_id = COALESCE(excluded.thread_id, findings.thread_id), last_seen_comment_id = COALESCE(excluded.last_seen_comment_id, findings.last_seen_comment_id), posted_at = excluded.posted_at, current_sha = COALESCE(excluded.current_sha, findings.current_sha), current_blob = COALESCE(excluded.current_blob, findings.current_blob)",
        params![fingerprint, repo, pr, file, f.line, f.rule_id, f.severity, provider_id(f.comment_id, "comment_id")?, f.thread_id.map(|v| provider_id(v, "thread_id")).transpose()?, f.last_seen_comment_id.map(|v| provider_id(v, "last_seen_comment_id")).transpose()?, now(), f.current_sha.map(sha).transpose()?, f.current_blob.map(sha).transpose()?])?;
    Ok(())
}

pub fn parse_reviewed_blobs(raw: &str) -> Option<BTreeMap<String, String>> {
    decode_reviewed_blobs(raw).ok()
}

fn decode_reviewed_blobs(raw: &str) -> Result<BTreeMap<String, String>, TransactionError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Blobs {
        version: u8,
        blobs: BTreeMap<String, String>,
    }
    let bad = || invalid("invalid reviewed blobs");
    if raw.len() > 2 * 1024 * 1024 {
        return Err(bad());
    }
    let blob: Blobs = serde_json::from_str(raw).map_err(|_| bad())?;
    if blob.version != 1 || serialize_reviewed_blobs(&blob.blobs)? != raw {
        return Err(bad());
    }
    Ok(blob.blobs)
}

pub fn serialize_reviewed_blobs(
    blobs: &BTreeMap<String, String>,
) -> Result<String, TransactionError> {
    let bad = || invalid("invalid reviewed blobs");
    if blobs.len() > 10_000
        || blobs.keys().any(|p| {
            has_ascii_control(p) || p.split('/').any(|part| matches!(part, "" | "." | ".."))
        })
    {
        return Err(bad());
    }
    // JSON.stringify orders array-index keys numerically before all
    // other keys, which the reference sorts by UTF-16 code units.
    let array_index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|n| *n != u32::MAX && n.to_string() == key)
    };
    let mut entries: Vec<_> = blobs.iter().collect();
    entries.sort_by(|(a, _), (b, _)| match (array_index(a), array_index(b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
    });
    let mut encoded = String::from(r#"{"version":1,"blobs":{"#);
    let mut width = None;
    for (index, (path, value)) in entries.into_iter().enumerate() {
        if oid(value, "blob").is_err()
            || width.replace(value.len()).is_some_and(|w| w != value.len())
        {
            return Err(bad());
        }
        if index > 0 {
            encoded.push(',');
        }
        encoded.push_str(&serde_json::to_string(path).map_err(|_| bad())?);
        encoded.push_str(":\"");
        encoded.push_str(value);
        encoded.push('"');
    }
    encoded.push_str("}}");
    if encoded.len() > 2 * 1024 * 1024 {
        return Err(bad());
    }
    Ok(encoded)
}

fn validate_continuity(continuity: &ReviewedContinuity<'_>) -> Result<(), TransactionError> {
    let blobs = continuity
        .blobs_json
        .map(decode_reviewed_blobs)
        .transpose()?;
    let mut width = None;
    for id in [continuity.base_sha, continuity.tree_sha]
        .into_iter()
        .flatten()
        .chain(blobs.iter().flat_map(|m| m.values().map(String::as_str)))
    {
        oid(id, "reviewed continuity oid")?;
        if width.replace(id.len()).is_some_and(|n| n != id.len()) {
            return Err(invalid("mixed reviewed continuity hash widths"));
        }
    }
    Ok(())
}

fn invalid(message: impl Into<String>) -> TransactionError {
    TransactionError::Invalid(message.into())
}

pub(super) fn repo(value: &str) -> Result<String, TransactionError> {
    normalize_repo(value).map_err(|error| invalid(error.to_string()))
}

pub(super) fn pr_number(value: i64) -> Result<i64, TransactionError> {
    if value <= 0 {
        Err(invalid(format!("invalid PR number: {value}")))
    } else {
        Ok(value)
    }
}

fn natural(value: i64) -> Result<i64, TransactionError> {
    if value < 0 {
        Err(invalid(format!("invalid count: {value}")))
    } else {
        Ok(value)
    }
}

pub(super) fn provider_id<'a>(value: &'a str, name: &str) -> Result<&'a str, TransactionError> {
    if !super::valid_provider_id(value) {
        Err(invalid(format!("invalid {name}: {value}")))
    } else {
        Ok(value)
    }
}

pub(super) fn oid<'a>(value: &'a str, name: &str) -> Result<&'a str, TransactionError> {
    if !is_git_object_id(value) {
        Err(invalid(format!("invalid {name}: {value}")))
    } else {
        Ok(value)
    }
}

pub(super) fn sha(value: &str) -> Result<String, TransactionError> {
    let normalized = value.to_ascii_lowercase();
    oid(&normalized, "sha").map_err(|_| invalid(format!("invalid sha: {value}")))?;
    Ok(normalized)
}

pub(super) fn now() -> String {
    DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(super) fn stamp(value: Option<&str>) -> Result<String, TransactionError> {
    value.map_or_else(
        || Ok(now()),
        |v| {
            DateTime::parse_from_rfc3339(v)
                .map(|d| {
                    d.with_timezone(&Utc)
                        .to_rfc3339_opts(SecondsFormat::Millis, true)
                })
                .map_err(|_| invalid(format!("invalid timestamp: {v}")))
        },
    )
}
