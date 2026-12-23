//! Retry decisions for one logical provider turn. A retry never owns tool execution.

use std::time::Duration;

use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::{
    contracts::RunError,
    deadline::retry_wait,
    http::{ApiTransport, TransportError},
};

const MAX_RETRIES: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetryReason {
    RequestTimeout,
    Http(u16),
    Network,
    ProviderTransient,
    AuthenticationRefresh,
}

impl std::fmt::Display for RetryReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RequestTimeout => f.write_str("request timeout"),
            Self::Http(status) => write!(f, "http {status}"),
            Self::Network => f.write_str("network"),
            Self::ProviderTransient => f.write_str("provider transient"),
            Self::AuthenticationRefresh => f.write_str("authentication refresh"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetryDecision {
    ReturnError,
    RetryAfterExceedsDeadline(Duration),
    Deadline,
    Wait(Duration),
}

impl RetryDecision {
    pub(super) async fn for_deadline(
        self,
        now: Instant,
        finalizer_deadline: Option<Instant>,
        cancel: &CancellationToken,
    ) -> Result<Self, RunError> {
        if let (Self::RetryAfterExceedsDeadline(delay), Some(deadline)) = (self, finalizer_deadline)
            && delay < deadline.saturating_duration_since(now)
        {
            let not_before = now + delay;
            retry_wait(not_before.saturating_duration_since(Instant::now()), cancel)
                .await
                .map_err(|_| RunError::Aborted)?;
            return Ok(Self::Deadline);
        }
        Ok(self)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RetryOutcome {
    pub decision: RetryDecision,
    /// Emitted when retry handling starts, even if there is no time to wait.
    pub reason: Option<RetryReason>,
    pub usage_incomplete: bool,
    pub cache_incomplete: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct RetryPolicy {
    pub enabled: bool,
    pub transport: ApiTransport,
}

impl RetryPolicy {
    /// Native usage is handled by the stream reader; reuse the API backoff only.
    pub(super) fn decide_codex(
        enabled: bool,
        error: &TransportError,
        failure: Option<super::codex_admission::ProviderFailure>,
        retries: u32,
        remaining: Duration,
        retry_after: Option<Duration>,
        random: impl FnOnce() -> f64,
    ) -> (RetryDecision, Option<RetryReason>) {
        use super::codex_admission::ProviderFailure;
        if matches!(error, TransportError::Timeout) && remaining.is_zero() {
            return (RetryDecision::Deadline, None);
        }
        let reason = match failure {
            Some(ProviderFailure::Http(status @ 500..=599)) => RetryReason::Http(status),
            Some(ProviderFailure::Transient) => RetryReason::ProviderTransient,
            Some(ProviderFailure::RateLimited(_)) => RetryReason::Http(429),
            None if matches!(error, TransportError::Timeout) => RetryReason::RequestTimeout,
            None if matches!(error, TransportError::Network) => RetryReason::Network,
            _ => return (RetryDecision::ReturnError, None),
        };
        if !enabled || retries >= MAX_RETRIES {
            return (RetryDecision::ReturnError, None);
        }
        let delay = match failure {
            Some(ProviderFailure::RateLimited(delay)) => Some(delay),
            _ => retry_after,
        }
        .filter(|delay| !delay.is_zero());
        (
            retry_decision(delay, retries, remaining, random),
            Some(reason),
        )
    }

    pub fn decide(
        self,
        error: &TransportError,
        retries: u32,
        remaining: Duration,
        unix_ms: i64,
        dispatched: bool,
        random: impl FnOnce() -> f64,
    ) -> RetryOutcome {
        let compatible = self.transport == ApiTransport::OpenAiCompatible;
        let rejected = compatible && matches!(error, TransportError::Http { status: 429, .. });
        let mut outcome = RetryOutcome {
            decision: RetryDecision::ReturnError,
            reason: None,
            usage_incomplete: false,
            cache_incomplete: compatible && dispatched && !rejected,
        };
        let reason = match error {
            TransportError::Timeout if remaining.is_zero() => {
                outcome.decision = RetryDecision::Deadline;
                outcome.usage_incomplete = true;
                return outcome;
            }
            TransportError::Timeout => RetryReason::RequestTimeout,
            TransportError::Network if compatible => RetryReason::Network,
            TransportError::Http { status, .. } if compatible && error.retryable() => {
                RetryReason::Http(*status)
            }
            _ => return outcome,
        };
        outcome.usage_incomplete = !rejected;
        if retries >= MAX_RETRIES || !self.enabled {
            return outcome;
        }
        outcome.reason = Some(reason);
        outcome.decision =
            retry_decision(http_retry_after(error, unix_ms), retries, remaining, random);
        outcome
    }
}

fn retry_decision(
    retry_after: Option<Duration>,
    retries: u32,
    remaining: Duration,
    random: impl FnOnce() -> f64,
) -> RetryDecision {
    if let Some(delay) = retry_after {
        return if delay < remaining {
            RetryDecision::Wait(delay)
        } else {
            RetryDecision::RetryAfterExceedsDeadline(delay)
        };
    }
    let sample = random();
    let sample = if (0.0..1.0).contains(&sample) {
        sample
    } else {
        0.0
    };
    let delay = Duration::from_millis((sample * f64::from(1000_u32 << retries)).floor() as u64);
    if delay < remaining {
        RetryDecision::Wait(delay)
    } else {
        RetryDecision::Deadline
    }
}

pub(super) fn codex_retry_after(value: &str, unix_ms: i64) -> Option<Duration> {
    let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let millis = if numeric(value)
        || value
            .split_once('.')
            .is_some_and(|(s, f)| numeric(s) && numeric(f))
    {
        value.parse::<f64>().ok()? * 1000.0
    } else {
        use std::sync::LazyLock;
        static DATE_FORMS: LazyLock<regex::RegexSet> = LazyLock::new(|| {
            regex::RegexSet::new([
            r"^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$",
            r"^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), [0-9]{2}-[A-Z][a-z]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$",
            r"^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} (?:[0-9]{2}| [0-9]) [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$",
        ]).expect("constant HTTP-date syntax")
        });
        let syntax = DATE_FORMS.matches(value);
        let date = if syntax.matched(0) {
            chrono::NaiveDateTime::parse_from_str(value, "%a, %d %b %Y %H:%M:%S GMT").ok()?
        } else if syntax.matched(1) {
            // The reference's date parser assigns 00–49 to 2000–2049 and 50–99 to 1950–1999.
            let (_, short) = value.split_once(", ")?;
            let year: u16 = short.get(7..9)?.parse().ok()?;
            let full_year = if year < 50 { 2000 + year } else { 1900 + year };
            let expanded = format!("{}{}{}", short.get(..7)?, full_year, short.get(9..)?);
            chrono::NaiveDateTime::parse_from_str(&expanded, "%d-%b-%Y %H:%M:%S GMT").ok()?
        } else if syntax.matched(2) {
            chrono::NaiveDateTime::parse_from_str(value, "%a %b %e %H:%M:%S %Y").ok()?
        } else {
            return None;
        };
        date.and_utc()
            .timestamp_millis()
            .saturating_sub(unix_ms)
            .max(0) as f64
    };
    (0.0..=60_000.0)
        .contains(&millis)
        .then(|| Duration::from_secs_f64(millis / 1000.0))
}

pub(super) fn http_retry_after(error: &TransportError, unix_ms: i64) -> Option<Duration> {
    let TransportError::Http {
        retry_after: Some(value),
        ..
    } = error
    else {
        return None;
    };
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
        let seconds = value.trim_start_matches('0');
        return (!seconds.is_empty())
            .then(|| Duration::from_secs(seconds.parse().unwrap_or(u64::MAX)));
    }
    let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let millis = date.timestamp_millis().saturating_sub(unix_ms);
    (millis > 0).then(|| Duration::from_millis(millis as u64))
}
