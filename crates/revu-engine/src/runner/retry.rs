//! Retry decisions for one logical provider turn. A retry never owns tool execution.

use std::time::Duration;

use super::http::{ApiTransport, TransportError};

const MAX_RETRIES: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetryReason {
    RequestTimeout,
    Http(u16),
    Network,
}

impl std::fmt::Display for RetryReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RequestTimeout => f.write_str("request timeout"),
            Self::Http(status) => write!(f, "http {status}"),
            Self::Network => f.write_str("network"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetryDecision {
    ReturnError,
    Deadline,
    Wait(Duration),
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
        if let TransportError::Http {
            retry_after: Some(value),
            ..
        } = error
            && let Some(delay) = retry_after(value, unix_ms)
        {
            if delay < remaining {
                outcome.decision = RetryDecision::Wait(delay);
            }
            return outcome;
        }
        let sample = random();
        let sample = if (0.0..1.0).contains(&sample) {
            sample
        } else {
            0.0
        };
        let delay = Duration::from_millis((sample * f64::from(1000_u32 << retries)).floor() as u64);
        outcome.decision = if delay < remaining {
            RetryDecision::Wait(delay)
        } else {
            RetryDecision::Deadline
        };
        outcome
    }
}

fn retry_after(value: &str, unix_ms: i64) -> Option<Duration> {
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
        let seconds = value.trim_start_matches('0');
        return (!seconds.is_empty())
            .then(|| Duration::from_secs(seconds.parse().unwrap_or(u64::MAX)));
    }
    let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let millis = date.timestamp_millis().saturating_sub(unix_ms);
    (millis > 0).then(|| Duration::from_millis(millis as u64))
}
