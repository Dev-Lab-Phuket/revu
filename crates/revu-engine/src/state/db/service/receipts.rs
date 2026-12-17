use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::feedback::commands::{
    COMMAND_QUESTION_BYTE_LIMIT, COMMAND_QUESTION_MAX, ParsedCommand, RevuCommand,
};
use revu_core::control::js_whitespace;

use super::super::{
    StateDb,
    transactions::{TransactionError, pr_number, provider_id, repo, sha, stamp},
};
use super::{LEASE_STALE, earlier};

#[derive(Clone, Copy)]
pub struct CommandKey<'a> {
    pub repo: &'a str,
    pub pr: i64,
    pub comment_id: &'a str,
}

impl CommandKey<'_> {
    pub(super) fn checked(self) -> Result<(String, i64, String), TransactionError> {
        Ok((
            repo(self.repo)?,
            pr_number(self.pr)?,
            provider_id(self.comment_id, "comment_id")?.into(),
        ))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct CommandReceipt {
    pub command: String,
    pub status: String,
    pub body_digest: String,
    pub target_head: String,
    pub dispatched_at: Option<String>,
    pub question: Option<String>,
    pub question_error: Option<String>,
    pub reply: Option<String>,
    pub reply_kind: Option<String>,
    pub reply_attempted_at: Option<String>,
    pub reply_posted_at: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TerminalCommandStatus {
    Completed,
    Refused,
    Failed,
}

pub struct PollClaim<'a> {
    pub key: CommandKey<'a>,
    pub command: &'a ParsedCommand<'a>,
    pub actor: &'a str,
    pub head: &'a str,
    pub created_at: &'a str,
    pub token: &'a str,
}

type CheckedPayload<'a> = (&'a str, Option<&'a str>, Option<&'static str>);

impl PollClaim<'_> {
    pub(super) fn checked_payload(&self) -> Result<CheckedPayload<'_>, TransactionError> {
        let digest = &self.command.digest;
        let (question, error) = match self.command.question {
            None => (None, None),
            Some(Ok(text))
                if !text.is_empty()
                    && text == text.trim_matches(js_whitespace)
                    && text.len() <= COMMAND_QUESTION_BYTE_LIMIT
                    && text.chars().count() <= COMMAND_QUESTION_MAX =>
            {
                (Some(text), None)
            }
            Some(Err(error)) => (None, Some(error.as_str())),
            _ => return Err(TransactionError::Invalid("invalid command question".into())),
        };
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            || (self.command.command != RevuCommand::Question
                && (question.is_some() || error.is_some()))
        {
            return Err(TransactionError::Invalid("invalid command receipt".into()));
        }
        Ok((digest, question, error))
    }
}

fn conflicting_webhook(at: &str) -> String {
    format!("EXISTS (SELECT 1 FROM webhook_deliveries w WHERE w.repo=?1 AND w.pr=?2 AND w.comment_id=?3
        AND (w.retirement_reason IS NOT NULL OR (w.status IN ('pending_ack','queued','running','deferred') AND NOT (
        w.status IN ('queued','deferred') AND w.worker_owner IS NULL AND w.dispatched_at IS NULL AND w.acknowledged_at IS NOT NULL
        AND COALESCE(w.retry_phase IN ('execution','metadata'),0) AND (w.next_attempt_at IS NULL OR w.next_attempt_at<={at})))))")
}

impl TerminalCommandStatus {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Refused => "refused",
            Self::Failed => "failed",
        }
    }
}

impl StateDb {
    pub fn command_receipt(
        &self,
        key: CommandKey<'_>,
    ) -> Result<Option<CommandReceipt>, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        Ok(self.conn.query_row(
            "SELECT command,status,body_digest,target_head,dispatched_at,question,question_error,reply,reply_posted_at,reply_kind,reply_attempted_at
             FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3", params![repo,pr,id], |row| {
                Ok(CommandReceipt { command: row.get(0)?, status: row.get(1)?, body_digest: row.get(2)?, target_head: row.get(3)?, dispatched_at: row.get(4)?, question: row.get(5)?, question_error: row.get(6)?, reply: row.get(7)?, reply_posted_at: row.get(8)?, reply_kind: row.get(9)?, reply_attempted_at: row.get(10)? })
            }).optional()?)
    }

    /// Receipt-only poll claim. Until webhook delegation is implemented, active
    /// webhook records fail closed rather than issuing a second executable claim.
    pub fn claim_poll_command(
        &mut self,
        claim: PollClaim<'_>,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = claim.key.checked()?;
        let head = sha(claim.head)?;
        let (digest, question, error) = claim.checked_payload()?;
        if head.len() != 40 {
            return Err(TransactionError::Invalid("invalid command receipt".into()));
        }
        let at = stamp(Some(at))?;
        let created = stamp(Some(claim.created_at))?;
        let actor = provider_id(claim.actor, "actor")?;
        let token = provider_id(claim.token, "claim token")?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.query_row(
            &format!("SELECT {}", conflicting_webhook("?4")),
            params![repo, pr, id, at],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO prs(repo,number,updated_at) VALUES (?1,?2,?3) ON CONFLICT DO NOTHING",
            params![repo, pr, at],
        )?;
        let changed = tx.execute(
            "INSERT INTO pr_commands (repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status,claim_token,claimed_at,execution_lane,question,question_error)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'claimed',?10,?9,'poll',?11,?12)
             ON CONFLICT(repo,pr,comment_id) DO NOTHING",
            params![repo,pr,id,claim.command.command.as_str(),actor,head,digest,created,at,token,question,error])?;
        tx.commit()?;
        Ok(changed == 1)
    }

    // Before dispatch, an active webhook takes precedence. Once dispatched,
    // the still-owned poll receipt must be allowed to finish its work.
    pub fn renew_poll_command(
        &self,
        key: CommandKey<'_>,
        token: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        let conflicting_webhook = conflicting_webhook("?5");
        Ok(self.conn.execute(&format!(
            "UPDATE pr_commands SET claimed_at=?5,updated_at=?5 WHERE repo=?1 AND pr=?2 AND comment_id=?3
             AND claim_token=?4 AND execution_lane='poll' AND status='claimed' AND retirement_reason IS NULL
             AND stuck_at IS NULL AND claimed_at>=?6 AND claimed_at<=?5
             AND (dispatched_at IS NOT NULL OR NOT {conflicting_webhook})"), params![repo,pr,id,token,at,cutoff])? == 1)
    }

    /// Atomically admit a poll-only dispatch and persist its prepared review head.
    /// `budget_open` must come from the caller's live admission check.
    pub fn dispatch_poll_command(
        &mut self,
        key: CommandKey<'_>,
        token: &str,
        at: &str,
        prepared_head: Option<&str>,
        budget_open: bool,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        let deadline = earlier(&at, chrono::Duration::days(1))?;
        let conflicting_webhook = conflicting_webhook("?6");
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = tx
            .query_row(
                &format!(
            "SELECT command,dispatched_at FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3
             AND claim_token=?4 AND claimed_at>=?5 AND claimed_at<=?6 AND status='claimed'
             AND execution_lane='poll' AND retirement_reason IS NULL AND stuck_at IS NULL
             AND (dispatched_at IS NOT NULL OR (spend_blocked_by IS NULL AND NOT {conflicting_webhook}))"),
                params![repo, pr, id, token, cutoff, at],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()?;
        let Some((command, dispatched)) = current else {
            return Ok(false);
        };
        let review = matches!(command.as_str(), "review" | "ultrareview");
        if !budget_open
            && matches!(
                command.as_str(),
                "review" | "ultrareview" | "question" | "fix"
            )
        {
            return Ok(false);
        }
        if dispatched.is_some() {
            return Ok(true);
        }
        let head = prepared_head.map(sha).transpose()?;
        if (review || command == "question") && !head.as_ref().is_some_and(|head| head.len() == 40)
        {
            return Err(TransactionError::Invalid(
                "command prepared head unavailable".into(),
            ));
        }
        if tx.execute("UPDATE pr_commands SET dispatched_at=?4, target_head=CASE WHEN command='question' THEN ?5 ELSE target_head END
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND created_at>?6", params![repo,pr,id,at,head,deadline])? != 1 {
            return Ok(false);
        }
        tx.execute("UPDATE webhook_deliveries SET status='superseded',next_attempt_at=NULL,dispatched_at=?4,command_claim_token=?5,updated_at=?4
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND status IN ('queued','deferred') AND worker_owner IS NULL
            AND acknowledged_at IS NOT NULL AND retry_phase IN ('execution','metadata') AND dispatched_at IS NULL AND retirement_reason IS NULL
            AND (next_attempt_at IS NULL OR next_attempt_at<=?4)",params![repo,pr,id,at,token])?;
        if review {
            tx.execute(
                "UPDATE prs SET last_attempted_sha=?3 WHERE repo=?1 AND number=?2",
                params![repo, pr, head],
            )?;
            super::commit_review_spend(&tx, &repo, pr, &id)?;
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn finish_poll_command(
        &self,
        key: CommandKey<'_>,
        token: &str,
        status: TerminalCommandStatus,
        reply: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        self.finish_poll_command_with_review(key, token, status, reply, None, false, at)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn finish_poll_command_with_review(
        &self,
        key: CommandKey<'_>,
        token: &str,
        status: TerminalCommandStatus,
        reply: &str,
        run_id: Option<&str>,
        posted: bool,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        if reply.len() > 60_000 || (posted && run_id.is_none()) {
            return Err(TransactionError::Invalid("invalid command reply".into()));
        }
        let status = status.as_str();
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        let conflicting_webhook = conflicting_webhook("?7");
        Ok(self.conn.execute(&format!("UPDATE pr_commands SET status=?5,reply=?6,
            reply_kind=CASE WHEN ?10 THEN 'review' ELSE 'text' END,run_id=?9,result=?6,
            claim_token=NULL,claimed_at=NULL,delivery_started_at=COALESCE(delivery_started_at,?7),updated_at=?7
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND claim_token=?4 AND status='claimed'
            AND execution_lane='poll' AND retirement_reason IS NULL AND stuck_at IS NULL
            AND claimed_at>=?8 AND claimed_at<=?7
            AND (dispatched_at IS NOT NULL OR NOT {conflicting_webhook})"
        ), params![repo,pr,id,token,status,reply,at,cutoff,run_id,posted])? == 1)
    }

    pub fn set_command_ignored(
        &self,
        key: CommandKey<'_>,
        token: &str,
        ignored: bool,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        Ok(self.conn.execute("UPDATE prs SET ignored_at=?5,updated_at=?6 WHERE repo=?1 AND number=?2
            AND EXISTS (SELECT 1 FROM pr_commands c WHERE c.repo=?1 AND c.pr=?2 AND c.comment_id=?3
            AND c.claim_token=?4 AND c.status='claimed' AND c.retirement_reason IS NULL
            AND (c.execution_lane='poll' OR EXISTS (SELECT 1 FROM webhook_deliveries w JOIN service_leases l
                ON l.name='webhook-worker' AND l.owner=w.worker_owner WHERE w.delivery_id=c.webhook_delivery_id
                AND w.claim_generation=c.webhook_claim_generation AND w.command_claim_token=?4 AND w.status='running' AND w.retirement_reason IS NULL)))",
            params![repo, pr, id, token, ignored.then_some(&at), at])? == 1)
    }

    pub fn record_command_fix(
        &self,
        key: CommandKey<'_>,
        token: &str,
        receipt: &crate::fix::publish::FixReceipt,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        if !crate::fix::identity::safe_git_branch(&receipt.branch, 120)
            || receipt.commit_sha.len() != 40
        {
            return Err(TransactionError::Invalid(
                "invalid fix publication receipt".into(),
            ));
        }
        let commit = super::super::transactions::oid(&receipt.commit_sha, "fix_commit")?;
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.execute("UPDATE pr_commands SET fix_branch=?5,fix_commit=?6,updated_at=?7
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND claim_token=?4 AND status='claimed'
            AND command='fix' AND execution_lane='poll' AND dispatched_at IS NOT NULL AND retirement_reason IS NULL
            AND claimed_at>=?8 AND claimed_at<=?7 AND ((fix_branch IS NULL AND fix_commit IS NULL) OR (fix_branch=?5 AND fix_commit=?6))",
            params![repo,pr,id,token,receipt.branch,commit,at,cutoff])? == 1)
    }

    pub fn record_command_fix_cost(
        &self,
        key: CommandKey<'_>,
        cost: f64,
        at: &str,
    ) -> Result<bool, TransactionError> {
        if !cost.is_finite() || cost < 0.0 {
            return Err(TransactionError::Invalid("invalid command cost".into()));
        }
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        Ok(self.conn.execute(
            "UPDATE pr_commands SET cost_usd=?4,cost_at=?5,updated_at=?5
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND command='fix' AND cost_usd IS NULL",
            params![repo, pr, id, cost, at],
        )? == 1)
    }

    pub fn claim_automatic_review_attempt(
        &self,
        key: (&str, i64),
        head: &str,
        lease_name: &str,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let repo = repo(key.0)?;
        let pr = pr_number(key.1)?;
        let head = sha(head)?;
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.execute("INSERT INTO prs(repo,number,last_attempted_sha,updated_at)
            SELECT ?1,?2,?3,?4 WHERE EXISTS (SELECT 1 FROM service_leases WHERE name=?5 AND owner=?6 AND renewed_at>?7)
            ON CONFLICT(repo,number) DO UPDATE SET last_attempted_sha=excluded.last_attempted_sha,updated_at=excluded.updated_at
            WHERE prs.last_attempted_sha IS NOT excluded.last_attempted_sha",params![repo,pr,head,at,lease_name,owner,cutoff])?==1)
    }

    pub fn list_command_prs(&self) -> Result<Vec<(String, i64)>, TransactionError> {
        let mut query = self
            .conn
            .prepare("SELECT DISTINCT repo,pr FROM pr_commands ORDER BY repo,pr")?;
        Ok(query
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?)
    }
}
