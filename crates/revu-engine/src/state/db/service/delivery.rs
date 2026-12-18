use super::super::{
    StateDb,
    transactions::{TransactionError, provider_id, stamp},
};
use super::{CommandKey, LEASE_STALE, earlier};
use crate::feedback::command_delivery::command_delivery_delay;
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

pub struct DueCommand {
    pub id: String,
    pub attempted_at: Option<String>,
}

const TERMINAL: &str = "status IN ('completed','refused','failed') AND claim_token IS NULL AND retirement_reason IS NULL";

impl StateDb {
    /// Terminal work can originate from polling, with no webhook row at all.
    pub fn due_terminal_command_prs(
        &self,
        at: &str,
    ) -> Result<Vec<(String, i64)>, TransactionError> {
        let at = stamp(Some(at))?;
        let stale = earlier(&at, LEASE_STALE)?;
        let mut query = self.conn.prepare(&format!("SELECT DISTINCT c.repo,c.pr FROM pr_commands c
            WHERE {TERMINAL} AND c.acked_at IS NULL
            AND (c.delivery_owner IS NULL OR c.delivery_claimed_at IS NULL OR c.delivery_claimed_at<?2)
            AND ((c.stuck_at IS NULL AND (c.next_delivery_at IS NULL OR c.next_delivery_at<=?1))
            OR EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=c.repo AND r.pr=c.pr
              AND r.comment_id=c.comment_id AND r.content='eyes' AND r.removed_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM command_effects e WHERE e.repo=r.repo AND e.pr=r.pr
                AND e.comment_id=r.comment_id AND e.effect=CASE WHEN c.reply_posted_at IS NULL AND r.added_at IS NULL THEN 'eyes-add' ELSE 'eyes-delete' END
                AND (e.stuck_at IS NOT NULL OR e.next_at>?1)))) ORDER BY c.repo,c.pr"))?;
        Ok(query
            .query_map(params![at, stale], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?)
    }

    pub fn due_terminal_commands(
        &self,
        repository: &str,
        pr: i64,
        at: &str,
    ) -> Result<Vec<DueCommand>, TransactionError> {
        let at = stamp(Some(at))?;
        let stale = earlier(&at, LEASE_STALE)?;
        let repo = super::super::transactions::repo(repository)?;
        let mut query = self.conn.prepare(&format!("SELECT comment_id, CASE WHEN reply_posted_at IS NULL AND COALESCE(reply_kind,'text')='text' THEN reply_attempted_at END FROM pr_commands c WHERE repo=?1 AND pr=?2 AND {TERMINAL}
            AND acked_at IS NULL AND (delivery_owner IS NULL OR delivery_claimed_at IS NULL OR delivery_claimed_at<?4)
            AND ((stuck_at IS NULL AND (next_delivery_at IS NULL OR next_delivery_at<=?3)) OR EXISTS
              (SELECT 1 FROM pr_command_reactions r WHERE r.repo=c.repo AND r.pr=c.pr AND r.comment_id=c.comment_id AND r.content='eyes' AND r.removed_at IS NULL))
            ORDER BY updated_at LIMIT 100"))?;
        Ok(query
            .query_map(params![repo, pr, at, stale], |r| {
                Ok(DueCommand {
                    id: r.get(0)?,
                    attempted_at: r.get(1)?,
                })
            })?
            .collect::<Result<_, _>>()?)
    }

    pub fn claim_command_delivery(
        &self,
        key: CommandKey<'_>,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let stale = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.execute(
            &format!(
                "UPDATE pr_commands SET delivery_owner=?4,delivery_claimed_at=?5,
            delivery_started_at=COALESCE(delivery_started_at,reply_attempted_at,updated_at)
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND {TERMINAL}
            AND (delivery_owner IS NULL OR delivery_claimed_at IS NULL OR delivery_claimed_at<?6)"
            ),
            params![
                repo,
                pr,
                id,
                provider_id(owner, "delivery owner")?,
                at,
                stale
            ],
        )? == 1)
    }

    pub fn confirm_command_review(
        &self,
        key: CommandKey<'_>,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let stale = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.execute(&format!("UPDATE pr_commands SET reply_posted_at=?5,updated_at=?5 WHERE repo=?1 AND pr=?2 AND comment_id=?3
            AND delivery_owner=?4 AND delivery_claimed_at>=?6 AND reply_posted_at IS NULL AND reply_kind='review' AND {TERMINAL}"),params![repo,pr,id,owner,at,stale])?==1)
    }

    pub fn owns_command_delivery(
        &self,
        key: CommandKey<'_>,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let stale = earlier(&stamp(Some(at))?, LEASE_STALE)?;
        Ok(self.conn.query_row(&format!("SELECT EXISTS(SELECT 1 FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND delivery_owner=?4 AND delivery_claimed_at>=?5 AND {TERMINAL})"),params![repo,pr,id,owner,stale],|r|r.get(0))?)
    }

    pub fn release_command_delivery(
        &self,
        key: CommandKey<'_>,
        owner: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        Ok(self.conn.execute(
            "UPDATE pr_commands SET delivery_owner=NULL,delivery_claimed_at=NULL
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND delivery_owner=?4",
            params![repo, pr, id, owner],
        )? == 1)
    }

    /// Records a write intent before crossing the external boundary. Returns
    /// false during backoff, after expiry, or if the caller no longer owns it.
    pub fn begin_command_reply(
        &mut self,
        key: CommandKey<'_>,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let stale = earlier(&at, LEASE_STALE)?;
        let window = earlier(&at, Duration::days(1))?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let attempts = tx.query_row(&format!("SELECT delivery_attempts FROM pr_commands
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND delivery_owner=?4 AND delivery_claimed_at>=?5
            AND delivery_claimed_at<=?6 AND {TERMINAL} AND reply IS NOT NULL AND reply_posted_at IS NULL
            AND stuck_at IS NULL AND COALESCE(reply_kind,'text')='text' AND delivery_started_at>?7
            AND (next_delivery_at IS NULL OR next_delivery_at<=?6)"),
            params![repo,pr,id,owner,stale,at,window], |r| r.get::<_,u32>(0)).optional()?;
        let Some(attempts) = attempts.and_then(|n| n.checked_add(1)) else {
            return Ok(false);
        };
        let delay =
            Duration::from_std(command_delivery_delay(attempts)).expect("bounded retry delay");
        let due = DateTime::parse_from_rfc3339(&at)
            .ok()
            .and_then(|t| t.checked_add_signed(delay))
            .ok_or_else(|| TransactionError::Invalid("invalid retry clock".into()))?
            .with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        tx.execute(
            "UPDATE pr_commands SET reply_kind='text',reply_attempted_at=?4,delivery_attempts=?5,
            next_delivery_at=?6,updated_at=?4 WHERE repo=?1 AND pr=?2 AND comment_id=?3",
            params![repo, pr, id, at, attempts, due],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Also applies when a remote marker is found after the retry window.
    pub fn confirm_command_reply(
        &self,
        key: CommandKey<'_>,
        owner: &str,
        reply_id: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let stale = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.execute(&format!("UPDATE pr_commands SET reply_kind='text',reply_comment_id=?5,
            reply_posted_at=?6,next_delivery_at=NULL,delivery_error=NULL,stuck_at=NULL,updated_at=?6
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND delivery_owner=?4 AND delivery_claimed_at>=?7
            AND delivery_claimed_at<=?6 AND {TERMINAL} AND reply_posted_at IS NULL
            AND reply_attempted_at IS NOT NULL AND reply IS NOT NULL AND COALESCE(reply_kind,'text')='text'"),
            params![repo,pr,id,owner,provider_id(reply_id,"reply_comment_id")?,at,stale])? == 1)
    }

    pub fn fail_command_reply(
        &self,
        key: CommandKey<'_>,
        owner: &str,
        error: &str,
        permanent: bool,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let stale = earlier(&at, LEASE_STALE)?;
        let window = earlier(&at, Duration::days(1))?;
        let error: String = error
            .chars()
            .scan(0, |units, ch| {
                *units += ch.len_utf16();
                (*units <= 2000).then_some(ch)
            })
            .collect();
        Ok(self.conn.execute(&format!("UPDATE pr_commands SET delivery_error=?5,updated_at=?6,
            stuck_at=CASE WHEN ?7 OR delivery_started_at<=?8 THEN COALESCE(stuck_at,?6) ELSE stuck_at END,
            next_delivery_at=CASE WHEN stuck_at IS NOT NULL OR ?7 OR delivery_started_at<=?8 THEN NULL ELSE next_delivery_at END
            WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND delivery_owner=?4 AND delivery_claimed_at>=?9
            AND delivery_claimed_at<=?6 AND {TERMINAL} AND reply_posted_at IS NULL"),
            params![repo,pr,id,owner,error,at,permanent,window,stale])? == 1)
    }
}
