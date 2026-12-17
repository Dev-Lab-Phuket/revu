use super::super::{StateDb, transactions::TransactionError};
use serde::Serialize;
use std::collections::HashSet;

pub const WEBHOOK_STATUSES: [&str; 10] = [
    "observed",
    "pending_ack",
    "queued",
    "running",
    "done",
    "deferred",
    "untrusted",
    "cancelled",
    "superseded",
    "expired",
];

#[derive(Serialize)]
pub struct DeliveryStatus {
    pub counts: serde_json::Map<String, serde_json::Value>,
    pub recent: Vec<RecentDelivery>,
    pub deferred: Vec<DeferredDelivery>,
    pub stuck: Vec<StuckDelivery>,
}

#[derive(Serialize)]
pub struct RecentDelivery {
    pub delivery_id: String,
    pub event: String,
    pub repo: String,
    pub pr: i64,
    pub comment_id: String,
    pub command: String,
    pub status: String,
    pub retirement_reason: Option<String>,
    pub attempts: i64,
    pub next_attempt_at: Option<String>,
    pub created_at: String,
    pub received_at: String,
    pub updated_at: String,
}

#[derive(Serialize)]
pub struct DeferredDelivery {
    pub repo: String,
    pub pr: i64,
    pub comment_id: String,
    pub next_attempt_at: Option<String>,
    pub reason: String,
}

#[derive(Serialize)]
pub struct StuckDelivery {
    pub repo: String,
    pub pr: i64,
    pub comment_id: String,
    pub reason: Option<String>,
    pub fix: String,
}

impl StateDb {
    pub fn webhook_status(&self) -> Result<DeliveryStatus, TransactionError> {
        let mut counts = WEBHOOK_STATUSES
            .into_iter()
            .map(|status| (status.into(), 0.into()))
            .collect::<serde_json::Map<_, _>>();
        let mut query = self
            .conn
            .prepare("SELECT status, COUNT(*) FROM webhook_deliveries GROUP BY status")?;
        for row in query.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })? {
            let (status, count) = row?;
            counts.insert(status, count.into());
        }
        let mut query = self.conn.prepare("SELECT delivery_id,event,repo,pr,comment_id,command,status,retirement_reason,attempts,next_attempt_at,created_at,received_at,updated_at FROM webhook_deliveries ORDER BY received_at DESC,delivery_id LIMIT 20")?;
        let recent = query
            .query_map([], |r| {
                Ok(RecentDelivery {
                    delivery_id: r.get(0)?,
                    event: r.get(1)?,
                    repo: r.get(2)?,
                    pr: r.get(3)?,
                    comment_id: r.get(4)?,
                    command: r.get(5)?,
                    status: r.get(6)?,
                    retirement_reason: r.get(7)?,
                    attempts: r.get(8)?,
                    next_attempt_at: r.get(9)?,
                    created_at: r.get(10)?,
                    received_at: r.get(11)?,
                    updated_at: r.get(12)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        let mut query = self.conn.prepare("SELECT repo,pr,comment_id,next_attempt_at,COALESCE(retry_phase,CASE WHEN acknowledged_at IS NULL THEN 'authorization' WHEN dispatched_at IS NOT NULL THEN 'cleanup' ELSE 'execution' END) FROM webhook_deliveries WHERE status='deferred' ORDER BY received_at DESC,delivery_id LIMIT 1000")?;
        let deferred = query
            .query_map([], |r| {
                let phase: String = r.get(4)?;
                Ok(DeferredDelivery {
                    repo: r.get(0)?,
                    pr: r.get(1)?,
                    comment_id: r.get(2)?,
                    next_attempt_at: r.get(3)?,
                    reason: match phase.as_str() {
                        "authorization" => "authorization_retry",
                        "metadata" => "pr_metadata_retry",
                        "cleanup" => "cleanup_retry",
                        _ => "execution_retry",
                    }
                    .into(),
                })
            })?
            .collect::<Result<_, _>>()?;
        let mut query = self.conn.prepare("SELECT repo,pr,comment_id,delivery_error FROM pr_commands WHERE stuck_at IS NOT NULL ORDER BY repo,pr,created_at")?;
        let mut stuck = query.query_map([], |r| {
            let (repo,pr,id):(String,i64,String)=(r.get(0)?,r.get(1)?,r.get(2)?);
            let fix = format!("Check App Issues:write and conversation access, then revu webhook retry {repo} {pr} {id}");
            Ok(StuckDelivery { repo,pr,comment_id:id,reason:r.get(3)?,fix })
        })?.collect::<Result<Vec<_>,_>>()?;
        // Reply failures take precedence; otherwise report the first stuck effect per command.
        let mut seen: HashSet<_> = stuck
            .iter()
            .map(|row| (row.repo.clone(), row.pr, row.comment_id.clone()))
            .collect();
        let mut query = self.conn.prepare("SELECT repo,pr,comment_id,effect,error FROM command_effects WHERE stuck_at IS NOT NULL ORDER BY repo,pr,comment_id,effect")?;
        for row in query.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        })? {
            let (repo, pr, id, effect, error) = row?;
            if seen.insert((repo.clone(), pr, id.clone())) {
                stuck.push(StuckDelivery { repo,pr,comment_id:id,reason:Some(format!("{effect}: {}",error.as_deref().unwrap_or("unresolved effect"))), fix:"Check App access and reconcile unresolved remote eyes requests; repair silent cleanup without resetting execution.".into() });
            }
        }
        Ok(DeliveryStatus {
            counts,
            recent,
            deferred,
            stuck,
        })
    }
}
