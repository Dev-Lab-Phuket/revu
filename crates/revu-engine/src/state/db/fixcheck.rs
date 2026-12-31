//! Owner-scoped PR leases and fix-check receipts stored in the existing v32 tables.

use super::{
    StateDb,
    transactions::{TransactionError, oid, pr_number, provider_id, repo, sha, stamp},
};
use revu_core::state::normalize_identity_path;
use rusqlite::{OptionalExtension, params};

#[derive(Clone, Copy, Debug)]
pub struct PullLease<'a> {
    pub repo: &'a str,
    pub pr: i64,
    /// A unique token per acquisition attempt, not a stable process name.
    pub owner: &'a str,
    pub kind: LeaseKind,
}

#[derive(Clone, Copy, Debug)]
pub enum LeaseKind {
    Review,
    Feedback,
}

impl LeaseKind {
    fn table(self) -> &'static str {
        match self {
            Self::Review => "pr_review_leases",
            Self::Feedback => "feedback_claims",
        }
    }
}

impl PullLease<'_> {
    fn key(self) -> Result<(String, i64, String), TransactionError> {
        Ok((
            repo(self.repo)?,
            pr_number(self.pr)?,
            provider_id(self.owner, "lease owner")?.into(),
        ))
    }
}

/// Pending values are shared with the TypeScript effect replay path.
#[derive(Clone, Copy, Debug)]
pub enum PendingEffect<'a> {
    FixedReply(&'a str),
    FixedResolve(&'a str),
    StillPresentReply(&'a str),
}

impl<'a> PendingEffect<'a> {
    pub fn parse(value: &'a str) -> Option<Self> {
        let (action, head) = value.split_once('@')?;
        oid(head, "fix-check head").ok()?;
        match action {
            "fixed:reply" => Some(Self::FixedReply(head)),
            "fixed:resolve" => Some(Self::FixedResolve(head)),
            "still_present:reply" => Some(Self::StillPresentReply(head)),
            _ => None,
        }
    }

    fn encode(self) -> Result<String, TransactionError> {
        let (effect, head) = match self {
            Self::FixedReply(head) => ("fixed:reply", head),
            Self::FixedResolve(head) => ("fixed:resolve", head),
            Self::StillPresentReply(head) => ("still_present:reply", head),
        };
        Ok(format!("{effect}@{}", sha(head)?))
    }
}

pub struct Reanchor<'a> {
    pub fingerprint: &'a str,
    pub path: &'a str,
    pub line: i64,
    pub head: &'a str,
    pub blob: Option<&'a str>,
}

impl StateDb {
    /// Match the reference strict expiry boundary: renewal equal to the cutoff is live.
    pub fn acquire_pull_lease(
        &self,
        lease: PullLease<'_>,
        now: Option<&str>,
        stale_before: &str,
    ) -> Result<bool, TransactionError> {
        let table = lease.kind.table();
        let (repo, pr, owner) = lease.key()?;
        let now = stamp(now)?;
        let stale_before = stamp(Some(stale_before))?;
        if stale_before > now {
            return Err(TransactionError::Invalid(
                "lease expiry cutoff is after claim time".into(),
            ));
        }
        Ok(self.conn.execute(&format!(
            "INSERT INTO {table}(repo, pr, owner, claimed_at, renewed_at) VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT(repo, pr) DO UPDATE SET owner = excluded.owner,
             claimed_at = excluded.claimed_at, renewed_at = excluded.renewed_at WHERE {table}.renewed_at < ?5"
        ), params![repo, pr, owner, now, stale_before])? == 1)
    }

    pub(crate) fn pull_lease_owner(
        &self,
        lease: PullLease<'_>,
    ) -> Result<Option<String>, TransactionError> {
        let table = lease.kind.table();
        let (repo, pr, _) = lease.key()?;
        Ok(self
            .conn
            .query_row(
                &format!("SELECT owner FROM {table} WHERE repo = ?1 AND pr = ?2"),
                params![repo, pr],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn renew_pull_lease(
        &self,
        lease: PullLease<'_>,
        now: Option<&str>,
    ) -> Result<bool, TransactionError> {
        let table = lease.kind.table();
        let (repo, pr, owner) = lease.key()?;
        Ok(self.conn.execute(&format!("UPDATE {table} SET renewed_at = MAX(renewed_at, ?4) WHERE repo = ?1 AND pr = ?2 AND owner = ?3"),
            params![repo, pr, owner, stamp(now)?])? == 1)
    }

    pub fn release_pull_lease(&self, lease: PullLease<'_>) -> Result<bool, TransactionError> {
        let table = lease.kind.table();
        let (repo, pr, owner) = lease.key()?;
        Ok(self.conn.execute(
            &format!("DELETE FROM {table} WHERE repo = ?1 AND pr = ?2 AND owner = ?3"),
            params![repo, pr, owner],
        )? == 1)
    }

    pub fn reanchor_fixcheck(
        &self,
        lease: PullLease<'_>,
        location: Reanchor<'_>,
    ) -> Result<bool, TransactionError> {
        if location.line < 1 {
            return Err(TransactionError::Invalid("invalid fix-check line".into()));
        }
        let path = normalize_identity_path(location.path)
            .map_err(|error| TransactionError::Invalid(error.to_string()))?;
        if !matches!(lease.kind, LeaseKind::Feedback) {
            return Ok(false);
        }
        let (repo, pr, owner) = lease.key()?;
        let where_eligible = EFFECT_ELIGIBILITY;
        Ok(self.conn.execute(
            &format!(
                "UPDATE findings SET current_line = ?5, current_path = ?6, current_sha = ?7,
             current_blob = COALESCE(?8, current_blob) WHERE {where_eligible}"
            ),
            params![
                repo,
                pr,
                owner,
                oid(location.fingerprint, "fingerprint")?,
                location.line,
                path,
                sha(location.head)?,
                location.blob.map(sha).transpose()?
            ],
        )? == 1)
    }

    /// CAS the stored effect under the same ownership check as the update.
    /// A false return is not permission to execute a GitHub mutation.
    pub fn set_fixcheck_pending(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
        expected: Option<PendingEffect<'_>>,
        next: Option<PendingEffect<'_>>,
    ) -> Result<bool, TransactionError> {
        if !matches!(lease.kind, LeaseKind::Feedback) {
            return Ok(false);
        }
        let (repo, pr, owner) = lease.key()?;
        let eligibility = EFFECT_ELIGIBILITY;
        let expected = expected.map(PendingEffect::encode).transpose()?;
        let next = next.map(PendingEffect::encode).transpose()?;
        let needs_notification =
            matches!(next.as_deref(), Some(value) if value.starts_with("still_present:"));
        Ok(self.conn.execute(&format!(
            "UPDATE findings SET fix_pending_effect = ?6 WHERE {eligibility}
             AND fix_pending_effect IS ?5 AND fix_pending_effect IS NOT ?6 AND (NOT ?7 OR fix_notified = 0)"
        ), params![repo, pr, owner, oid(fingerprint, "fingerprint")?, expected, next, needs_notification])? == 1)
    }

    /// Fence resumed effects before dispatch; a successor may adopt an existing
    /// pending value without rewriting it. Recheck at the VCS write boundary.
    pub fn owns_fixcheck_effect(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
        effect: PendingEffect<'_>,
    ) -> Result<bool, TransactionError> {
        if !matches!(lease.kind, LeaseKind::Feedback) {
            return Ok(false);
        }
        let (repo, pr, owner) = lease.key()?;
        let eligibility = EFFECT_ELIGIBILITY;
        Ok(self.conn.query_row(
            &format!("SELECT EXISTS (SELECT 1 FROM findings WHERE {eligibility} AND fix_pending_effect = ?5)"),
            params![repo, pr, owner, oid(fingerprint, "fingerprint")?, effect.encode()?],
            |row| row.get(0),
        )?)
    }

    /// Only call after VCS success or re-observing its effect. Completing the
    /// same pending value twice never increments the outcome revision twice.
    pub fn complete_fixcheck_effect(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
        effect: PendingEffect<'_>,
    ) -> Result<bool, TransactionError> {
        Ok(self
            .complete_fixcheck_revision(lease, fingerprint, effect)?
            .is_some())
    }

    /// The exact revision committed by the guarded effect, not a later read that
    /// may observe somebody else's disposition.
    pub(crate) fn complete_fixcheck_revision(
        &self,
        lease: PullLease<'_>,
        fingerprint: &str,
        effect: PendingEffect<'_>,
    ) -> Result<Option<i64>, TransactionError> {
        if !matches!(lease.kind, LeaseKind::Feedback) {
            return Ok(None);
        }
        let (repo, pr, owner) = lease.key()?;
        let eligibility = EFFECT_ELIGIBILITY;
        let update = match effect {
            PendingEffect::FixedResolve(_) => {
                "outcome = 'fixed', outcome_source = NULL, outcome_at = ?6, outcome_revision = outcome_revision + 1, outcome_action_id = NULL"
            }
            PendingEffect::StillPresentReply(_) => "fix_notified = 1",
            PendingEffect::FixedReply(_) => {
                return Err(TransactionError::Invalid(
                    "fixed reply must transition to resolve".into(),
                ));
            }
        };
        let mut sql = format!(
            "UPDATE findings SET {update}, fix_pending_effect = NULL WHERE {eligibility} AND fix_pending_effect = ?5"
        );
        let effect = effect.encode()?;
        let fingerprint = oid(fingerprint, "fingerprint")?;
        let fixed = effect.starts_with("fixed:");
        if !fixed {
            sql.push_str(" AND fix_notified = 0");
        }
        sql.push_str(" RETURNING outcome_revision");
        let mut statement = self.conn.prepare(&sql)?;
        let mut rows = if fixed {
            statement.query(params![repo, pr, owner, fingerprint, effect, stamp(None)?])?
        } else {
            statement.query(params![repo, pr, owner, fingerprint, effect])?
        };
        let revision = rows.next()?.map(|row| row.get(0)).transpose()?;
        // The update commits when the statement finishes, so step past the row
        // instead of dropping the cursor and losing a commit error.
        while rows.next()?.is_some() {}
        Ok(revision)
    }
}

// Only the separate feedback claim authorizes effects; a review lease
// merely serializes reviews.
const EFFECT_ELIGIBILITY: &str =
    "repo = ?1 AND pr = ?2 AND fingerprint = ?4 AND comment_id IS NOT NULL
    AND (outcome IS NULL OR outcome IN ('open', 'question'))
    AND EXISTS (SELECT 1 FROM feedback_claims WHERE repo = ?1 AND pr = ?2 AND owner = ?3)
    AND NOT EXISTS (SELECT 1 FROM tui_actions WHERE repo = ?1 AND pr = ?2 AND fingerprint = ?4
                    AND phase IN ('prepared', 'undoing'))";
