use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{TransactionBehavior, params};
use serde_json::Value;

use crate::{
    feedback::{commands::parse_command, trust::is_revu_authored},
    state::{StateDb, db::valid_provider_id},
};

use super::types::{
    Coordinates, JS_MAX_INTEGER, NONTERMINAL, Observation, RepositoryIdentity, WebhookMode,
};

pub(crate) enum Decision<'a> {
    Ping,
    Ignore,
    Cancel(Coordinates<'a>),
    Accept(Observation<'a>),
}

pub(crate) fn positive_decimal(value: &str) -> bool {
    !value.is_empty() && !value.starts_with('0') && value.bytes().all(|b| b.is_ascii_digit())
}

fn positive_id(value: &Value) -> Option<String> {
    if let Some(id) = value.as_str().filter(|id| positive_decimal(id)) {
        return Some(id.to_owned());
    }
    positive_number(value).map(|id| id.to_string())
}

fn positive_number(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number >= 1.0 && number <= JS_MAX_INTEGER as f64 && number.fract() == 0.0)
        .then_some(number as i64)
}

pub(crate) fn decide<'a>(
    event: &str,
    payload: &'a Value,
    repositories: &'a [RepositoryIdentity],
) -> Decision<'a> {
    if event == "ping" {
        return Decision::Ping;
    }
    if event != "issue_comment"
        || !matches!(payload["action"].as_str(), Some("created" | "deleted"))
    {
        return Decision::Ignore;
    }
    let Some(identity) = payload["repository"]["full_name"]
        .as_str()
        .and_then(|repo| {
            repositories
                .iter()
                .find(|i| i.repo.eq_ignore_ascii_case(repo))
        })
    else {
        return Decision::Ignore;
    };
    if positive_id(&payload["installation"]["id"]).as_deref() != Some(&identity.installation_id) {
        return Decision::Ignore;
    }
    let issue = &payload["issue"];
    if !matches!(issue["pull_request"], Value::Object(_) | Value::Array(_)) {
        return Decision::Ignore;
    }
    let comment = &payload["comment"];
    let (Some(pr), Some(comment_id)) = (
        positive_number(&issue["number"]),
        positive_id(&comment["id"]),
    ) else {
        return Decision::Ignore;
    };
    let key = Coordinates {
        repo: &identity.repo,
        pr,
        comment_id,
    };
    if payload["action"] == "deleted" {
        return Decision::Cancel(key);
    }
    let (Some(actor), Some(kind), Some(body), Some(created_at)) = (
        comment["user"]["login"].as_str(),
        comment["user"]["type"].as_str(),
        comment["body"].as_str(),
        comment["created_at"].as_str(),
    ) else {
        return Decision::Ignore;
    };
    if actor
        .trim_matches(revu_core::control::js_whitespace)
        .is_empty()
        || kind.eq_ignore_ascii_case("bot")
        || truthy(&comment["performed_via_github_app"])
        || is_revu_authored(body, actor, Some(&identity.expected_bot_login))
    {
        return Decision::Ignore;
    }
    let (Some(parsed), Some(created_at)) = (parse_command(body), timestamp(created_at)) else {
        return Decision::Ignore;
    };
    Decision::Accept(Observation {
        key,
        actor,
        digest: parsed.digest,
        command: parsed.command,
        created_at,
    })
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Object(_) | Value::Array(_) => true,
    }
}

fn timestamp(value: &str) -> Option<String> {
    DateTime::parse_from_rfc3339(value).ok().map(|time| {
        time.with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    })
}

pub(crate) enum Admission {
    Duplicate,
    Full,
    Lost,
    Inserted,
}

fn owns_intake(
    conn: &rusqlite::Connection,
    owner: Option<&str>,
    at: &str,
) -> rusqlite::Result<bool> {
    match owner {
        None => Ok(true),
        Some(owner) => conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM service_leases WHERE name=?1 AND owner=?2
                AND julianday(renewed_at)>julianday(?3,'-10 minutes') AND renewed_at<=?3)",
            params![super::SERVICE_LEASE, owner, at],
            |row| row.get(0),
        ),
    }
}

pub(crate) struct StoreOptions<'a> {
    pub repositories: &'a str,
    pub owner: Option<&'a str>,
    pub mode: WebhookMode,
    pub max_queue: u32,
    pub max_queue_per_pr: u32,
}

pub(crate) fn admit(
    state: &mut StateDb,
    delivery_id: &str,
    observed: &Observation<'_>,
    at: &str,
    options: StoreOptions<'_>,
) -> rusqlite::Result<Admission> {
    without_busy_wait(state, |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !owns_intake(&tx, options.owner, at)? {
            return Ok(Admission::Lost);
        }
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM webhook_deliveries WHERE delivery_id=?1)",
            [delivery_id],
            |row| row.get(0),
        )? {
            return Ok(Admission::Duplicate);
        }
        let repo = observed.key.repo.to_ascii_lowercase();
        let global: u32 = tx.query_row(&format!("SELECT COUNT(*) FROM webhook_deliveries WHERE status IN {NONTERMINAL} AND repo IN (SELECT value FROM json_each(?1))"), [options.repositories], |row| row.get(0))?;
        let per_pr: u32 = tx.query_row(&format!("SELECT COUNT(*) FROM webhook_deliveries WHERE status IN {NONTERMINAL} AND repo=?1 AND pr=?2"), params![repo, observed.key.pr], |row| row.get(0))?;
        if global >= options.max_queue || per_pr >= options.max_queue_per_pr {
            return Ok(Admission::Full);
        }
        if ![delivery_id, &observed.key.comment_id, observed.actor]
            .into_iter()
            .all(valid_provider_id)
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        tx.execute("INSERT INTO webhook_deliveries (delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,status,updated_at) VALUES (?1,'issue_comment',?2,?3,?4,?5,?6,?7,?8,?9,?10,?9)",
            params![delivery_id, repo, observed.key.pr, observed.key.comment_id, observed.actor, observed.digest, observed.command.as_str(), observed.created_at, at, options.mode.admission_status()])?;
        tx.commit()?;
        Ok(Admission::Inserted)
    })
}

pub(crate) fn cancel(
    state: &mut StateDb,
    key: &Coordinates<'_>,
    at: &str,
    owner: Option<&str>,
) -> rusqlite::Result<Option<bool>> {
    without_busy_wait(state, |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !owns_intake(&tx, owner, at)? {
            return Ok(None);
        }
        let changed = tx.execute(
            "UPDATE webhook_deliveries AS w SET status='cancelled', updated_at=?4,
             worker_owner=NULL, claim_lane=NULL, next_attempt_at=NULL, last_error=NULL,
             retry_phase=CASE WHEN EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=w.repo AND r.pr=w.pr AND r.comment_id=w.comment_id AND r.content='eyes') THEN 'cleanup' ELSE w.retry_phase END
             WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND status IN ('pending_ack','queued','deferred') AND dispatched_at IS NULL
             AND NOT EXISTS(SELECT 1 FROM pr_commands c WHERE c.repo=w.repo AND c.pr=w.pr AND c.comment_id=w.comment_id)",
            params![key.repo.to_ascii_lowercase(), key.pr, key.comment_id, at],
        )?;
        tx.commit()?;
        Ok(Some(changed != 0))
    })
}

fn without_busy_wait<T>(
    state: &mut StateDb,
    action: impl FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    let conn = state.connection_mut();
    let previous: u64 = conn.query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
    conn.busy_timeout(std::time::Duration::ZERO)?;
    let result = action(conn);
    let restored = conn.busy_timeout(std::time::Duration::from_millis(previous));
    result.and_then(|value| restored.map(|()| value))
}
