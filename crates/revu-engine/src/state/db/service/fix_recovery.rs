use rusqlite::{OptionalExtension, TransactionBehavior, params};

use super::{CommandKey, LEASE_STALE, TerminalCommandStatus, earlier};
use crate::{
    fix::publish::FixReceipt,
    state::{
        StateDb,
        db::transactions::{TransactionError, pr_number, repo, stamp},
    },
};

pub struct PreparedFix {
    pub comment_id: String,
    pub token: String,
    pub head: String,
    pub claimed_at: String,
    pub publication: FixReceipt,
}

const RECEIPT: &str =
    "c.repo=?1 AND c.pr=?2 AND c.comment_id=?3 AND c.claim_token=?4 AND c.status='claimed'
    AND c.command='fix' AND c.execution_lane='poll' AND c.dispatched_at IS NOT NULL
    AND c.retirement_reason IS NULL AND c.fix_branch=?5 AND c.fix_commit=?6";
const EFFECT: &str =
    "EXISTS(SELECT 1 FROM command_effect_leases l WHERE l.repo=?1 AND l.pr=?2 AND l.comment_id=?3
    AND l.owner=?7 AND julianday(l.renewed_at)>=julianday(?8,'-10 minutes'))";

impl StateDb {
    pub fn stale_prepared_fixes(
        &self,
        repository: &str,
        pr: i64,
        at: &str,
    ) -> Result<Vec<PreparedFix>, TransactionError> {
        let repo = repo(repository)?;
        let pr = pr_number(pr)?;
        let cutoff = earlier(&stamp(Some(at))?, LEASE_STALE)?;
        let mut query = self.conn.prepare("SELECT comment_id,claim_token,target_head,claimed_at,fix_branch,fix_commit FROM pr_commands
            WHERE repo=?1 AND pr=?2 AND status='claimed' AND execution_lane='poll' AND command='fix'
            AND dispatched_at IS NOT NULL AND claimed_at<?3 AND retirement_reason IS NULL AND fix_branch IS NOT NULL AND fix_commit IS NOT NULL
            ORDER BY claimed_at LIMIT 100")?;
        Ok(query
            .query_map(params![repo, pr, cutoff], |r| {
                Ok(PreparedFix {
                    comment_id: r.get(0)?,
                    token: r.get(1)?,
                    head: r.get(2)?,
                    claimed_at: r.get(3)?,
                    publication: FixReceipt {
                        branch: r.get(4)?,
                        commit_sha: r.get(5)?,
                    },
                })
            })?
            .collect::<Result<_, _>>()?)
    }

    pub fn claim_fix_recovery(
        &mut self,
        key: CommandKey<'_>,
        fix: &PreparedFix,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let yes=tx.execute(&format!("INSERT INTO command_effect_leases(repo,pr,comment_id,owner,renewed_at)
            SELECT ?1,?2,?3,?7,?8 WHERE EXISTS(SELECT 1 FROM pr_commands c WHERE {RECEIPT} AND c.claimed_at<?9)
            ON CONFLICT(repo,pr,comment_id) DO UPDATE SET owner=excluded.owner,renewed_at=excluded.renewed_at
            WHERE command_effect_leases.renewed_at<?9"),params![repo,pr,id,fix.token,fix.publication.branch,fix.publication.commit_sha,owner,at,cutoff])?==1;
        tx.commit()?;
        Ok(yes)
    }

    pub fn owns_fix_recovery(
        &self,
        key: CommandKey<'_>,
        fix: &PreparedFix,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        Ok(self.conn.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM pr_commands c WHERE {RECEIPT} AND {EFFECT})"),
            params![
                repo,
                pr,
                id,
                fix.token,
                fix.publication.branch,
                fix.publication.commit_sha,
                owner,
                stamp(Some(at))?
            ],
            |r| r.get(0),
        )?)
    }

    pub fn prepare_fix_recovery(
        &self,
        key: CommandKey<'_>,
        fix: &PreparedFix,
        owner: &str,
        at: &str,
    ) -> Result<Option<bool>, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let deadline = earlier(&at, chrono::Duration::days(1))?;
        if fix.claimed_at <= deadline {
            return Ok(Some(false));
        }
        let attempts=self.conn.query_row(&format!("INSERT INTO command_effects(repo,pr,comment_id,effect,started_at,attempts,attempted_at)
            SELECT ?1,?2,?3,'fix-ref',?8,1,?8 WHERE EXISTS(SELECT 1 FROM pr_commands c WHERE {RECEIPT} AND {EFFECT})
            ON CONFLICT(repo,pr,comment_id,effect) DO UPDATE SET attempts=attempts+1,attempted_at=excluded.attempted_at
            WHERE stuck_at IS NULL AND (next_at IS NULL OR next_at<=?8) AND started_at>?9 RETURNING attempts"),
            params![repo,pr,id,fix.token,fix.publication.branch,fix.publication.commit_sha,owner,at,deadline],|r|r.get::<_,u32>(0)).optional()?;
        if attempts.is_some() {
            return Ok(Some(true));
        }
        let expired=self.conn.query_row("SELECT EXISTS(SELECT 1 FROM command_effects WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND effect='fix-ref' AND (stuck_at IS NOT NULL OR started_at<=?4))",params![repo,pr,id,deadline],|r|r.get::<_,bool>(0))?;
        Ok(expired.then_some(false))
    }

    pub fn defer_fix_recovery(
        &self,
        key: CommandKey<'_>,
        fix: &PreparedFix,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        Ok(self.conn.execute(&format!("UPDATE command_effects SET next_at=strftime('%Y-%m-%dT%H:%M:%fZ',?8,
            CASE attempts WHEN 1 THEN '+60 seconds' WHEN 2 THEN '+300 seconds' WHEN 3 THEN '+900 seconds' ELSE '+3600 seconds' END),
            error='Fix publication ref unavailable' WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND effect='fix-ref'
            AND EXISTS(SELECT 1 FROM pr_commands c WHERE {RECEIPT} AND {EFFECT})"),
            params![repo,pr,id,fix.token,fix.publication.branch,fix.publication.commit_sha,owner,at])?==1)
    }

    pub fn finish_fix_recovery(
        &mut self,
        key: CommandKey<'_>,
        fix: &PreparedFix,
        owner: &str,
        status: TerminalCommandStatus,
        reply: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        let at = stamp(Some(at))?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed=tx.execute(&format!("UPDATE pr_commands AS c SET status=?9,reply=?10,result=?10,reply_kind='text',claim_token=NULL,claimed_at=NULL,
            delivery_started_at=COALESCE(delivery_started_at,?8),updated_at=?8 WHERE {RECEIPT} AND {EFFECT}"),
            params![repo,pr,id,fix.token,fix.publication.branch,fix.publication.commit_sha,owner,at,status.as_str(),reply])?==1;
        if changed {
            tx.execute("DELETE FROM command_effects WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND effect='fix-ref'",params![repo,pr,id])?;
        }
        tx.commit()?;
        Ok(changed)
    }

    pub fn release_command_effects(
        &self,
        key: CommandKey<'_>,
        owner: &str,
    ) -> Result<(), TransactionError> {
        let (repo, pr, id) = key.checked()?;
        self.conn.execute("DELETE FROM command_effect_leases WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND owner=?4",params![repo,pr,id,owner])?;
        Ok(())
    }
}
