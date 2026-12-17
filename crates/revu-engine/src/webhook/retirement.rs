use rusqlite::{OptionalExtension, TransactionBehavior, params};

use super::worker::Context;
use super::{RepositoryIdentity, lifecycle::SERVICE_LEASE};
use crate::cli::poll::now;
use crate::{
    state::{StateDb, db::service::CommandKey},
    vcs::{Gh, PrRef, WriteOptions},
};

const SILENT: &str = "(EXISTS(SELECT 1 FROM webhook_deliveries w WHERE w.repo=r.repo AND w.pr=r.pr AND w.comment_id=r.comment_id AND w.status IN ('cancelled','untrusted','expired') AND w.retirement_reason IS NULL)
    AND NOT EXISTS(SELECT 1 FROM pr_commands c WHERE c.repo=r.repo AND c.pr=r.pr AND c.comment_id=r.comment_id))
    OR EXISTS(SELECT 1 FROM pr_commands c WHERE c.repo=r.repo AND c.pr=r.pr AND c.comment_id=r.comment_id AND c.retirement_reason='unconfigured' AND c.stuck_at IS NULL)";

pub(super) fn due_silent_cleanup(
    ctx: &Context<'_>,
) -> rusqlite::Result<Vec<(String, i64, String)>> {
    let state = ctx
        .state
        .lock()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mut query = state.connection().prepare(&format!("SELECT r.repo,r.pr,r.comment_id FROM pr_command_reactions r WHERE r.content='eyes' AND r.removed_at IS NULL AND ({SILENT})
        AND NOT EXISTS(SELECT 1 FROM command_effects e WHERE e.repo=r.repo AND e.pr=r.pr AND e.comment_id=r.comment_id AND e.effect='eyes-delete' AND (e.stuck_at IS NOT NULL OR e.next_at>?1)) ORDER BY r.intent_at LIMIT 100"))?;
    query
        .query_map([now()], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect()
}

pub(super) async fn silent_cleanup(
    vcs: &Gh,
    ctx: &Context<'_>,
    key: CommandKey<'_>,
    bot: &str,
) -> rusqlite::Result<()> {
    let error = |_| rusqlite::Error::InvalidQuery;
    let at = now();
    let effect_owner = uuid::Uuid::new_v4().to_string();
    let claim = ctx.state.lock().map_err(error)?.connection().execute("INSERT INTO command_effect_leases(repo,pr,comment_id,owner,renewed_at)
        SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM service_leases WHERE name='webhook-worker' AND owner=?6)
        ON CONFLICT(repo,pr,comment_id) DO UPDATE SET owner=excluded.owner,renewed_at=excluded.renewed_at WHERE julianday(command_effect_leases.renewed_at)<julianday(?5,'-10 minutes')",params![key.repo,key.pr,key.comment_id,effect_owner,at,ctx.owner])?;
    if claim != 1 {
        return Ok(());
    }
    let _claim = CleanupClaim {
        ctx,
        key,
        owner: &effect_owner,
    };
    let owns = || {
        !ctx.stop.is_cancelled() && ctx.state.lock().ok().and_then(|state| state.connection().query_row(&format!("SELECT EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=?1 AND r.pr=?2 AND r.comment_id=?3 AND r.content='eyes' AND r.removed_at IS NULL AND ({SILENT})
        AND EXISTS(SELECT 1 FROM service_leases WHERE name='webhook-worker' AND owner=?4)
        AND EXISTS(SELECT 1 FROM command_effect_leases e WHERE e.repo=r.repo AND e.pr=r.pr AND e.comment_id=r.comment_id AND e.owner=?5))"),params![key.repo,key.pr,key.comment_id,ctx.owner,effect_owner],|r| r.get::<_,bool>(0)).ok()).unwrap_or(false)
    };
    if !owns() {
        return Ok(());
    }
    let id: Option<String> = ctx.state.lock().map_err(error)?.connection().query_row("SELECT reaction_id FROM pr_command_reactions WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='eyes'",params![key.repo,key.pr,key.comment_id],|r| r.get(0)).optional()?.flatten();
    let reference = PrRef {
        repo: key.repo.into(),
        number: key.pr as u64,
    };
    let id = match id {
        Some(id) => Some(id),
        None => match vcs
            .list_issue_comment_reactions(&reference, key.comment_id, "eyes")
            .await
        {
            Ok(reactions) => reactions
                .into_iter()
                .find(|r| r.login.eq_ignore_ascii_case(bot))
                .map(|r| r.id),
            Err(_) => return Ok(()),
        },
    };
    let Some(id) = id else {
        return Ok(());
    }; // An ambiguous POST may still be in flight.
    if !owns() {
        return Ok(());
    }
    let fence = crate::vcs::service::command_write_fence(&owns);
    if vcs
        .delete_issue_comment_reaction(
            &reference,
            key.comment_id,
            &id,
            WriteOptions {
                cancellation: Some(ctx.stop),
                before_write: Some(&fence),
            },
        )
        .await
        .is_ok()
        && owns()
    {
        ctx.state.lock().map_err(error)?.connection().execute("UPDATE pr_command_reactions SET removed_at=?4,deleted_reaction_id=?5 WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='eyes'",params![key.repo,key.pr,key.comment_id,now(),id])?;
    }
    Ok(())
}

struct CleanupClaim<'a> {
    ctx: &'a Context<'a>,
    key: CommandKey<'a>,
    owner: &'a str,
}

impl Drop for CleanupClaim<'_> {
    fn drop(&mut self) {
        if let Ok(state) = self.ctx.state.lock() {
            let _ = state.connection().execute("DELETE FROM command_effect_leases WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND owner=?4",params![self.key.repo,self.key.pr,self.key.comment_id,self.owner]);
        }
    }
}

pub fn retire_unconfigured(
    state: &mut StateDb,
    owner: &str,
    repositories: &[RepositoryIdentity],
    at: &str,
) -> rusqlite::Result<bool> {
    let configured = serde_json::json!(
        repositories
            .iter()
            .map(|r| r.repo.to_ascii_lowercase())
            .collect::<Vec<_>>()
    )
    .to_string();
    let tx = state
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM service_leases WHERE name=?1 AND owner=?2)",
        params![SERVICE_LEASE, owner],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(false);
    }
    tx.execute("UPDATE webhook_deliveries AS w SET status='cancelled',retirement_reason='unconfigured',worker_owner=NULL,
        next_attempt_at=NULL,last_error=NULL,updated_at=?2,
        retry_phase=CASE WHEN EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=w.repo AND r.pr=w.pr AND r.comment_id=w.comment_id AND r.content='eyes' AND r.removed_at IS NULL) THEN 'cleanup' ELSE NULL END
        WHERE status!='observed' AND retirement_reason IS NULL AND repo NOT IN (SELECT value FROM json_each(?1))", params![configured,at])?;
    tx.execute("UPDATE pr_commands AS c SET status=CASE WHEN status IN ('pending','claimed') THEN 'failed' ELSE status END,
        retirement_reason='unconfigured',stuck_at=COALESCE(stuck_at,?2),next_delivery_at=NULL,updated_at=?2,claim_token=NULL,delivery_owner=NULL,delivery_claimed_at=NULL,
        delivery_error='Repository unconfigured; execution retired and replies dropped. Restore policy and explicitly retry eyes cleanup.'
        WHERE retirement_reason IS NULL AND repo NOT IN (SELECT value FROM json_each(?1))
        AND (acked_at IS NULL OR (status='completed' AND command IN ('review','ultrareview') AND reply_posted_at IS NOT NULL AND
          (NOT EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=c.repo AND r.pr=c.pr AND r.comment_id=c.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL)
           OR EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=c.repo AND r.pr=c.pr AND r.comment_id=c.comment_id AND r.content='eyes' AND r.removed_at IS NULL))))", params![configured,at])?;
    tx.commit()?;
    Ok(true)
}
