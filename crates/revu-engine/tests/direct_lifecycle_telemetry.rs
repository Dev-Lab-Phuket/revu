use std::{sync::Mutex, time::Duration};

use revu_engine::runner::{
    retry::RetryReason,
    telemetry::{Event, TurnTelemetry},
};
use tokio::time::sleep;

#[tokio::test(start_paused = true)]
async fn direct_lifecycle_telemetry_is_request_scoped_and_reports_the_first_completed_turn() {
    let observed = Mutex::new(Vec::new());
    let sink = |event: Event<'_>| {
        let row = match event {
            Event::Heartbeat {
                agent,
                attempt,
                elapsed_ms,
            } => (agent.to_owned(), attempt, format!("heartbeat {elapsed_ms}")),
            Event::Retry {
                agent,
                attempt,
                reason,
            } => (agent.to_owned(), attempt, reason.to_string()),
            Event::InitialTurn {
                agent,
                attempt,
                turns,
            } => (agent.to_owned(), attempt, format!("initial {turns}")),
        };
        observed.lock().unwrap().push(row);
    };
    let mut telemetry = TurnTelemetry::new(Some(&sink));
    let result = telemetry
        .pending("reviewer", 1, async {
            sleep(Duration::from_secs(31)).await;
            Err::<(), _>("scripted failure")
        })
        .await;
    assert_eq!(result, Err("scripted failure"));
    telemetry.retry("reviewer", 1, RetryReason::Http(429));
    sleep(Duration::from_secs(45)).await;
    assert_eq!(observed.lock().unwrap().len(), 3);
    telemetry
        .pending("reviewer", 1, sleep(Duration::from_secs(16)))
        .await;
    telemetry.completed("reviewer", 1);
    telemetry
        .pending("reviewer", 2, sleep(Duration::from_secs(1)))
        .await;
    telemetry.completed("reviewer", 2);
    sleep(Duration::from_secs(45)).await;
    let events = observed.into_inner().unwrap();
    assert_eq!(
        events
            .iter()
            .map(|(agent, attempt, label)| (agent.as_str(), *attempt, label.as_str()))
            .collect::<Vec<_>>(),
        [
            ("reviewer", 1, "heartbeat 15000"),
            ("reviewer", 1, "heartbeat 30000"),
            ("reviewer", 1, "http 429"),
            ("reviewer", 1, "heartbeat 15000"),
            ("reviewer", 1, "initial 1"),
        ]
    );
}

#[tokio::test]
async fn direct_lifecycle_telemetry_callback_failure_does_not_replace_outcome() {
    let sink = |_: Event<'_>| panic!("observer failure");
    let mut telemetry = TurnTelemetry::new(Some(&sink));
    telemetry.retry("reviewer", 1, RetryReason::Network);
    telemetry.completed("reviewer", 1);
    let result = telemetry
        .pending("reviewer", 2, async {
            Err::<(), _>("original request error")
        })
        .await;
    assert_eq!(result, Err("original request error"));
}
