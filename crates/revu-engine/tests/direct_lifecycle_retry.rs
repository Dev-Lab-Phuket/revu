#[allow(dead_code)]
#[path = "support/direct_http.rs"]
mod direct_http;

use direct_http::{Fixture, reply};
use revu_core::{config::parse_config, test_support::TestContext, types::UsageGapReason};
use revu_engine::{
    runner::{
        contracts::{RunError, RunOptions, Runner},
        direct::{DirectRunner, create_runner},
    },
    tools::policy::{ToolPolicy, Worktree},
};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const MODEL: &str = "provider/model";
const WAIT: Duration = Duration::from_secs(6);

fn runner(url: &str) -> (TestContext, DirectRunner) {
    let context = TestContext::new().unwrap();
    let config = parse_config(
        &format!(
            r#"
[engine.direct]
models = {{ "{MODEL}" = "gateway" }}
[engine.direct.endpoints.gateway]
transport = "openai-compatible"
base_url = "{url}/v1"
"#
        ),
        Some(&context.home),
        &context.repo,
    )
    .unwrap();
    let mut base = create_runner(
        &config,
        Worktree::bind(&context.repo).unwrap(),
        ToolPolicy::new(&[], None),
        None,
        Box::new(|_| None),
    )
    .unwrap();
    base.freeze_routes(&[MODEL]).unwrap();
    (context, base)
}

fn options(cancel: &CancellationToken) -> RunOptions<'_> {
    RunOptions {
        model: MODEL,
        agent: "reviewer",
        prompt: "synthetic prompt",
        max_turns: Some(3),
        tool_budget: None,
        transport_retries: true,
        telemetry: None,
        timeout: WAIT,
        finalize_on_limit: false,
        write_scope: None,
        cache_key: None,
        variant: None,
        cancel,
    }
}

use revu_engine::runner::{
    http::{ApiTransport, TransportError},
    retry::{RetryDecision, RetryPolicy, RetryReason},
};

const POLICY: RetryPolicy = RetryPolicy {
    enabled: true,
    transport: ApiTransport::OpenAiCompatible,
};
const NOW_MS: i64 = 784_111_777_000;
const ROOM: Duration = Duration::from_secs(10);

fn http(status: u16, retry_after: Option<&str>) -> TransportError {
    TransportError::Http {
        status,
        retry_after: retry_after.map(str::to_owned),
    }
}

#[test]
fn direct_lifecycle_retry_classification_and_budget() {
    for status in [400, 401, 403] {
        let error = http(status, None);
        let result = POLICY.decide(&error, 0, ROOM, NOW_MS, true, || panic!("non-retryable"));
        assert_eq!(error.to_string(), format!("request failed ({status})"));
        assert_eq!(result.decision, RetryDecision::ReturnError);
        assert_eq!(result.reason, None);
        assert!(!result.usage_incomplete);
        assert!(result.cache_incomplete);
    }
    for (error, reason) in [
        (TransportError::Network, RetryReason::Network),
        (http(503, None), RetryReason::Http(503)),
        (TransportError::Timeout, RetryReason::RequestTimeout),
    ] {
        for (prior_retries, expected_ms) in [250, 500, 1000].into_iter().enumerate() {
            let result = POLICY.decide(&error, prior_retries as u32, ROOM, NOW_MS, true, || 0.25);
            assert_eq!(
                result.decision,
                RetryDecision::Wait(Duration::from_millis(expected_ms))
            );
            assert_eq!(result.reason, Some(reason));
            assert!(result.usage_incomplete && result.cache_incomplete);
        }
        let result = POLICY.decide(&error, 3, ROOM, NOW_MS, true, || panic!("retry budget"));
        assert_eq!(result.decision, RetryDecision::ReturnError);
        assert_eq!(result.reason, None);
        let result = RetryPolicy {
            enabled: false,
            ..POLICY
        }
        .decide(&error, 0, ROOM, NOW_MS, true, || panic!("disabled"));
        assert_eq!(result.decision, RetryDecision::ReturnError);
        assert_eq!(result.reason, None);
        assert!(result.usage_incomplete);
    }
    let native = RetryPolicy {
        transport: ApiTransport::Anthropic,
        ..POLICY
    };
    for error in [
        TransportError::Network,
        http(503, None),
        http(429, Some("1")),
    ] {
        let result = native.decide(&error, 0, ROOM, NOW_MS, true, || panic!("native error"));
        assert_eq!(result.decision, RetryDecision::ReturnError);
        assert!(!result.usage_incomplete && !result.cache_incomplete);
    }
}

#[test]
fn direct_lifecycle_retry_after_honors_deadline_and_preserves_http_rejection() {
    for header in ["2", "Sun, 06 Nov 1994 08:49:39 GMT"] {
        let error = http(429, Some(header));
        let two_seconds = Duration::from_secs(2);
        for (remaining, expected) in [
            (ROOM, RetryDecision::Wait(two_seconds)),
            (
                two_seconds,
                RetryDecision::RetryAfterExceedsDeadline(two_seconds),
            ),
            (
                Duration::from_secs(1),
                RetryDecision::RetryAfterExceedsDeadline(two_seconds),
            ),
        ] {
            let result =
                POLICY.decide(&error, 0, remaining, NOW_MS, true, || panic!("header wins"));
            assert_eq!(result.decision, expected);
            assert_eq!(result.reason, Some(RetryReason::Http(429)));
            assert!(!result.usage_incomplete && !result.cache_incomplete);
        }
    }
    for header in ["0", "Sun, 06 Nov 1994 08:49:36 GMT", "bad"] {
        let result = POLICY.decide(
            &http(429, Some(header)),
            0,
            Duration::from_millis(250),
            NOW_MS,
            true,
            || 0.25,
        );
        assert_eq!(result.decision, RetryDecision::Deadline);
    }
}

#[tokio::test]
async fn direct_lifecycle_retry_http_rejections_dispatch_once_and_hide_provider_body() {
    for (status, line) in [
        (400, "400 Bad Request"),
        (401, "401 Unauthorized"),
        (403, "403 Forbidden"),
    ] {
        let fixture = Fixture::bind().await;
        let (_root, mut runner) = runner(&fixture.url());
        let cancel = CancellationToken::new();
        let serve = async {
            let (mut socket, _) = fixture.accept().await;
            reply(
                &mut socket,
                line,
                "",
                b"provider body contains SYNTH_SECRET_MARKER",
            )
            .await
            .unwrap();
        };
        let (result, ()) = tokio::time::timeout(WAIT, async {
            tokio::join!(runner.run(options(&cancel)), serve)
        })
        .await
        .unwrap();
        let failure = result.unwrap_err();
        assert!(
            matches!(failure.kind, RunError::Transport(TransportError::Http { status: actual, .. }) if actual == status)
        );
        assert_eq!(failure.meta.steps, 0);
        assert_eq!(failure.to_string(), format!("request failed ({status})"));
        assert!(!format!("{failure:?}").contains("SYNTH_SECRET_MARKER"));
        assert!(
            tokio::time::timeout(Duration::from_millis(30), fixture.accept())
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn direct_lifecycle_retry_continuation_reuses_tool_results_and_preserves_accounting() {
    use revu_engine::{
        runner::contracts::BoxFuture,
        tools::policy::{ToolContext, ToolHandler},
    };
    use serde_json::{Value, json};
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    struct Read(Arc<AtomicUsize>);
    impl ToolHandler for Read {
        fn call<'a>(
            &'a self,
            name: &'a str,
            _: &'a Value,
            _: &'a ToolContext<'_>,
        ) -> BoxFuture<'a, Value> {
            Box::pin(async move {
                assert_eq!(name, "read_file");
                self.0.fetch_add(1, Ordering::Relaxed);
                json!({"text":"synthetic"})
            })
        }
    }
    let fixture = Fixture::bind().await;
    let root = TestContext::new().unwrap();
    let config = parse_config(
        &format!(
            r#"
[engine.direct]
models = {{ "{MODEL}" = "gateway" }}
[engine.direct.endpoints.gateway]
transport = "openai-compatible"
base_url = "{}/v1"
"#,
            fixture.url()
        ),
        Some(&root.home),
        &root.repo,
    )
    .unwrap();
    let reads = Arc::new(AtomicUsize::new(0));
    let mut base = create_runner(
        &config,
        Worktree::bind(&root.repo).unwrap(),
        ToolPolicy::new(&[], None),
        Some(Box::new(Read(reads.clone()))),
        Box::new(|_| None),
    )
    .unwrap();
    base.freeze_routes(&[MODEL]).unwrap();
    let served = async {
        let (mut normal, _) = fixture.accept().await;
        let usage = json!({"prompt_tokens":50000,"completion_tokens":3000,"prompt_tokens_details":{"cached_tokens":300},"completion_tokens_details":{"reasoning_tokens":2000},"cost":0.01});
        let calls = json!([{"id":"t","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"src/lib.rs\"}"}}]);
        let first = json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":calls},"finish_reason":"tool_calls"}],"usage":usage});
        reply(&mut normal, "200 OK", "", first.to_string().as_bytes())
            .await
            .unwrap();
        let (mut transient, continuation) = fixture.accept().await;
        reply(&mut transient, "503 Service Unavailable", "", b"hidden")
            .await
            .unwrap();
        let (mut retried, again) = fixture.accept().await;
        assert_eq!(continuation.body, again.body);
        assert!(continuation.body.len().div_ceil(3) < 50_000);
        let last = json!({"choices":[{"message":{"content":"answer"},"finish_reason":"stop"}],"usage":usage});
        reply(&mut retried, "200 OK", "", last.to_string().as_bytes())
            .await
            .unwrap();
    };
    let cancel = CancellationToken::new();
    use revu_engine::runner::telemetry::Event;
    let events = std::sync::Mutex::new(Vec::new());
    let observe = |event: Event<'_>| {
        let (turn, message) = match event {
            Event::InitialTurn { attempt, .. } => (attempt, "initial".to_owned()),
            Event::Retry {
                attempt, reason, ..
            } => (attempt, reason.to_string()),
            Event::Heartbeat { .. } => return,
        };
        events.lock().unwrap().push((turn, message));
    };
    let opts = RunOptions {
        telemetry: Some(&observe),
        ..options(&cancel)
    };
    let (result, ()) = tokio::time::timeout(WAIT, async { tokio::join!(base.run(opts), served) })
        .await
        .unwrap();
    let run = result.unwrap();
    assert_eq!(run.text, "answer");
    assert_eq!(run.meta.steps, 2);
    assert_eq!(reads.load(Ordering::Relaxed), 1);
    assert_eq!(run.meta.usage.input, 99_400);
    assert_eq!(run.meta.usage.output, 2000);
    assert_eq!(run.meta.usage.reasoning, 4000);
    assert_eq!(run.meta.usage.first_turn_cache_read, Some(300));
    let gaps = run.meta.usage_gaps.unwrap();
    assert_eq!(gaps.reasons, [(UsageGapReason::Http5xx, 1)].into());
    assert_eq!(gaps.estimated_input_tokens, 50_000);
    assert_eq!(gaps.estimated_output_tokens, 6000);
    assert!(!run.meta.usage_complete);
    assert_eq!(run.meta.usage_details_complete, Some(false));
    assert_eq!(run.meta.cache_read_complete, Some(false));
    assert_eq!(run.meta.cost_reported, None);
    assert_eq!(run.meta.first_step_usage.unwrap().cache_read, 300);
    assert_eq!(
        events.into_inner().unwrap(),
        [(1, "initial".into()), (2, "http 503".into())]
    );
}

#[tokio::test]
async fn direct_lifecycle_retry_disabled_dispatches_once_and_preserves_partial_metadata() {
    let fixture = Fixture::bind().await;
    let (_root, mut runner) = runner(&fixture.url());
    let cancel = CancellationToken::new();
    let serve = async {
        let (mut socket, _) = fixture.accept().await;
        reply(
            &mut socket,
            "503 Service Unavailable",
            "Retry-After: 1\r\n",
            b"",
        )
        .await
        .unwrap();
    };
    let opts = RunOptions {
        transport_retries: false,
        ..options(&cancel)
    };
    let (result, ()) = tokio::time::timeout(Duration::from_millis(750), async {
        tokio::join!(runner.run(opts), serve)
    })
    .await
    .unwrap();
    let error = result.unwrap_err();
    assert!(matches!(
        error.kind,
        RunError::Transport(TransportError::Http { status: 503, .. })
    ));
    assert_eq!(error.meta.steps, 0);
    assert!(!error.meta.usage_complete);
    assert_eq!(error.meta.endpoint.as_deref(), Some("gateway"));
    assert_eq!(error.meta.cache_read_complete, Some(false));
    assert!(
        tokio::time::timeout(Duration::from_millis(30), fixture.accept())
            .await
            .is_err()
    );
}
