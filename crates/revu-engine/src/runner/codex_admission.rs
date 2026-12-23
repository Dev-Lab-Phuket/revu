//! Codex quota classification: only known, previously persisted exhaustion can enable fallback.

use std::time::Duration;

use serde_json::Value;

pub use crate::state::subscription::{
    Classification, Cooldown, Error as AdmissionError, SubscriptionCoordinator, SubscriptionLease,
};

const MAX_RESET_MS: i64 = 7 * 86_400_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderFailure {
    Auth,
    Exhausted {
        classification: Classification,
        reset: Option<i64>,
    },
    RateLimited(Duration),
    Transient,
    Http(u16),
    Protocol,
}

pub fn classify_failure(
    status: Option<u16>,
    body: &Value,
    retry_after: Option<&str>,
    now: i64,
) -> ProviderFailure {
    classify_failure_with_delay(
        status,
        body,
        retry_after.and_then(|raw| super::retry::codex_retry_after(raw, now)),
        now,
    )
}

pub(super) fn classify_failure_with_delay(
    status: Option<u16>,
    body: &Value,
    retry_after: Option<Duration>,
    now: i64,
) -> ProviderFailure {
    let root = body.as_object();
    let nested = root.and_then(|object| object.get("error"));
    let detail = match nested {
        Some(value) => value.as_object(),
        None => root,
    };
    let codes = [detail, root]
        .into_iter()
        .flatten()
        .flat_map(|obj| [obj.get("code"), obj.get("type")]);
    let has = |values: &[&str]| {
        codes
            .clone()
            .flatten()
            .filter_map(Value::as_str)
            .any(|code| values.contains(&code))
    };
    let reset = detail
        .and_then(|obj| obj.get("resets_at"))
        .and_then(Value::as_i64)
        .and_then(|s| s.checked_mul(1000))
        .filter(|ms| *ms > now && *ms <= now.saturating_add(MAX_RESET_MS));
    let exhausted = |classification| ProviderFailure::Exhausted {
        classification,
        reset,
    };
    if matches!(status, Some(401 | 403)) || has(&["invalid_api_key", "authentication_error"]) {
        ProviderFailure::Auth
    } else if has(&["usage_limit_reached", "usage_not_included"]) {
        exhausted(Classification::Known)
    } else if has(&["insufficient_quota", "quota_exceeded"]) {
        exhausted(Classification::Uncertain)
    } else if status == Some(429) || has(&["rate_limit_exceeded"]) {
        retry_after.map_or_else(
            || exhausted(Classification::Uncertain),
            ProviderFailure::RateLimited,
        )
    } else if let Some(status) = status {
        ProviderFailure::Http(status)
    } else if let (Some(detail), Some(root)) = (detail, root)
        && detail.get("code").and_then(Value::as_str) == Some("server_error")
        && detail.get("type").is_none_or(|v| v == "error")
        && root.get("code").is_none_or(|v| v == "server_error")
        && root.get("type").is_none_or(|v| v == "error")
        && ["status", "status_code", "resets_at"]
            .iter()
            .all(|key| !detail.contains_key(*key))
        && !root.contains_key("status_code")
        && !root.contains_key("resets_at")
        && root
            .get("status")
            .is_none_or(|v| nested.is_some() && v == "failed")
    {
        ProviderFailure::Transient
    } else {
        ProviderFailure::Protocol
    }
}
