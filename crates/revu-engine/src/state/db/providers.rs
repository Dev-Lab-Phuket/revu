//! Provider operations on the existing TypeScript-compatible SQLite schema.

use super::{StateDb, transactions::now};
use crate::memory::{RecallHit, RecallSource};
use crate::{input::git::is_git_object_id, stages::fixcheck::FixedReceipt};
use revu_core::state::{IdentityError, normalize_identity_path, normalize_repo};
use revu_core::types::{Finding, Outcome, Severity};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use std::time::Duration;

#[derive(Debug, thiserror::Error)]
pub enum ProviderStateError {
    #[error(transparent)]
    Identity(#[from] IdentityError),
    #[error("invalid {0}")]
    Invalid(&'static str),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

pub struct TuiProjection<'a> {
    pub repo: &'a str,
    pub action_id: &'a str,
    pub run_id: &'a str,
    pub target_fingerprint: &'a str,
    pub outcome: Outcome,
}

pub(crate) struct FeedbackRetentionKey<'a> {
    pub lease: super::fixcheck::PullLease<'a>,
    pub fingerprint: &'a str,
    pub revision: i64,
    pub cursor: &'a str,
    pub outcome: Outcome,
    pub learning: Option<&'a str>,
}

impl StateDb {
    pub(crate) fn claim_fixed_retention(&self, proof: &FixedReceipt) -> rusqlite::Result<bool> {
        self.without_retention_busy_wait(|| {
            self.conn.execute(
                "INSERT INTO command_effects(repo, pr, comment_id, effect, started_at)
             SELECT f.repo, f.pr, f.fingerprint, 'memory-fixed:v1', ?6
             FROM findings f JOIN prs p ON p.repo=f.repo AND p.number=f.pr
             JOIN runs r ON r.repo=f.repo AND r.pr=f.pr AND r.id=?4
             WHERE f.repo=?1 AND f.pr=?2 AND f.fingerprint=?3 AND f.outcome_revision=?7
               AND f.comment_id IS NOT NULL AND f.outcome='fixed' AND f.outcome_source IS NULL
               AND f.fix_pending_effect IS NULL AND p.last_reviewed_sha=?5
               AND NOT EXISTS (SELECT 1 FROM tui_actions a WHERE a.repo=f.repo AND a.pr=f.pr
                               AND a.fingerprint=f.fingerprint AND a.phase IN ('prepared','undoing'))
               AND p.summary_comment_id IS NOT NULL AND COALESCE(p.static_pending,0)=0
               AND r.mode='pr' AND r.status='completed' AND r.finished_at IS NOT NULL
             ON CONFLICT(repo,pr,comment_id,effect) DO NOTHING",
                params![
                    proof.repo,
                    proof.pr,
                    proof.fingerprint,
                    proof.run_id,
                    proof.head,
                    now(),
                    proof.revision
                ],
            )
        })
        .map(|changed| changed == 1)
    }

    pub(crate) fn claim_feedback_retention(
        &self,
        key: FeedbackRetentionKey<'_>,
    ) -> rusqlite::Result<bool> {
        let Ok(repo) = normalize_repo(key.lease.repo) else {
            return Ok(false);
        };
        if !matches!(key.lease.kind, super::fixcheck::LeaseKind::Feedback) {
            return Ok(false);
        }
        self.without_retention_busy_wait(|| {
            self.conn.execute(
                "INSERT INTO command_effects(repo, pr, comment_id, effect, started_at)
             SELECT f.repo, f.pr, f.last_seen_comment_id, 'memory-feedback:v1:' || f.fingerprint, ?8
             FROM findings f JOIN feedback_claims c ON c.repo=f.repo AND c.pr=f.pr AND c.owner=?4
             WHERE f.repo=?1 AND f.pr=?2 AND f.fingerprint=?3 AND f.outcome_revision=?5
               AND f.last_seen_comment_id=?6 AND f.outcome=?7 AND f.outcome_source='reply_explicit'
               AND NOT EXISTS (SELECT 1 FROM tui_actions a WHERE a.repo=f.repo AND a.pr=f.pr
                               AND a.fingerprint=f.fingerprint AND a.phase IN ('prepared','undoing'))
               AND (?7 <> 'instruction' OR (?9 IS NOT NULL AND f.learning_id=?9))
             ON CONFLICT(repo,pr,comment_id,effect) DO NOTHING",
                params![
                    repo,
                    key.lease.pr,
                    key.fingerprint,
                    key.lease.owner,
                    key.revision,
                    key.cursor,
                    outcome_name(key.outcome),
                    now(),
                    key.learning
                ],
            )
        })
        .map(|changed| changed == 1)
    }

    // Do not let a contested SQLite write consume the whole optional delivery budget.
    // This synchronous section restores the connection's normal timeout before any await.
    fn without_retention_busy_wait<T>(
        &self,
        f: impl FnOnce() -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T> {
        let previous: u64 = self
            .conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
        self.conn.busy_timeout(Duration::ZERO)?;
        let result = f();
        let restored = self.conn.busy_timeout(Duration::from_millis(previous));
        result.and_then(|value| restored.map(|()| value))
    }

    pub fn get_repo_installation(&self, repo: &str) -> Result<Option<u64>, ProviderStateError> {
        Ok(self
            .conn
            .query_row(
                "SELECT installation_id FROM github_installations WHERE repo = ?1",
                [normalize_repo(repo)?],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn set_repo_installation(
        &self,
        repo: &str,
        installation_id: u64,
    ) -> Result<(), ProviderStateError> {
        let repo = normalize_repo(repo)?;
        if installation_id == 0 || i64::try_from(installation_id).is_err() {
            return Err(ProviderStateError::Invalid("installation ID"));
        }
        self.conn.execute(
            "INSERT INTO github_installations(repo, installation_id, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(repo) DO UPDATE SET installation_id = excluded.installation_id, updated_at = excluded.updated_at",
             params![repo, installation_id, now()],
        )?;
        Ok(())
    }

    pub fn retain_outcome(
        &mut self,
        repo: &str,
        finding: &Finding,
        outcome: Outcome,
    ) -> Result<(), ProviderStateError> {
        let repo = normalize_repo(repo)?;
        let fingerprint =
            checked_fingerprint(finding.fingerprint.as_deref().unwrap_or(&finding.id))?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let reserved: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM tui_actions WHERE repo = ?1 AND pr = 0 AND fingerprint = ?2
             AND phase IN ('prepared', 'undoing'))",
            params![repo, fingerprint], |row| row.get(0),
        )?;
        if !reserved {
            let file = normalize_identity_path(&finding.file)?;
            let line = i64::try_from(finding.line)
                .ok()
                .filter(|line| *line > 0)
                .ok_or(ProviderStateError::Invalid("line"))?;
            tx.execute(
                "INSERT INTO prs(repo, number, updated_at) VALUES (?1, 0, ?2)
                 ON CONFLICT(repo, number) DO UPDATE SET updated_at = excluded.updated_at",
                params![repo, now()],
            )?;
            let timestamp = now();
            tx.execute(
                "INSERT INTO findings(fingerprint, repo, pr, file, line, rule_id, severity, posted_at, outcome, outcome_at)
                 VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, ?8, ?7)
                 ON CONFLICT(repo, pr, fingerprint) DO UPDATE SET outcome = excluded.outcome,
                    outcome_source = NULL, outcome_at = excluded.outcome_at,
                    outcome_revision = findings.outcome_revision + 1, outcome_action_id = NULL",
                params![fingerprint, repo, file, line, finding.rule_id, severity_name(finding.severity), timestamp, outcome_name(outcome)],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn recall_outcomes(
        &self,
        repo: &str,
        queries: &[String],
        limit: usize,
    ) -> Result<Vec<RecallHit>, ProviderStateError> {
        let mut statement = self.conn.prepare(
            "SELECT fingerprint, file, line, rule_id, severity, outcome FROM findings
             WHERE repo = ?1 AND outcome IS NOT NULL ORDER BY posted_at DESC, fingerprint ASC LIMIT 100",
        )?;
        let mut rows = statement.query([normalize_repo(repo)?])?;
        let query = queries.join(" ");
        let mut hits = Vec::new();
        while hits.len() < limit
            && let Some(row) = rows.next()?
        {
            let file: String = row.get(1)?;
            let rule: Option<String> = row.get(3)?;
            if !query.contains(&file) && !rule.as_deref().is_some_and(|rule| query.contains(rule)) {
                continue;
            }
            let rule = rule.unwrap_or_default();
            let line: i64 = row.get(2)?;
            let severity: String = row.get(4)?;
            let outcome: String = row.get(5)?;
            hits.push(RecallHit {
                id: row.get(0)?,
                text: format!(
                    "Outcome: {outcome}\nFile: {file}:{line}\nRule: {rule}\nSeverity: {severity}"
                ),
                score: 1.0,
                tags: vec![
                    format!("file:{file}"),
                    format!("rule:{rule}"),
                    format!("outcome:{outcome}"),
                ],
                source: RecallSource::Review,
            });
        }
        Ok(hits)
    }

    pub fn has_current_tui_projection(
        &self,
        projection: TuiProjection<'_>,
    ) -> Result<bool, ProviderStateError> {
        let repo = normalize_repo(projection.repo)?;
        let action_id = provider_id(projection.action_id, "action id")?;
        let run_id = provider_id(projection.run_id, "run id")?;
        let fingerprint = checked_fingerprint(projection.target_fingerprint)?;
        Ok(self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM tui_actions a JOIN findings f
              ON f.repo = a.repo AND f.pr = a.pr AND f.fingerprint = a.fingerprint
              WHERE a.repo = ?1 AND a.id = ?2 AND a.run_id = ?3 AND a.fingerprint = ?4
              AND a.phase = 'committed' AND a.outcome = ?5 AND f.outcome = a.outcome
              AND f.outcome_action_id = a.id AND f.outcome_revision = a.applied_revision)",
            params![
                repo,
                action_id,
                run_id,
                fingerprint,
                outcome_name(projection.outcome)
            ],
            |row| row.get(0),
        )?)
    }
}

fn checked_fingerprint(value: &str) -> Result<&str, ProviderStateError> {
    if is_git_object_id(value) {
        Ok(value)
    } else {
        Err(ProviderStateError::Invalid("fingerprint"))
    }
}

fn provider_id<'a>(value: &'a str, name: &'static str) -> Result<&'a str, ProviderStateError> {
    if !super::valid_provider_id(value) {
        Err(ProviderStateError::Invalid(name))
    } else {
        Ok(value)
    }
}

pub(crate) fn severity_name(severity: Severity) -> &'static str {
    match severity {
        Severity::Critical => "critical",
        Severity::High => "high",
        Severity::Medium => "medium",
        Severity::Low => "low",
    }
}

fn outcome_name(outcome: Outcome) -> &'static str {
    match outcome {
        Outcome::Open => "open",
        Outcome::Accepted => "accepted",
        Outcome::Fixed => "fixed",
        Outcome::Rejected => "rejected",
        Outcome::Instruction => "instruction",
        Outcome::Question => "question",
    }
}
