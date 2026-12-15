//! Shared request, backoff and finalization time bounds.

use std::{future::Future, time::Duration};

use tokio::time::{Instant, sleep, sleep_until};
use tokio_util::sync::CancellationToken;

use super::{contracts::RunLimit, http::TransportError};

const FINALIZER_GRACE: Duration = Duration::from_secs(60);

pub fn finalizer_deadline(main: Instant, now: Instant, limit: RunLimit) -> Instant {
    let grace = now + FINALIZER_GRACE;
    match limit {
        RunLimit::Cap => main.max(grace),
        RunLimit::Timeout => grace,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct RequestDeadline {
    overall: Instant,
    request: Instant,
}

impl RequestDeadline {
    pub fn new(now: Instant, overall: Instant, request_timeout: Duration) -> Self {
        let duration = request_timeout.min(overall.saturating_duration_since(now));
        Self {
            overall,
            request: now + duration,
        }
    }

    pub fn remaining(self, now: Instant) -> Duration {
        self.request.saturating_duration_since(now)
    }

    pub fn overall_remaining(self, now: Instant) -> Duration {
        self.overall.saturating_duration_since(now)
    }

    /// Cancellation wins over timeout, and an expired timer cannot poll a new request.
    /// Dropping the request drops its response-body reader and any inline telemetry.
    pub async fn run<T>(
        self,
        cancel: &CancellationToken,
        request: impl Future<Output = Result<T, TransportError>>,
    ) -> Result<T, TransportError> {
        if cancel.is_cancelled() {
            return Err(TransportError::Aborted);
        }
        if self.remaining(Instant::now()).is_zero() {
            return Err(TransportError::Timeout);
        }
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(TransportError::Aborted),
            () = sleep_until(self.request) => Err(TransportError::Timeout),
            result = request => result,
        }
    }
}

pub async fn retry_wait(delay: Duration, cancel: &CancellationToken) -> Result<(), TransportError> {
    if delay.is_zero() {
        return if cancel.is_cancelled() {
            Err(TransportError::Aborted)
        } else {
            Ok(())
        };
    }
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(TransportError::Aborted),
        () = sleep(delay) => Ok(()),
    }
}
