use std::{cell::Cell, future::pending, time::Duration};

use revu_engine::runner::{
    contracts::RunLimit,
    deadline::{RequestDeadline, finalizer_deadline, retry_wait},
    http::TransportError,
};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

#[test]
fn direct_lifecycle_deadline_distinguishes_request_and_overall_budget() {
    let now = Instant::now();
    let overall = now + Duration::from_secs(3);
    let request = RequestDeadline::new(now, overall, Duration::from_secs(2));
    let request_end = now + Duration::from_secs(2);
    assert_eq!(request.remaining(request_end), Duration::ZERO);
    assert_eq!(
        request.overall_remaining(request_end),
        Duration::from_secs(1)
    );
    let last = RequestDeadline::new(request_end, overall, Duration::from_secs(2));
    assert_eq!(last.remaining(overall), Duration::ZERO);
    assert_eq!(last.overall_remaining(overall), Duration::ZERO);
    let grace = Duration::from_secs(60);
    let later_overall = overall + grace * 2;
    assert_eq!(
        finalizer_deadline(later_overall, now, RunLimit::Cap),
        later_overall
    );
    assert_eq!(
        finalizer_deadline(overall, request_end, RunLimit::Cap),
        request_end + grace
    );
    assert_eq!(
        finalizer_deadline(later_overall, now, RunLimit::Timeout),
        now + grace
    );
}

#[tokio::test]
async fn direct_lifecycle_cancellation_wins_and_prevents_dispatch() {
    let cancel = CancellationToken::new();
    cancel.cancel();
    let now = Instant::now();
    let deadline = RequestDeadline::new(now, now, Duration::from_secs(1));
    let dispatched = Cell::new(0);
    let result = deadline
        .run(&cancel, async {
            dispatched.set(1);
            Ok(())
        })
        .await;
    assert_eq!(result, Err(TransportError::Aborted));
    assert_eq!(dispatched.get(), 0);
    let cancel = CancellationToken::new();
    let deadline = RequestDeadline::new(now, now + Duration::from_secs(5), Duration::from_secs(2));
    let result = deadline
        .run(&cancel, async {
            dispatched.set(1);
            cancel.cancel();
            pending::<Result<(), TransportError>>().await
        })
        .await;
    assert_eq!(result, Err(TransportError::Aborted));
    assert_eq!(dispatched.get(), 1);
    let cancel = CancellationToken::new();
    let (waited, ()) = tokio::join!(retry_wait(Duration::from_secs(5), &cancel), async {
        tokio::task::yield_now().await;
        cancel.cancel();
    });
    assert_eq!(waited, Err(TransportError::Aborted));
}

#[tokio::test(start_paused = true)]
async fn direct_lifecycle_deadline_classifies_stalled_requests_and_stops_at_the_overall_fence() {
    use revu_engine::runner::{
        http::ApiTransport,
        retry::{RetryDecision, RetryPolicy, RetryReason},
    };
    let now = Instant::now();
    let overall = now + Duration::from_secs(5);
    let cancel = CancellationToken::new();
    let dispatches = Cell::new(0);
    let request = || async {
        dispatches.set(dispatches.get() + 1);
        pending::<Result<(), TransportError>>().await
    };
    let policy = RetryPolicy {
        enabled: true,
        transport: ApiTransport::OpenAiCompatible,
    };
    let first = RequestDeadline::new(now, overall, Duration::from_secs(2));
    let first_error = first.run(&cancel, request()).await.unwrap_err();
    let decision = policy.decide(
        &first_error,
        0,
        first.overall_remaining(Instant::now()),
        0,
        true,
        || 0.5,
    );
    assert_eq!(decision.reason, Some(RetryReason::RequestTimeout));
    assert_eq!(
        decision.decision,
        RetryDecision::Wait(Duration::from_millis(500))
    );
    assert!(decision.usage_incomplete && decision.cache_incomplete);
    retry_wait(Duration::from_millis(500), &cancel)
        .await
        .unwrap();
    let last = RequestDeadline::new(Instant::now(), overall, Duration::from_secs(3));
    let last_error = last.run(&cancel, request()).await.unwrap_err();
    let decision = policy.decide(
        &last_error,
        1,
        last.overall_remaining(Instant::now()),
        0,
        true,
        || panic!("expired run"),
    );
    assert_eq!(decision.decision, RetryDecision::Deadline);
    assert_eq!(decision.reason, None);
    assert_eq!(dispatches.get(), 2);
    assert_eq!(
        last.run(&cancel, request()).await,
        Err(TransportError::Timeout)
    );
    assert_eq!(dispatches.get(), 2);
}
