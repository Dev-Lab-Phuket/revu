use std::{sync::Mutex, time::Duration};

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use tokio_util::sync::CancellationToken;

use super::{lifecycle::SERVICE_LEASE, types::now};
use crate::{
    feedback::command_host::CommandHost,
    state::{
        StateDb,
        db::service::{CommandKey, WebhookCommandFence},
    },
    vcs::PrRef,
};

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Lane {
    Ack,
    Execute,
}

impl Lane {
    fn name(self) -> &'static str {
        if self == Self::Ack {
            "ack"
        } else {
            "execution"
        }
    }
    fn phase(self) -> &'static str {
        if self == Self::Ack {
            "authorization"
        } else {
            "execution"
        }
    }
}

pub(super) struct Work {
    pub id: String,
    pub repo: String,
    pub pr: i64,
    pub comment: String,
    pub actor: String,
    pub command: String,
    pub digest: String,
    pub created: String,
    pub generation: i64,
    pub attempts: u32,
    pub dispatched: bool,
    pub lane: Lane,
}

impl Work {
    pub fn key(&self) -> CommandKey<'_> {
        CommandKey {
            repo: &self.repo,
            pr: self.pr,
            comment_id: &self.comment,
        }
    }
    pub fn fence<'a>(&'a self, owner: &'a str) -> WebhookCommandFence<'a> {
        WebhookCommandFence {
            delivery: &self.id,
            owner,
            generation: self.generation,
        }
    }
    pub fn reference(&self) -> PrRef {
        PrRef {
            repo: self.repo.clone(),
            number: self.pr as u64,
        }
    }
}

pub(super) struct Context<'a> {
    pub state: &'a Mutex<StateDb>,
    pub owner: &'a str,
    pub stop: &'a CancellationToken,
}

const FENCE: &str = "delivery_id=?1 AND worker_owner=?2 AND claim_generation=?3 AND claim_lane=?4 AND status='running' AND retirement_reason IS NULL AND EXISTS(SELECT 1 FROM service_leases WHERE name='webhook-worker' AND owner=?2 AND julianday(renewed_at)>julianday('now','-10 minutes'))";

impl Context<'_> {
    pub fn owns(&self, work: &Work) -> bool {
        !self.stop.is_cancelled()
            && self
                .state
                .lock()
                .ok()
                .and_then(|state| {
                    state
                        .connection()
                        .query_row(
                            &format!(
                                "SELECT EXISTS(SELECT 1 FROM webhook_deliveries WHERE {FENCE})"
                            ),
                            params![work.id, self.owner, work.generation, work.lane.name()],
                            |r| r.get(0),
                        )
                        .ok()
                })
                .unwrap_or(false)
    }

    pub fn claim(&self, lane: Lane) -> rusqlite::Result<Option<Work>> {
        if self.stop.is_cancelled() {
            return Ok(None);
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let tx = state
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let predicate = if lane == Lane::Ack {
            "(status='pending_ack' OR (status='deferred' AND COALESCE(retry_phase,'authorization')='authorization'))"
        } else {
            "acknowledged_at IS NOT NULL AND (status='queued' OR (status='deferred' AND COALESCE(retry_phase,'execution')!='authorization'))"
        };
        let at = now();
        let work = tx.query_row(&format!("UPDATE webhook_deliveries SET status='running', worker_owner=?2, claim_lane=?3, claim_generation=claim_generation+1,
            attempts=attempts+1, retry_phase=COALESCE(retry_phase,?4),updated_at=?1
            WHERE delivery_id=(SELECT delivery_id FROM webhook_deliveries WHERE {predicate} AND retirement_reason IS NULL
            AND (next_attempt_at IS NULL OR next_attempt_at<=?1) ORDER BY received_at,delivery_id LIMIT 1)
            AND EXISTS(SELECT 1 FROM service_leases WHERE name=?5 AND owner=?2)
            RETURNING delivery_id,repo,pr,comment_id,actor,command,created_at,claim_generation,attempts,dispatched_at IS NOT NULL,body_digest"),
            params![at,self.owner,lane.name(),lane.phase(),SERVICE_LEASE], |r| Ok(Work {
                id:r.get(0)?,repo:r.get(1)?,pr:r.get(2)?,comment:r.get(3)?,actor:r.get(4)?,command:r.get(5)?,created:r.get(6)?,generation:r.get(7)?,attempts:r.get(8)?,dispatched:r.get(9)?,digest:r.get(10)?,lane,
            })).optional()?;
        tx.commit()?;
        Ok(work)
    }

    pub fn transition(
        &self,
        work: &Work,
        status: &'static str,
        phase: Option<&'static str>,
        reason: Option<&'static str>,
    ) -> rusqlite::Result<bool> {
        let at = now();
        let next = if status == "deferred" {
            let delays = if phase == Some("cleanup") {
                &[60, 300, 900][..]
            } else {
                &[30, 120, 600, 1800][..]
            };
            let seconds = delays
                .get(work.attempts.saturating_sub(1) as usize)
                .copied()
                .unwrap_or(3600);
            Some(
                (DateTime::parse_from_rfc3339(&at).map_err(|_| rusqlite::Error::InvalidQuery)?
                    + chrono::Duration::seconds(seconds))
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true),
            )
        } else {
            None
        };
        let state = self
            .state
            .lock()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        Ok(state.connection().execute(&format!("UPDATE webhook_deliveries AS w SET
            status=CASE WHEN ?5 IN ('cancelled','expired','untrusted','queued') AND EXISTS(SELECT 1 FROM pr_commands c WHERE c.repo=w.repo AND c.pr=w.pr AND c.comment_id=w.comment_id) THEN 'superseded' ELSE ?5 END,
            worker_owner=NULL, updated_at=?6, retry_phase=COALESCE(?7,retry_phase), next_attempt_at=?8,last_error=?9,
            attempts=CASE WHEN ?5='queued' THEN 0 ELSE attempts END,
            acknowledged_at=CASE WHEN ?5='queued' THEN ?6 ELSE acknowledged_at END
            WHERE {FENCE}"), params![work.id,self.owner,work.generation,work.lane.name(),status,at,phase,next,reason])? == 1)
    }

    pub fn record_permission_failure(&self, work: &Work) -> rusqlite::Result<u32> {
        let state = self
            .state
            .lock()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let attempts = state
            .connection()
            .query_row(
                &format!(
                    "INSERT INTO webhook_phase_retries(delivery_id,policy,attempts)
            SELECT ?1,'A',1 WHERE EXISTS(SELECT 1 FROM webhook_deliveries WHERE {FENCE})
            ON CONFLICT(delivery_id,policy) DO UPDATE SET attempts=attempts+1 RETURNING attempts"
                ),
                params![work.id, self.owner, work.generation, work.lane.name()],
                |row| row.get(0),
            )
            .optional()?;
        Ok(attempts.unwrap_or_default())
    }

    pub fn capture_head(&self, work: &Work, head: &str) -> rusqlite::Result<bool> {
        let state = self
            .state
            .lock()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        Ok(state.connection().execute(
            &format!("UPDATE webhook_deliveries SET acknowledged_head=?5 WHERE {FENCE}"),
            params![work.id, self.owner, work.generation, work.lane.name(), head],
        )? == 1)
    }
}

#[derive(Clone)]
pub struct WorkerPolicy {
    pub repo: String,
    pub expected_bot_login: String,
    pub teachers: std::collections::HashSet<String>,
    pub max_age_hours: u32,
}

pub async fn run_worker(
    handler: &super::WebhookHandler,
    state: &Mutex<StateDb>,
    vcs: &crate::vcs::Gh,
    owner: &str,
    policies: &[WorkerPolicy],
    stop: &CancellationToken,
    mode: super::WebhookMode,
) -> rusqlite::Result<()> {
    run_command_worker(handler, state, vcs, owner, policies, stop, mode, &|_| None).await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_command_worker<'a>(
    handler: &super::WebhookHandler,
    state: &Mutex<StateDb>,
    vcs: &crate::vcs::Gh,
    owner: &str,
    policies: &[WorkerPolicy],
    stop: &CancellationToken,
    mode: super::WebhookMode,
    host: &impl Fn(&str) -> Option<CommandHost<'a>>,
) -> rusqlite::Result<()> {
    if mode == super::WebhookMode::ReceiveOnly {
        return Ok(());
    }
    let ctx = Context { state, owner, stop };
    state
        .lock()
        .map_err(|_| rusqlite::Error::InvalidQuery)?
        .settle_webhook_callbacks(owner, true, &now())
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let result = worker_loop(handler, vcs, policies, mode, host, &ctx).await;
    let shutdown = state
        .lock()
        .map_err(|_| rusqlite::Error::InvalidQuery)?
        .settle_webhook_callbacks(owner, false, &now())
        .map_err(|_| rusqlite::Error::InvalidQuery);
    result.and(shutdown)
}

async fn worker_loop<'a>(
    handler: &super::WebhookHandler,
    vcs: &crate::vcs::Gh,
    policies: &[WorkerPolicy],
    mode: super::WebhookMode,
    host: &impl Fn(&str) -> Option<CommandHost<'a>>,
    ctx: &Context<'_>,
) -> rusqlite::Result<()> {
    use super::{
        acknowledgement::{Policy, acknowledge},
        execution::{deliver, process_command},
    };
    let stop = ctx.stop;
    let mut maintenance = tokio::time::interval(Duration::from_secs(60));
    loop {
        if stop.is_cancelled() {
            return Ok(());
        }
        let mut did_work = false;
        for lane in [Lane::Ack, Lane::Execute] {
            let Some(work) = ctx.claim(lane)? else {
                continue;
            };
            did_work = true;
            let Some(policy) = policies
                .iter()
                .find(|p| p.repo.eq_ignore_ascii_case(&work.repo))
            else {
                ctx.transition(&work, "cancelled", None, None)?;
                continue;
            };
            let policy = Policy {
                expected_bot_login: policy.expected_bot_login.clone(),
                teachers: policy.teachers.clone(),
                max_age_hours: policy.max_age_hours,
            };
            let result = tokio::select! {
                biased;
                () = stop.cancelled() => {
                    return Ok(());
                }
                result = async {
                    match lane {
                        Lane::Ack => acknowledge(vcs, &policy, ctx, &work).await,
                        Lane::Execute => process_command(vcs, &policy, ctx, &work, mode, host(&work.repo).as_ref()).await,
                    }
                } => result,
            };
            if result.is_err() {
                ctx.transition(
                    &work,
                    "deferred",
                    None,
                    Some("Webhook worker operation failed"),
                )?;
            }
        }
        tokio::select! {
            biased;
            () = stop.cancelled() => return Ok(()),
            _ = maintenance.tick() => {
                for (repo, pr, comment) in super::retirement::due_silent_cleanup(ctx)? {
                    if stop.is_cancelled() { return Ok(()); }
                    let Some(policy) = policies.iter().find(|p| p.repo.eq_ignore_ascii_case(&repo)) else { continue; };
                    let key = CommandKey { repo: &repo, pr, comment_id: &comment };
                    tokio::select! { () = stop.cancelled() => return Ok(()), _ = super::retirement::silent_cleanup(vcs, ctx, key, &policy.expected_bot_login) => {} }
                }
                let rows = maintenance_keys(ctx)?;
                for (repo, pr, comment) in rows {
                    if stop.is_cancelled() { return Ok(()); }
                    let Some(policy) = policies.iter().find(|p| p.repo.eq_ignore_ascii_case(&repo)) else { continue; };
                    let policy = Policy { expected_bot_login: policy.expected_bot_login.clone(), teachers: policy.teachers.clone(), max_age_hours: policy.max_age_hours };
                    let key = CommandKey { repo: &repo, pr, comment_id: &comment };
                    tokio::select! { () = stop.cancelled() => return Ok(()), _ = deliver(vcs, &policy, ctx, key) => {} }
                }
            },
            () = tokio::task::yield_now(), if did_work => {},
            () = handler.notified() => {},
            _ = tokio::time::sleep(Duration::from_secs(1)), if !did_work => {},
        }
    }
}

fn maintenance_keys(ctx: &Context<'_>) -> rusqlite::Result<Vec<(String, i64, String)>> {
    let state = ctx
        .state
        .lock()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mut query = state.connection().prepare("SELECT repo,pr,comment_id FROM pr_commands c WHERE status IN ('completed','refused','failed') AND retirement_reason IS NULL AND acked_at IS NULL
        AND ((stuck_at IS NULL AND (next_delivery_at IS NULL OR next_delivery_at<=?1)) OR EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=c.repo AND r.pr=c.pr AND r.comment_id=c.comment_id AND r.content='eyes' AND r.removed_at IS NULL))
        AND EXISTS(SELECT 1 FROM service_leases WHERE name='webhook-worker' AND owner=?2) ORDER BY updated_at LIMIT 100")?;
    query
        .query_map(params![now(), ctx.owner], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect()
}
