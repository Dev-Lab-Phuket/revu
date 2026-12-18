#[path = "support/codex_fixture.rs"]
mod fixture;

use std::{fs, sync::Mutex, time::Duration};

use fixture::{
    MODEL, accept, frame, http, message, options, reply_sse, runner, seed_runner_credentials,
};
use revu_core::test_support::TEST_WATCHDOG;
use revu_engine::{
    runner::{
        codex_admission::{ProviderFailure, classify_failure},
        contracts::{Billing, RunError, RunOptions, Runner},
        direct::CodexNotice,
        retry::RetryReason,
        telemetry::Event,
    },
    state::subscription::{Classification, Cooldown, Error, SubscriptionCoordinator},
};
use rusqlite::Connection;
use serde_json::json;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn codex_admission_cooldown_persists_before_slot_release_and_expires_at_reset() {
    let fixture = fixture::CodexFixture::new().unwrap();
    let c = SubscriptionCoordinator::new(&fixture.auth_file, 1).unwrap();
    let peer = SubscriptionCoordinator::new(&fixture.auth_file, 1).unwrap();
    let cancel = CancellationToken::new();
    let mut slot = c
        .admit_with_clock(Duration::ZERO, &cancel, || 1_000)
        .await
        .unwrap();
    let cooldown = slot
        .observe_exhaustion(Classification::Known, None, 1_000, Duration::ZERO, &cancel)
        .await
        .unwrap();
    assert_eq!(
        cooldown,
        Cooldown {
            classification: Classification::Known,
            resets_at: 1_801_000
        }
    );
    assert_eq!(
        peer.cooldown(1_000, Duration::ZERO, &cancel).await,
        Ok(Some(cooldown))
    );
    assert!(
        matches!(peer.admit_with_clock(Duration::ZERO, &cancel, || 1_000).await, Err(Error::Deferred(c)) if c == cooldown)
    );
    slot.release().unwrap();
    assert_eq!(
        peer.cooldown(1_801_000, Duration::ZERO, &cancel).await,
        Ok(None)
    );
    peer.admit_with_clock(Duration::ZERO, &cancel, || 1_801_000)
        .await
        .unwrap()
        .release()
        .unwrap();
}

#[tokio::test]
async fn codex_admission_gate_publication_failure_keeps_uncertainty_after_release() {
    let fixture = fixture::CodexFixture::new().unwrap();
    let c = SubscriptionCoordinator::new(&fixture.auth_file, 1).unwrap();
    let cancel = CancellationToken::new();
    let mut slot = c
        .admit_with_clock(Duration::ZERO, &cancel, || 1_000)
        .await
        .unwrap();
    let blocker = Connection::open(c.gate_path()).unwrap();
    blocker.execute_batch("BEGIN IMMEDIATE").unwrap();
    assert_eq!(
        slot.observe_exhaustion(
            Classification::Known,
            Some(20_000),
            1_000,
            Duration::ZERO,
            &cancel
        )
        .await,
        Err(Error::Busy)
    );
    let barrier = fixture
        .auth_file
        .with_file_name("openai-codex.json.subscription-slot-0-barrier.lock");
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&fs::read(barrier).unwrap()).unwrap(),
        json!({"version":1,"resetsAt":20000})
    );
    drop(slot); // Native transaction rolls back; the independent writes survive.
    drop(blocker);
    assert_eq!(
        c.cooldown(1_000, Duration::ZERO, &cancel).await,
        Ok(Some(Cooldown {
            classification: Classification::Uncertain,
            resets_at: 20_000
        }))
    );
    assert!(matches!(
        c.admit_with_clock(Duration::ZERO, &cancel, || 1_000).await,
        Err(Error::Deferred(Cooldown {
            classification: Classification::Uncertain,
            ..
        }))
    ));
    assert_eq!(c.cooldown(20_000, Duration::ZERO, &cancel).await, Ok(None));
}

#[tokio::test]
async fn codex_admission_direct_retry_after_then_success_sends_two_requests() {
    for (status, retry_reason) in [
        ("429 Too Many Requests", RetryReason::Http(429)),
        ("503 Service Unavailable", RetryReason::Http(503)),
    ] {
        let fixture = fixture::CodexFixture::new().unwrap();
        seed_runner_credentials(&fixture);
        let world = http::Fixture::bind().await;
        let mut runner = runner(&fixture, &world, 300_000, None);
        runner.freeze_routes(&[MODEL]).unwrap();
        let cancel = CancellationToken::new();
        let retries = Mutex::new(Vec::new());
        let telemetry = |event: Event<'_>| {
            if let Event::Retry { reason, .. } = event {
                retries.lock().unwrap().push(reason);
            }
        };
        let serve = async {
            let (mut first, rejected) = accept(&world).await;
            let started = tokio::time::Instant::now();
            http::reply(&mut first, status, "retry-after: 0.075\r\n", b"{}")
                .await
                .unwrap();
            let (mut second, retried) = accept(&world).await;
            assert!(started.elapsed() >= Duration::from_millis(75));
            assert_eq!(rejected.body, retried.body);
            assert_eq!(
                rejected.headers["session_id"],
                retried.headers["session_id"]
            );
            let body = frame(
                json!({"type":"response.completed", "response":{"output":[message("retried")]}}),
            );
            reply_sse(&mut second, &body).await;
            assert!(
                tokio::time::timeout(Duration::from_millis(40), world.accept())
                    .await
                    .is_err()
            );
            Ok(())
        };
        let (result, ()) = tokio::try_join!(
            runner.run(RunOptions {
                transport_retries: true,
                telemetry: Some(&telemetry),
                timeout: TEST_WATCHDOG,
                ..options(&cancel)
            }),
            serve
        )
        .unwrap();
        assert_eq!(result.text, "retried");
        assert_eq!(result.meta.steps, 1);
        assert_eq!(result.meta.usage.turns, 1);
        assert!(!result.meta.usage_complete);
        assert_eq!(retries.into_inner().unwrap(), [retry_reason]);
    }
}

#[tokio::test]
async fn codex_admission_direct_exhaustion_falls_back_only_on_fresh_admission() {
    let fixture = fixture::CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    let world = http::Fixture::bind().await;
    let cancel = CancellationToken::new();
    let mut primary = runner(&fixture, &world, 300_000, None);
    primary.freeze_routes(&[MODEL]).unwrap();
    let primary_signature = primary.signature(MODEL, "reviewer").unwrap();
    let serve = async {
        let (mut socket, request) = accept(&world).await;
        assert_eq!(request.path, "/backend-api/codex/responses");
        http::reply(
            &mut socket,
            "429 Too Many Requests",
            "",
            br#"{"error":{"code":"usage_limit_reached"}}"#,
        )
        .await
        .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(40), world.accept())
                .await
                .is_err()
        );
    };
    let (result, ()) = tokio::join!(
        primary.run(RunOptions {
            transport_retries: true,
            // This exercises quota classification, not a task deadline.
            timeout: TEST_WATCHDOG,
            ..options(&cancel)
        }),
        serve
    );
    let failure = result.unwrap_err();
    assert!(
        matches!(
            failure.kind,
            RunError::CodexExhausted(Classification::Known)
        ),
        "unexpected primary failure: {:?}",
        failure.kind
    );
    assert_eq!(failure.kind.fatal_code(), Some("exhausted"));
    assert_eq!(failure.meta.endpoint.as_deref(), Some("codex"));
    assert_eq!(failure.meta.fallback_from, None);
    assert_eq!(failure.meta.billing, Some(Billing::Subscription));
    primary.freeze_routes(&[MODEL]).unwrap();
    assert_eq!(primary.route(MODEL).unwrap().alias(), "codex");

    let notices = std::sync::Arc::new(Mutex::new(Vec::new()));
    let captured = notices.clone();
    let mut fresh = runner(&fixture, &world, 300_000, None).with_codex_notices(move |notice| {
        if let CodexNotice::Fallback {
            model,
            from,
            to,
            billing,
        } = notice
        {
            captured.lock().unwrap().push((
                model.to_owned(),
                from.to_owned(),
                to.to_owned(),
                billing,
            ));
        }
    });
    fresh.freeze_routes(&[MODEL]).unwrap();
    assert_eq!(
        *notices.lock().unwrap(),
        [(MODEL.into(), "codex".into(), "gateway".into(), Billing::Api)]
    );
    let signature = fresh.signature(MODEL, "reviewer").unwrap();
    assert_ne!(signature, primary_signature);
    let serve = async {
        let (mut socket, request) = accept(&world).await;
        assert_eq!(request.path, "/v1/chat/completions");
        assert!(!request.headers.contains_key("chatgpt-account-id"));
        http::reply(&mut socket, "200 OK", "", br#"{"choices":[{"finish_reason":"stop","message":{"content":"fallback response"}}],"usage":{"prompt_tokens":5,"completion_tokens":2}}"#).await.unwrap();
        Ok(())
    };
    let (result, ()) = tokio::try_join!(
        fresh.run(RunOptions {
            timeout: TEST_WATCHDOG,
            ..options(&cancel)
        }),
        serve
    )
    .unwrap();
    assert_eq!(result.text, "fallback response");
    assert_eq!(result.meta.endpoint.as_deref(), Some("gateway"));
    assert_eq!(result.meta.fallback_from.as_deref(), Some("codex"));
    assert_eq!(result.meta.billing, Some(Billing::Api));
    assert_eq!(
        fresh.execution_signature(MODEL, "reviewer"),
        Some(signature)
    );
}

#[test]
fn codex_admission_classifies_quota_before_shared_retries() {
    let known = json!({"error":{"code":"usage_limit_reached","resets_at":21}});
    let ambiguous = json!({"error":{"code":"insufficient_quota"}});
    assert_eq!(
        classify_failure(Some(429), &known, Some("0"), 1000),
        ProviderFailure::Exhausted {
            classification: Classification::Known,
            reset: Some(21000)
        }
    );
    assert_eq!(
        classify_failure(Some(429), &known, None, 30_000),
        ProviderFailure::Exhausted {
            classification: Classification::Known,
            reset: None
        }
    );
    assert_eq!(
        classify_failure(Some(429), &ambiguous, Some("0"), 1000),
        ProviderFailure::Exhausted {
            classification: Classification::Uncertain,
            reset: None
        }
    );
    for value in [None, Some("invalid"), Some("61")] {
        assert_eq!(
            classify_failure(Some(429), &json!({}), value, 1000),
            ProviderFailure::Exhausted {
                classification: Classification::Uncertain,
                reset: None
            }
        );
    }
}
