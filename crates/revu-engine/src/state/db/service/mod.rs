//! Service operations on the existing SQLite schema.

mod cursors;
mod delivery;
mod findings;
mod fix_recovery;
mod leases;
mod receipts;
mod status;
mod webhook_commands;

pub use webhook_commands::WebhookCommandFence;

pub use cursors::CommandCursor;
pub use delivery::DueCommand;
pub use findings::{FeedbackOutcome, FindingCursor};
pub use fix_recovery::PreparedFix;
pub use receipts::{CommandKey, CommandReceipt, PollClaim, TerminalCommandStatus};
pub use status::{
    DeferredDelivery, DeliveryStatus, RecentDelivery, StuckDelivery, WEBHOOK_STATUSES,
};

use super::transactions::TransactionError;
use chrono::{DateTime, Duration, SecondsFormat, Utc};

const LEASE_STALE: Duration = Duration::minutes(10);

fn commit_review_spend(
    tx: &rusqlite::Transaction<'_>,
    repo: &str,
    pr: i64,
    id: &str,
) -> rusqlite::Result<()> {
    tx.execute("UPDATE pr_commands SET spend_blocked_by=?3 WHERE repo=?1 AND pr=?2 AND comment_id<>?3
        AND command IN ('review','ultrareview') AND status IN ('claimed','pending') AND retirement_reason IS NULL AND dispatched_at IS NULL
        AND (spend_blocked_by IS NULL OR NOT EXISTS(SELECT 1 FROM pr_commands winner WHERE winner.repo=?1 AND winner.pr=?2
            AND winner.comment_id=pr_commands.spend_blocked_by AND winner.dispatched_at IS NOT NULL))",(repo,pr,id))?;
    tx.execute("UPDATE webhook_deliveries SET spend_blocked_by=?3,spend_blocked_committed=1 WHERE repo=?1 AND pr=?2 AND comment_id<>?3
        AND command IN ('review','ultrareview') AND status IN ('pending_ack','queued','running','deferred') AND retirement_reason IS NULL
        AND dispatched_at IS NULL AND spend_blocked_committed=0",(repo,pr,id))?;
    Ok(())
}

fn earlier(at: &str, delta: Duration) -> Result<String, TransactionError> {
    DateTime::parse_from_rfc3339(at)
        .ok()
        .and_then(|time| time.checked_sub_signed(delta))
        .map(|time| {
            time.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        })
        .ok_or_else(|| TransactionError::Invalid("invalid service clock".into()))
}
