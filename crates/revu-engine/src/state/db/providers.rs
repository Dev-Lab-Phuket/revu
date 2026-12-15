//! Provider operations on the existing TypeScript-compatible SQLite schema.

use super::StateDb;
use crate::memory::{RecallHit, RecallSource};
use chrono::{DateTime, SecondsFormat, Utc};
use revu_core::control::has_ascii_control;
use revu_core::state::{IdentityError, normalize_identity_path, normalize_repo};
use revu_core::types::{Finding, Outcome, Severity};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use std::time::SystemTime;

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

impl StateDb {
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
    if matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(value)
    } else {
        Err(ProviderStateError::Invalid("fingerprint"))
    }
}

fn provider_id<'a>(value: &'a str, name: &'static str) -> Result<&'a str, ProviderStateError> {
    if value.is_empty() || value.encode_utf16().count() > 255 || has_ascii_control(value) {
        Err(ProviderStateError::Invalid(name))
    } else {
        Ok(value)
    }
}

fn now() -> String {
    DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn severity_name(severity: Severity) -> &'static str {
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
