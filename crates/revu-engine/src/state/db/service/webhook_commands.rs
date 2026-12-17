use rusqlite::{OptionalExtension, TransactionBehavior, params};

use super::{CommandKey, PollClaim, earlier};
use crate::state::{
    StateDb,
    db::transactions::{TransactionError, stamp},
};

#[derive(Clone, Copy)]
pub struct WebhookCommandFence<'a> {
    pub delivery: &'a str,
    pub owner: &'a str,
    pub generation: i64,
}

// All transitions are bound to the exact worker and generation, not just the comment.
const WORK: &str =
    "w.delivery_id=?1 AND w.worker_owner=?2 AND w.claim_generation=?3 AND w.claim_lane='execution'
    AND w.status='running' AND w.acknowledged_at IS NOT NULL AND w.retirement_reason IS NULL
    AND EXISTS (SELECT 1 FROM service_leases l WHERE l.name='webhook-worker' AND l.owner=?2
        AND julianday(l.renewed_at)>julianday(?5,'-10 minutes'))";
const BOUND: &str =
    "c.webhook_delivery_id=?1 AND c.webhook_claim_generation=?3 AND c.claim_token=?4
    AND c.status='claimed' AND c.execution_lane='webhook' AND c.retirement_reason IS NULL";

impl StateDb {
    pub fn bind_webhook_command(
        &mut self,
        fence: WebhookCommandFence<'_>,
        claim: PollClaim<'_>,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (repo, pr, id) = claim.key.checked()?;
        let at = stamp(Some(at))?;
        let created = stamp(Some(claim.created_at))?;
        let (digest, question, question_error) = claim.checked_payload()?;
        let head = super::super::transactions::sha(claim.head)?;
        let actor = super::super::transactions::provider_id(claim.actor, "actor")?;
        super::super::transactions::provider_id(claim.token, "claim token")?;
        if head.len() != 40 {
            return Err(TransactionError::Invalid("invalid command receipt".into()));
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !tx.query_row(&format!("SELECT EXISTS(SELECT 1 FROM webhook_deliveries w WHERE {WORK} AND w.command_claim_token IS NULL
            AND w.dispatched_at IS NULL AND w.repo=?6 AND w.pr=?7 AND w.comment_id=?8 AND w.command=?9 AND lower(w.actor)=lower(?10))"),
            params![fence.delivery,fence.owner,fence.generation,claim.token,at,repo,pr,id,claim.command.command.as_str(),actor], |r| r.get::<_,bool>(0))? { return Ok(false); }
        tx.execute(
            "INSERT INTO prs(repo,number,updated_at) VALUES (?1,?2,?3) ON CONFLICT DO NOTHING",
            params![repo, pr, at],
        )?;
        if tx.execute("INSERT INTO pr_commands(repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status,claim_token,claimed_at,execution_lane,webhook_delivery_id,webhook_claim_generation,question,question_error)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'claimed',?10,?9,'webhook',?11,?12,?13,?14) ON CONFLICT DO NOTHING",
            params![repo,pr,id,claim.command.command.as_str(),actor,head,digest,created,at,claim.token,fence.delivery,fence.generation,question,question_error])? != 1 { return Ok(false); }
        tx.execute(
            "UPDATE webhook_deliveries SET command_claim_token=?2 WHERE delivery_id=?1",
            params![fence.delivery, claim.token],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn owns_webhook_command(
        &self,
        fence: WebhookCommandFence<'_>,
        token: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        Ok(self.conn.query_row(&format!("SELECT EXISTS(SELECT 1 FROM webhook_deliveries w JOIN pr_commands c
            ON c.repo=w.repo AND c.pr=w.pr AND c.comment_id=w.comment_id WHERE {WORK} AND {BOUND} AND w.command_claim_token=?4)"),
            params![fence.delivery,fence.owner,fence.generation,token,at], |r| r.get(0))?)
    }

    pub fn dispatch_webhook_command(
        &mut self,
        fence: WebhookCommandFence<'_>,
        token: &str,
        head: Option<&str>,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let at = stamp(Some(at))?;
        let deadline = earlier(&at, chrono::Duration::days(1))?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let work = tx.query_row(&format!("SELECT w.repo,w.pr,w.comment_id,w.command,w.dispatched_at,w.created_at,
            COALESCE(w.spend_blocked_by,c.spend_blocked_by) FROM webhook_deliveries w JOIN pr_commands c
            ON c.repo=w.repo AND c.pr=w.pr AND c.comment_id=w.comment_id WHERE {WORK} AND {BOUND} AND w.command_claim_token=?4"),
            params![fence.delivery,fence.owner,fence.generation,token,at], |r| Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,String>(5)?,r.get::<_,Option<String>>(6)?))).optional()?;
        let Some((repo, pr, id, command, dispatched, created, blocker)) = work else {
            return Ok(false);
        };
        if dispatched.is_some() {
            return Ok(true);
        }
        if created <= deadline || blocker.is_some() {
            return Ok(false);
        }
        let review = matches!(command.as_str(), "review" | "ultrareview");
        if (review || command == "question")
            && !head.is_some_and(|head| {
                head.len() == 40 && super::super::transactions::oid(head, "prepared head").is_ok()
            })
        {
            return Ok(false);
        }
        tx.execute(
            "UPDATE webhook_deliveries SET dispatched_at=?2,updated_at=?2 WHERE delivery_id=?1",
            params![fence.delivery, at],
        )?;
        tx.execute("UPDATE pr_commands SET dispatched_at=?4,updated_at=?4,target_head=CASE WHEN command='question' THEN ?5 ELSE target_head END WHERE repo=?1 AND pr=?2 AND comment_id=?3",params![repo,pr,id,at,head])?;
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

    pub fn finish_webhook_command(
        &self,
        fence: WebhookCommandFence<'_>,
        token: &str,
        result: &crate::feedback::command_host::CommandResult,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let at = stamp(Some(at))?;
        if result.reply.len() > 60_000 || (result.posted && result.run_id.is_none()) {
            return Err(TransactionError::Invalid("invalid command reply".into()));
        }
        Ok(self.conn.execute(&format!("UPDATE pr_commands AS c SET status=?6,reply=?7,result=?7,run_id=?8,
            reply_kind=CASE WHEN ?9 THEN 'review' ELSE 'text' END, claim_token=NULL,claimed_at=NULL,updated_at=?5,
            delivery_started_at=COALESCE(delivery_started_at,?5) WHERE {BOUND} AND EXISTS (SELECT 1 FROM webhook_deliveries w
            WHERE {WORK} AND w.command_claim_token=?4 AND w.repo=c.repo AND w.pr=c.pr AND w.comment_id=c.comment_id)"),
            params![fence.delivery,fence.owner,fence.generation,token,at,result.status.as_str(),result.reply,result.run_id,result.posted])?==1)
    }

    pub fn webhook_spend_blocker(
        &self,
        key: CommandKey<'_>,
        delivery: &str,
    ) -> Result<Option<String>, TransactionError> {
        let (repo, pr, id) = key.checked()?;
        Ok(self.conn.query_row("SELECT spend_blocked_by FROM webhook_deliveries WHERE delivery_id=?1 AND repo=?2 AND pr=?3 AND comment_id=?4", params![delivery,repo,pr,id],|r|r.get(0)).optional()?.flatten())
    }

    /// Only the exact execution binding may settle an interrupted callback; it cannot rerun a dispatched command.
    pub fn settle_webhook_callbacks(
        &mut self,
        owner: &str,
        dead_owner: bool,
        at: &str,
    ) -> Result<(), TransactionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let comparator = if dead_owner {
            "w.worker_owner IS NOT ?1 AND EXISTS (SELECT 1 FROM service_leases WHERE name='webhook-worker' AND owner=?1)"
        } else {
            "w.worker_owner=?1"
        };
        let matches = format!("EXISTS (SELECT 1 FROM webhook_deliveries w WHERE {comparator} AND w.status='running' AND w.retirement_reason IS NULL
            AND w.delivery_id=c.webhook_delivery_id AND w.claim_generation=c.webhook_claim_generation AND w.claim_lane='execution' AND w.command_claim_token=c.claim_token)");
        tx.execute(&format!("DELETE FROM pr_commands AS c WHERE execution_lane='webhook' AND status='claimed' AND dispatched_at IS NULL AND {matches}"),[owner])?;
        let message = "Interrupted by shutdown; comment `@revu review` again.";
        tx.execute(&format!("UPDATE pr_commands AS c SET status='failed',reply=?3,result=?3,reply_kind='text',claim_token=NULL,claimed_at=NULL,
            updated_at=?2,delivery_started_at=COALESCE(delivery_started_at,?2) WHERE execution_lane='webhook' AND status='claimed' AND dispatched_at IS NOT NULL AND {matches}"),params![owner,at,message])?;
        tx.execute(&format!("UPDATE webhook_deliveries AS w SET status='deferred',worker_owner=NULL,command_claim_token=NULL,updated_at=?2,
            retry_phase=CASE WHEN dispatched_at IS NOT NULL THEN 'cleanup' ELSE COALESCE(retry_phase,CASE WHEN acknowledged_at IS NULL THEN 'authorization' ELSE 'execution' END) END,
            next_attempt_at=NULL WHERE status='running' AND retirement_reason IS NULL AND {comparator}"),params![owner,at])?;
        tx.commit()?;
        Ok(())
    }

    pub fn settle_webhook_callback(
        &mut self,
        fence: WebhookCommandFence<'_>,
        token: &str,
        at: &str,
    ) -> Result<(), TransactionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let matches = format!(
            "{BOUND} AND EXISTS (SELECT 1 FROM webhook_deliveries w WHERE {WORK} AND w.command_claim_token=?4)"
        );
        tx.execute(
            &format!("DELETE FROM pr_commands AS c WHERE dispatched_at IS NULL AND {matches}"),
            params![fence.delivery, fence.owner, fence.generation, token, at],
        )?;
        tx.execute(&format!("UPDATE pr_commands AS c SET status='failed',reply='Interrupted by shutdown; comment `@revu review` again.',
            reply_kind='text',claim_token=NULL,claimed_at=NULL,updated_at=?5,delivery_started_at=COALESCE(delivery_started_at,?5)
            WHERE dispatched_at IS NOT NULL AND {matches}"),params![fence.delivery,fence.owner,fence.generation,token,at])?;
        tx.execute(&format!("UPDATE webhook_deliveries AS w SET command_claim_token=NULL WHERE {WORK} AND w.command_claim_token=?4"),params![fence.delivery,fence.owner,fence.generation,token,at])?;
        tx.commit()?;
        Ok(())
    }
}
