use rusqlite::params;

use super::super::{
    StateDb,
    fixcheck::{LeaseKind, PullLease},
    transactions::{TransactionError, oid, pr_number, provider_id, repo, stamp},
};

#[derive(Clone, Copy)]
pub struct FindingCursor<'a> {
    pub id: Option<&'a str>,
    pub at: Option<&'a str>,
}

pub struct FeedbackOutcome<'a> {
    pub revision: i64,
    pub outcome: &'a str,
    pub source: &'a str,
    pub learning: Option<&'a str>,
    pub at: Option<&'a str>,
}

const FINDING_KEY: &str = "f.repo=?1 AND f.pr=?2 AND f.fingerprint=?3";
const FEEDBACK_FENCE: &str =
    "EXISTS (SELECT 1 FROM feedback_claims c WHERE c.repo=?1 AND c.pr=?2 AND c.owner=?4)";
const OUTCOME_FENCE: &str = "f.outcome_revision=?5 AND NOT EXISTS (SELECT 1 FROM tui_actions a WHERE a.repo=?1 AND a.pr=?2 AND a.fingerprint=?3 AND a.phase IN ('prepared','undoing'))";

fn coordinates<'a>(
    lease: PullLease<'a>,
    fingerprint: &'a str,
) -> Result<(String, i64, &'a str, &'a str), TransactionError> {
    if !matches!(lease.kind, LeaseKind::Feedback) {
        return Err(TransactionError::Invalid("feedback lease required".into()));
    }
    Ok((
        repo(lease.repo)?,
        pr_number(lease.pr)?,
        oid(fingerprint, "fingerprint")?,
        provider_id(lease.owner, "feedback owner")?,
    ))
}

impl StateDb {
    pub fn feedback_revision(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
    ) -> Result<i64, TransactionError> {
        let (repo, pr, fp, _) = coordinates(lease, fingerprint)?;
        Ok(self.conn.query_row(
            &format!("SELECT outcome_revision FROM findings f WHERE {FINDING_KEY}"),
            params![repo, pr, fp],
            |row| row.get(0),
        )?)
    }

    pub fn owns_feedback_revision(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
        revision: i64,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, fp, owner) = coordinates(lease, fingerprint)?;
        Ok(self.conn.query_row(&format!("SELECT EXISTS(SELECT 1 FROM findings f WHERE {FINDING_KEY} AND {FEEDBACK_FENCE} AND {OUTCOME_FENCE})"), params![repo, pr, fp, owner, revision], |row| row.get(0))?)
    }

    /// Preserve terminal outcomes against open/question updates, and arbitrate with TUI actions.
    pub fn update_feedback_outcome(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
        next: FeedbackOutcome<'_>,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, fp, owner) = coordinates(lease, fingerprint)?;
        let learning = next
            .learning
            .map(|id| provider_id(id, "learning_id"))
            .transpose()?;
        Ok(self.conn.execute(&format!("UPDATE findings AS f SET
             outcome=CASE WHEN outcome IN ('accepted','fixed','rejected','instruction') AND ?6 IN ('open','question') THEN outcome ELSE ?6 END,
             outcome_source=CASE WHEN outcome IN ('accepted','fixed','rejected','instruction') AND ?6 IN ('open','question') THEN outcome_source ELSE ?7 END,
             outcome_at=CASE WHEN outcome IN ('accepted','fixed','rejected','instruction') AND ?6 IN ('open','question') THEN outcome_at ELSE ?8 END,
             learning_id=COALESCE(?9,learning_id),outcome_revision=outcome_revision+1,outcome_action_id=NULL
             WHERE {FINDING_KEY} AND {FEEDBACK_FENCE} AND {OUTCOME_FENCE}"),
             params![repo, pr, fp, owner, next.revision, next.outcome, next.source, stamp(next.at)?, learning])? == 1)
    }

    /// Both nullable cursor coordinates must match; the replaced owner cannot move them.
    pub fn advance_feedback_cursor(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
        expected: FindingCursor<'_>,
        id: &str,
        at: Option<&str>,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, fp, owner) = coordinates(lease, fingerprint)?;
        let expected_id = expected
            .id
            .map(|id| provider_id(id, "expected_last_seen_comment_id"))
            .transpose()?;
        let expected_at = expected.at.map(|at| stamp(Some(at))).transpose()?;
        Ok(self.conn.execute(&format!("UPDATE findings AS f SET last_seen_comment_id=?7,last_seen_at=?8
             WHERE {FINDING_KEY} AND {FEEDBACK_FENCE} AND f.last_seen_comment_id IS ?5 AND f.last_seen_at IS ?6"),
             params![repo, pr, fp, owner, expected_id, expected_at, provider_id(id, "last_seen_comment_id")?, stamp(at)?])? == 1)
    }
}
