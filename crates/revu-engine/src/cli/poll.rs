//! Poll timing, continuity and comment cursor decisions shared by poll clients.

use std::{cmp::Ordering, fmt, time::Duration};

use chrono::{DateTime, SecondsFormat, Utc};
use revu_core::{control::utf16_prefix, profile::is_stronger_profile};
use tokio_util::sync::CancellationToken;

use crate::{
    state::db::{service::CommandCursor, transactions::PrState},
    vcs::PullRequest,
};

pub const INTERVAL: Duration = Duration::from_secs(600);
pub const COMMENT_LIMIT: usize = 100;

#[derive(Debug, Eq, PartialEq)]
pub struct Diagnostic {
    pub repo: String,
    pub number: Option<u64>,
    pub stage: &'static str,
    pub message: String,
}

impl Diagnostic {
    pub fn new(
        repo: &str,
        number: Option<u64>,
        stage: &'static str,
        error: impl fmt::Display,
    ) -> Self {
        let message = error.to_string();
        let message = if message.encode_utf16().count() > 300 {
            format!("{}...", utf16_prefix(&message, 297))
        } else {
            message
        };
        Self {
            repo: repo.into(),
            number,
            stage,
            message,
        }
    }
}

impl fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let scope = if self.number.is_some() { "pr" } else { "repo" };
        write!(f, "[revu poll] {scope} {}", self.repo)?;
        if let Some(number) = self.number {
            write!(f, " pr#{number}")?;
        }
        write!(f, " {}: {}", self.stage, self.message)
    }
}

pub fn should_review(pr: &PullRequest, prior: Option<&PrState>, profile: &str, post: bool) -> bool {
    if pr.is_draft == Some(true) {
        return false;
    }
    let Some(prior) = prior else {
        return true;
    };
    let head = pr.info.head_sha.as_str();
    let noop = prior.last_polled_nothing_reviewed_sha.as_deref() == Some(head);
    let reopen = noop && is_stronger_profile(Some(profile), prior.last_reviewed_profile.as_deref());
    let refusal = prior
        .summary_markdown
        .as_deref()
        .is_some_and(|md| md.contains("## revu review not run"));
    let fresh = if reopen {
        None
    } else if !post || refusal || noop && prior.last_polled_sha.as_deref() == Some(head) {
        prior.last_polled_sha.as_deref()
    } else {
        prior.last_reviewed_sha.as_deref()
    };
    prior.ignored_at.is_none()
        && fresh != Some(head)
        && !prior
            .last_attempted_sha
            .as_deref()
            .is_some_and(|sha| sha.eq_ignore_ascii_case(head))
}

pub fn scan_due(
    latest: Option<&str>,
    now: DateTime<Utc>,
    minutes: i64,
) -> Result<bool, &'static str> {
    let Some(latest) = latest else {
        return Ok(true);
    };
    let latest = DateTime::parse_from_rfc3339(latest).map_err(|_| "invalid scan run timestamp")?;
    Ok(now
        .signed_duration_since(latest.with_timezone(&Utc))
        .num_minutes()
        >= minutes)
}

pub fn stamp(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[derive(Debug, Eq, PartialEq)]
pub struct Cursor {
    pub at: String,
    pub id: String,
}

impl Cursor {
    pub fn parse(at: &str, id: &str) -> Option<Self> {
        Some(Self {
            at: stamp(DateTime::parse_from_rfc3339(at).ok()?.with_timezone(&Utc)),
            id: canonical_id(id)?.into(),
        })
    }

    pub fn db(&self) -> CommandCursor<'_> {
        CommandCursor {
            since: &self.at,
            since_id: &self.id,
        }
    }
}

impl Ord for Cursor {
    fn cmp(&self, other: &Self) -> Ordering {
        self.at
            .cmp(&other.at)
            .then_with(|| compare_ids(&self.id, &other.id))
    }
}

impl PartialOrd for Cursor {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub fn canonical_id(id: &str) -> Option<&str> {
    if id.is_empty() || id.len() > 255 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let id = id.trim_start_matches('0');
    Some(if id.is_empty() { "0" } else { id })
}

pub fn compare_ids(a: &str, b: &str) -> Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

/// Wait only after the completed pass. The caller decides how to report failures.
pub async fn repeat(cancel: &CancellationToken, pass: impl AsyncFnMut()) {
    repeat_with_sleep(cancel, pass, tokio::time::sleep).await;
}

pub async fn repeat_with_sleep<F: std::future::Future<Output = ()>>(
    cancel: &CancellationToken,
    mut pass: impl AsyncFnMut(),
    mut sleep: impl FnMut(Duration) -> F,
) {
    while !cancel.is_cancelled() {
        pass().await;
        if cancel.is_cancelled() {
            break;
        }
        tokio::select! { biased; _ = cancel.cancelled() => break, _ = sleep(INTERVAL) => {} }
    }
}
