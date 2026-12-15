//! Best-effort lifecycle telemetry scoped to the pending provider future.

use std::{
    future::Future,
    panic::{AssertUnwindSafe, catch_unwind},
    time::Duration,
};

use tokio::time::{Instant, MissedTickBehavior, interval_at};

use super::retry::RetryReason;

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event<'a> {
    InitialTurn {
        agent: &'a str,
        attempt: usize,
        turns: usize,
    },
    Heartbeat {
        agent: &'a str,
        attempt: usize,
        elapsed_ms: u64,
    },
    Retry {
        agent: &'a str,
        attempt: usize,
        reason: RetryReason,
    },
}

pub type RunTelemetry<'run> = dyn for<'a> Fn(Event<'a>) + Send + Sync + 'run;

#[derive(Default)]
pub struct TurnTelemetry<'a> {
    sink: Option<&'a RunTelemetry<'a>>,
    initial_reported: bool,
}

impl<'a> TurnTelemetry<'a> {
    pub fn new(sink: Option<&'a RunTelemetry<'a>>) -> Self {
        Self {
            sink,
            initial_reported: false,
        }
    }

    pub fn completed(&mut self, agent: &str, attempt: usize) {
        if !self.initial_reported {
            self.initial_reported = true;
            self.emit(Event::InitialTurn {
                agent,
                attempt,
                turns: 1,
            });
        }
    }

    pub fn retry(&self, agent: &str, attempt: usize, reason: RetryReason) {
        self.emit(Event::Retry {
            agent,
            attempt,
            reason,
        });
    }

    pub async fn pending<T>(
        &self,
        agent: &str,
        attempt: usize,
        request: impl Future<Output = T>,
    ) -> T {
        if self.sink.is_none() {
            return request.await;
        }
        let started = Instant::now();
        let mut timer = interval_at(started + HEARTBEAT_INTERVAL, HEARTBEAT_INTERVAL);
        timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut request = std::pin::pin!(request);
        loop {
            tokio::select! {
                biased;
                result = &mut request => return result,
                _ = timer.tick() => self.emit(Event::Heartbeat {
                    agent,
                    attempt,
                    elapsed_ms: started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
                }),
            }
        }
    }

    fn emit(&self, event: Event<'_>) {
        if let Some(sink) = self.sink {
            let _ = catch_unwind(AssertUnwindSafe(|| sink(event)));
        }
    }
}
