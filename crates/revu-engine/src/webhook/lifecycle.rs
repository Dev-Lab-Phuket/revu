use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::state::StateDb;

use super::{
    intake::positive_decimal,
    types::{JS_MAX_INTEGER, now},
};

pub const SERVICE_LEASE: &str = "webhook-worker";
pub const HEARTBEAT: std::time::Duration = std::time::Duration::from_secs(60);
pub const SHUTDOWN_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);

pub struct RetryCoordinates<'a> {
    repo: &'a str,
    pr: i64,
    comment_id: &'a str,
}

impl<'a> RetryCoordinates<'a> {
    pub fn parse(repo: &'a str, pr: &str, comment_id: &'a str) -> Option<Self> {
        let (owner, name) = repo.split_once('/')?;
        if owner.len() > 39
            || !owner
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            || !owner
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
            || name.is_empty()
            || name.len() > 100
            || matches!(name, "." | "..")
            || !name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
            || !positive_decimal(pr)
            || !positive_decimal(comment_id)
        {
            return None;
        }
        let pr = pr.parse::<u64>().ok().filter(|pr| *pr <= JS_MAX_INTEGER)?;
        Some(Self {
            repo,
            pr: pr as i64,
            comment_id,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RetryResult {
    Rearmed,
    InProgress,
    NotFound,
}

pub fn retry_delivery(
    state: &mut StateDb,
    key: RetryCoordinates<'_>,
) -> rusqlite::Result<RetryResult> {
    let at = now();
    let stale = DateTime::parse_from_rfc3339(&at).map_err(|_| rusqlite::Error::InvalidQuery)?
        - Duration::minutes(10);
    let stale = stale
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let repo = key.repo.to_ascii_lowercase();
    let key = params![repo, key.pr, key.comment_id];
    let tx = state
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    type RetryReceipt = (String, Option<String>, Option<String>, Option<String>);
    let receipt: Option<RetryReceipt> = tx.query_row(
        "SELECT status,delivery_owner,delivery_claimed_at,retirement_reason FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3", key,
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional()?;
    let webhook_running = tx.query_row("SELECT EXISTS(SELECT 1 FROM webhook_deliveries WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND status='running' AND retirement_reason IS NULL)", key, |r| r.get::<_, bool>(0))?;
    if webhook_running
        || receipt
            .as_ref()
            .is_some_and(|(status, _, _, _)| status == "claimed")
    {
        return Ok(RetryResult::InProgress);
    }
    let Some((status, owner, claimed_at, retired)) = receipt else {
        return Ok(RetryResult::NotFound);
    };
    let active_effect = tx.query_row("SELECT EXISTS(SELECT 1 FROM command_effect_leases WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND renewed_at>=?4)", params![key[0], key[1], key[2], stale], |r| r.get::<_, bool>(0))?;
    if active_effect || (owner.is_some() && claimed_at.is_some_and(|at| at >= stale)) {
        return Ok(RetryResult::InProgress);
    }
    if !matches!(status.as_str(), "completed" | "refused" | "failed") {
        return Ok(RetryResult::NotFound);
    }
    tx.execute("UPDATE pr_commands SET delivery_owner=NULL, delivery_claimed_at=NULL, next_delivery_at=NULL, stuck_at=NULL, delivery_error=NULL, delivery_attempts=0, delivery_started_at=?4, updated_at=?4 WHERE repo=?1 AND pr=?2 AND comment_id=?3", params![key[0], key[1], key[2], at])?;
    tx.execute(
        "DELETE FROM command_effect_leases WHERE repo=?1 AND pr=?2 AND comment_id=?3",
        key,
    )?;
    tx.execute("UPDATE command_effects SET started_at=?4, attempts=0, next_at=NULL, stuck_at=NULL, error=NULL WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND (?5 OR effect='eyes-delete')", params![key[0], key[1], key[2], at, retired.is_none()])?;
    tx.commit()?;
    Ok(RetryResult::Rearmed)
}
