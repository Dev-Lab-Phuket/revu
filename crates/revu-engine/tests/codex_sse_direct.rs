mod support {
    pub mod codex_fixture;
}
use support::codex_fixture as fixture;

use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use fixture::{
    CACHE_KEY, CodexFixture, MODEL, accept, begin_sse, end_sse, frame, http, message, options,
    reply_sse, runner, seed_runner_credentials, sse_chunk,
};
use revu_engine::{
    runner::{
        admission::AdmissionGuards,
        contracts::{BoxFuture, RunError, RunLimit, Runner},
        http::TransportError,
    },
    stages::walkthrough::run_walkthrough,
    tools::policy::{ToolContext, ToolHandler},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn rotation_reply() -> (String, String) {
    use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
    let payload = STANDARD_NO_PAD
        .encode(br#"{"https://api.openai.com/auth":{"chatgpt_account_id":"account-canary-789"}}"#);
    let bearer = format!("x.{payload}.x");
    let reply =
        json!({"access_token": bearer, "refresh_token": "synthetic-rotation", "expires_in": 3600});
    (bearer, reply.to_string())
}

async fn assert_no_request(world: &http::Fixture) {
    assert!(
        tokio::time::timeout(Duration::from_millis(40), world.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn codex_sse_rotation_save_failure_is_fatal_without_dispatch_or_fallback() {
    use std::{fs, os::unix::fs::PermissionsExt};

    let fixture = CodexFixture::new().unwrap();
    fixture.seed_credentials(br#"{"access":"old","refresh":"synthetic-original","expires":0,"accountId":"synthetic-owner"}"#).unwrap();
    let before = fs::read(&fixture.auth_file).unwrap();
    let dir = fixture.auth_file.parent().unwrap();
    let world = http::Fixture::bind().await;
    let mut runner = runner(&fixture, &world, 300_000, None);
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let mut opts = options(&cancel);
    opts.transport_retries = true;
    let (result, ()) = tokio::join!(runner.run(opts), async {
        let (mut exchange, request) = accept(&world).await;
        assert_eq!(request.path, "/oauth/token");
        fs::set_permissions(dir, fs::Permissions::from_mode(0o750)).unwrap();
        cancel.cancel();
        http::reply(&mut exchange, "200 OK", "", rotation_reply().1.as_bytes())
            .await
            .unwrap();
    });
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
    let failure = result.unwrap_err();
    assert_eq!(failure.kind.fatal_code(), Some("auth"));
    assert_eq!(
        failure.to_string(),
        "Could not save rotated Codex credentials; check private storage and run `revu auth login openai-codex`"
    );
    assert_eq!(fs::read(&fixture.auth_file).unwrap(), before);
    assert_no_request(&world).await;
}

#[tokio::test]
async fn codex_sse_revalidates_credentials_after_waiting_for_a_slot() {
    use revu_engine::runner::{
        codex_admission::{AdmissionError, Classification, SubscriptionCoordinator},
        codex_auth_lock::CodexAuthMutation,
        codex_credentials::CodexExecutionContext,
        codex_lifecycle::{CodexTask, CodexTurn},
        codex_route::CodexHost,
        http::HttpClient,
        routing::TrustedRoutes,
        usage::UsageAccumulator,
    };
    use revu_engine::state::subscription::unix_ms;
    use std::sync::{Arc, atomic::AtomicI64};
    use tokio::{sync::Notify, time::Instant};
    for change in ["logout", "replace", "expire", "expire-with-cooldown"] {
        let fixture = CodexFixture::new().unwrap();
        seed_runner_credentials(&fixture);
        let world = http::Fixture::bind().await;
        let config = revu_core::config::parse_config(
            &format!(
                r#"
[engine.direct.endpoints.codex]
transport = "openai-codex"
auth_file = {:?}
max_concurrency = 1
[engine.direct.endpoints.codex.model_map]
"fixture/review" = "gpt-5.1-codex-mini"
"#,
                fixture.auth_file
            ),
            Some(&fixture.context.home),
            &fixture.context.repo,
        )
        .unwrap();
        let host = CodexHost::new(
            &config,
            fixture.context.home.clone(),
            Some(&fixture.context.repo),
            CodexExecutionContext::OwnerLocal,
        );
        let route = TrustedRoutes::from_config(&config)
            .explicit_codex(MODEL, "codex")
            .unwrap();
        let store = host.store(route.endpoint()).unwrap();
        let clock = Arc::new(AtomicI64::new(unix_ms()));
        let initial_read = Arc::new(Notify::new());
        let client = HttpClient::with_codex_fixture_origin(&world.url())
            .unwrap()
            .with_codex_fixture_clock({
                let (clock, initial_read) = (clock.clone(), initial_read.clone());
                move || {
                    initial_read.notify_one();
                    clock.load(Ordering::Relaxed)
                }
            });
        let mut task = CodexTask::new(&host, &route, Arc::new(client)).unwrap();
        let slots = SubscriptionCoordinator::new(&fixture.auth_file, 1).unwrap();
        let cancel = CancellationToken::new();
        let wait = Duration::from_secs(3);
        let deadline = Instant::now() + wait;
        let occupied = slots.admit(wait, &cancel).await.unwrap();
        let body = json!({"prompt_cache_key": task.session()});
        let mut usage = UsageAccumulator::default();
        let run = task.complete(
            CodexTurn {
                route: &route,
                body: &body,
                deadline,
                reserved_deadline: None,
                cancel: &cancel,
                retries: false,
                on_retry: None,
                on_protocol: None,
            },
            &mut usage,
        );
        let (result, ()) = tokio::join!(run, async {
            tokio::time::timeout(wait, initial_read.notified())
                .await
                .unwrap();
            let lock = CodexAuthMutation::acquire(&store, deadline, &cancel)
                .await
                .unwrap();
            let mut replacement = lock.snapshot().unwrap().unwrap().credentials;
            let mut bearer = "synthetic-replacement".to_owned();
            match change {
                "logout" => lock.logout().unwrap(),
                "replace" => {
                    replacement.access = bearer.clone();
                    lock.write(&replacement).unwrap();
                }
                _ => clock.store(replacement.expires as i64, Ordering::Relaxed),
            }
            lock.finish::<_, revu_engine::runner::codex_auth_lock::LockError>(Ok(()))
                .await
                .unwrap();
            occupied.release().unwrap();
            if change == "logout" {
                return;
            }
            if matches!(change, "expire" | "expire-with-cooldown") {
                let (mut exchange, request) = accept(&world).await;
                assert_eq!(request.path, "/oauth/token");
                let mut lease = slots
                    .admit(Duration::from_millis(200), &cancel)
                    .await
                    .unwrap();
                if change == "expire-with-cooldown" {
                    lease
                        .observe_exhaustion(Classification::Known, None, unix_ms(), wait, &cancel)
                        .await
                        .unwrap();
                }
                let (rotated, reply) = rotation_reply();
                bearer = rotated;
                http::reply(&mut exchange, "200 OK", "", reply.as_bytes())
                    .await
                    .unwrap();
                lease.release().unwrap();
                if change == "expire-with-cooldown" {
                    return;
                }
            }
            let (mut socket, request) = accept(&world).await;
            assert_eq!(request.path, "/backend-api/codex/responses");
            assert_eq!(request.headers["authorization"], format!("Bearer {bearer}"));
            reply_sse(
                &mut socket,
                &frame(json!({"type":"response.completed", "response":{"output":[message("ok")]}})),
            )
            .await;
        });
        if change == "expire-with-cooldown" {
            let error = result.err().unwrap();
            assert!(matches!(
                error,
                RunError::SubscriptionAdmission(AdmissionError::Deferred(_))
            ));
            assert_eq!(error.fatal_code(), Some("exhausted"));
            assert_eq!(
                store.snapshot().unwrap().unwrap().credentials.access,
                rotation_reply().0
            );
            let reset = slots
                .cooldown(unix_ms(), wait, &cancel)
                .await
                .unwrap()
                .unwrap()
                .resets_at;
            slots
                .admit_with_clock(wait, &cancel, move || reset)
                .await
                .unwrap()
                .release()
                .unwrap();
        } else {
            if change == "logout" {
                assert!(matches!(result, Err(RunError::CodexAuth)));
                assert!(!fixture.auth_file.exists());
            } else {
                assert!(result.is_ok());
            }
            slots.admit(wait, &cancel).await.unwrap().release().unwrap();
        }
        assert_no_request(&world).await;
    }
}

#[tokio::test]
async fn codex_sse_direct_returns_typed_auth_without_misclassifying_protocol_errors() {
    let fixture = CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    let world = http::Fixture::bind().await;
    let mut runner = runner(&fixture, &world, 300_000, None);
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let serve = async {
        let (mut socket, request) = accept(&world).await;
        assert_eq!(request.path, "/backend-api/codex/responses");
        http::reply(
            &mut socket,
            "401 Unauthorized",
            "content-type: application/json\r\n",
            br#"{"error":{"message":"arbitrary private provider text"}}"#,
        )
        .await
        .unwrap();
    };
    let (failure, ()) = tokio::join!(runner.run(options(&cancel)), serve);
    let failure = failure.unwrap_err();
    assert!(matches!(failure.kind, RunError::CodexAuth));
    assert_eq!(failure.kind.fatal_code(), Some("auth"));
    assert_eq!(failure.meta.endpoint.as_deref(), Some("codex"));
    assert!(!failure.meta.usage_complete);
    assert_eq!(failure.meta.steps, 0);
    const AUTH_MESSAGE: &str = "ChatGPT login expired; run `revu auth login openai-codex`";
    assert_eq!(failure.to_string(), AUTH_MESSAGE);
    assert_eq!(
        RunError::from(TransportError::Protocol(AUTH_MESSAGE)).fatal_code(),
        None
    );
}

#[tokio::test]
async fn stages_documentation_equivalence_walkthrough_propagates_auth_from_admitted_direct() {
    let fixture = CodexFixture::new().unwrap();
    let world = http::Fixture::bind().await;
    let dispatched = AtomicUsize::new(0);
    let on_dispatch = || {
        dispatched.fetch_add(1, Ordering::Relaxed);
    };
    let mut runner = runner(&fixture, &world, 300_000, None).with_admission(AdmissionGuards {
        on_dispatch: Some(&on_dispatch),
        ..AdmissionGuards::default()
    });
    runner.freeze_routes(&[MODEL]).unwrap();
    let input = serde_json::from_value(json!({
        "repo":"fixture/revu", "cwd":fixture.context.repo, "mode":"branch",
        "base_sha":"a".repeat(40), "head_sha":"b".repeat(40),
        "changed_files":["file.txt"], "hunks":[]
    }))
    .unwrap();
    let failure = run_walkthrough(
        &input,
        &mut runner,
        MODEL,
        "pinned comparison",
        Duration::from_secs(3),
        &CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert!(matches!(failure.kind, RunError::CodexAuth));
    assert_eq!(failure.meta.endpoint.as_deref(), Some("codex"));
    assert_eq!(failure.meta.steps, 0);
    assert_eq!(dispatched.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn codex_sse_direct_native_history_and_affinity() {
    let fixture = CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    std::fs::write(
        fixture.context.repo.join("file.txt"),
        "fixture-content-marker\n",
    )
    .unwrap();
    let world = http::Fixture::bind().await;
    let mut runner = runner(&fixture, &world, 300_000, None);
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let serve = async {
        let (mut first, captured) = accept(&world).await;
        assert_eq!(captured.method, "POST");
        let first_body: Value = serde_json::from_slice(&captured.body).unwrap();
        let session = first_body["prompt_cache_key"].as_str().unwrap();
        assert_eq!(session, CACHE_KEY);
        assert_eq!(captured.path, "/backend-api/codex/responses");
        assert_eq!(
            captured.headers["authorization"],
            format!("Bearer {}", "access-canary-123")
        );
        assert_eq!(captured.headers["chatgpt-account-id"], "account-canary-789");
        for (header, expected) in [
            ("originator", "revu"),
            ("user-agent", "revu"),
            ("openai-beta", "responses=experimental"),
            ("accept", "text/event-stream"),
            ("content-type", "application/json"),
            ("session_id", session),
            ("x-client-request-id", session),
        ] {
            assert_eq!(captured.headers[header], expected);
        }
        assert_eq!(first_body["model"], "gpt-5.1-codex-mini");
        assert_eq!(
            first_body["input"],
            json!([{"role":"user","content":[{"type":"input_text","text":"review fixture"}]}])
        );
        assert_eq!(
            first_body["reasoning"],
            json!({"effort":"medium","summary":"auto"})
        );
        assert_eq!(
            first_body["include"],
            json!(["reasoning.encrypted_content"])
        );
        assert_eq!(first_body["store"], false);
        assert_eq!(first_body["stream"], true);
        assert_eq!(first_body["tool_choice"], "auto");
        assert_eq!(first_body["parallel_tool_calls"], true);
        assert!(
            first_body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == "read_file"
                    && t["type"] == "function"
                    && t.get("strict") == Some(&Value::Null))
        );
        let call = json!({"type":"function_call","name":"read_file","id":"item-fixture","call_id":"call-fixture","arguments":"{\"path\":\"file.txt\"}"});
        let reasoning = json!({"type":"reasoning","id":"reason-fixture","summary":[],"encrypted_content":"opaque-reasoning-fixture"});
        let mut body = frame(json!({"type":"response.output_item.added","item":call}));
        body += &frame(json!({"type":"response.output_item.done","item":call}));
        body += &frame(
            json!({"type":"response.completed","response":{"output":[reasoning,call],"usage":measured_usage()}}),
        );
        begin_sse(&mut first).await.unwrap();
        let (head, tail) = body.as_bytes().split_at(7);
        sse_chunk(&mut first, head).await.unwrap();
        sse_chunk(&mut first, tail).await.unwrap();
        end_sse(&mut first).await.unwrap();
        let (mut second, captured) = accept(&world).await;
        let second_body: Value = serde_json::from_slice(&captured.body).unwrap();
        assert_eq!(captured.headers["session_id"], session);
        assert_eq!(captured.headers["x-client-request-id"], session);
        for key in ["model", "instructions", "tools", "prompt_cache_key"] {
            assert_eq!(second_body[key], first_body[key]);
        }
        assert_eq!(second_body["input"][1], reasoning);
        assert_eq!(second_body["input"][2], call);
        let result = &second_body["input"][3];
        assert_eq!(result["type"], "function_call_output");
        assert_eq!(result["call_id"], "call-fixture");
        assert!(
            result["output"]
                .as_str()
                .unwrap()
                .contains("fixture-content-marker")
        );
        let body = frame(
            json!({"type":"response.completed","response":{"output":[message("review completed")],"usage":{"input_tokens":20,"input_tokens_details":{"cached_tokens":5,"cache_write_tokens":0},"output_tokens":3,"output_tokens_details":{"reasoning_tokens":0}}}}),
        );
        http::reply(
            &mut second,
            "200 OK",
            "content-type: text/event-stream\r\n",
            body.as_bytes(),
        )
        .await
        .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(40), world.accept())
                .await
                .is_err()
        );
    };
    let result = tokio::try_join!(runner.run(options(&cancel)), async {
        serve.await;
        Ok(())
    });
    let (result, ()) = result.unwrap();
    assert_eq!(result.text, "review completed");
    assert_eq!(result.meta.steps, 2);
    assert_eq!(result.meta.usage.first_turn_cache_read, Some(3));
    assert_eq!(result.meta.usage.cache_read, 8);
    assert!(result.meta.usage_complete);
    let first_step = result.meta.first_step_usage.unwrap();
    assert_eq!(first_step.cache_read, 3);
    assert_eq!(first_step.turns, 1);
}

fn measured_usage() -> Value {
    json!({"input_tokens":21,"input_tokens_details":{"cached_tokens":3,"cache_write_tokens":2},
        "output_tokens":7,"output_tokens_details":{"reasoning_tokens":1}})
}

fn tool_call() -> Value {
    json!({"type":"function_call", "id":"item-final", "call_id":"call-final", "name":"read_file", "arguments":"{\"path\":\"file.txt\"}"})
}

struct ToolSpy(std::sync::Arc<AtomicUsize>);

impl ToolHandler for ToolSpy {
    fn call<'a>(
        &'a self,
        _: &'a str,
        _: &'a Value,
        _: &'a ToolContext<'_>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            self.0.fetch_add(1, Ordering::Relaxed);
            json!({"ok":true})
        })
    }
}

#[tokio::test(start_paused = true)]
async fn codex_sse_task_timeout_finalizes_with_stable_tools_but_never_dispatches() {
    let fixture = CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    let world = http::Fixture::bind().await;
    let handled = std::sync::Arc::new(AtomicUsize::new(0));
    let mut runner = runner(
        &fixture,
        &world,
        300_000,
        Some(Box::new(ToolSpy(handled.clone()))),
    );
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let task_timeout = Duration::from_secs(20);
    // Hold the paused clock through admission and socket I/O so the regular
    // request reaches the server before the exploration cutoff.
    let (release_clock, hold_clock) = std::sync::mpsc::channel();
    let clock_guard =
        tokio::task::spawn_blocking(move || hold_clock.recv_timeout(Duration::from_secs(10)));
    let serve = async {
        let (_stalled, first) = accept(&world).await;
        let first: Value = serde_json::from_slice(&first.body).unwrap();
        assert_eq!(first["tool_choice"], "auto");
        let cutoff = tokio::time::Instant::now() + task_timeout * 4 / 5;
        tokio::time::advance(task_timeout * 4 / 5).await;
        let (mut finalizer, final_request) = accept(&world).await;
        assert_eq!(tokio::time::Instant::now(), cutoff);
        let final_request: Value = serde_json::from_slice(&final_request.body).unwrap();
        assert_eq!(final_request["tools"], first["tools"]);
        assert!(
            final_request["tools"]
                .as_array()
                .is_some_and(|tools| !tools.is_empty())
        );
        assert_eq!(final_request["tool_choice"], "none");
        assert_eq!(final_request["input"].as_array().unwrap().len(), 2);
        let call = tool_call();
        let body = frame(json!({"type":"response.output_item.added", "item":call}))
            + &frame(json!({"type":"response.output_item.done", "item":call}))
            + &frame(
                json!({"type":"response.completed", "response":{"output":[call, message("final answer")]}}),
            );
        reply_sse(&mut finalizer, &body).await;
        Ok(())
    };
    let (result, ()) = tokio::try_join!(
        runner.run(revu_engine::runner::contracts::RunOptions {
            timeout: task_timeout,
            finalize_on_limit: true,
            ..options(&cancel)
        }),
        serve
    )
    .unwrap();
    release_clock.send(()).unwrap();
    clock_guard.await.unwrap().unwrap();
    assert_eq!(result.text, "final answer");
    assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
    assert_eq!(result.meta.steps, 1);
    assert!(!result.meta.finalizer_timed_out);
    assert!(result.meta.evidence.entries().is_empty());
    assert_eq!(handled.load(Ordering::Relaxed), 0);
}

#[tokio::test(start_paused = true)]
async fn codex_sse_retry_after_delays_the_reserved_final_answer() {
    use revu_engine::runner::telemetry::Event;
    use tokio::time::{Instant, advance};

    let fixture = CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    let world = http::Fixture::bind().await;
    let mut runner = runner(&fixture, &world, 300_000, None);
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let start = Instant::now();
    let checkpoint = Duration::from_secs(85);
    let retry_observed = tokio::sync::Notify::new();
    let checkpoint_reached = tokio::sync::Notify::new();
    let heartbeat = AtomicUsize::new(0);
    let telemetry = |event: Event<'_>| match event {
        Event::Retry { .. } => retry_observed.notify_one(),
        Event::Heartbeat { elapsed_ms, .. } if start.elapsed() == checkpoint => {
            heartbeat.store(elapsed_ms as usize, Ordering::Relaxed);
            checkpoint_reached.notify_one();
        }
        _ => {}
    };
    let (release_clock, hold_clock) = std::sync::mpsc::channel();
    let clock_guard =
        tokio::task::spawn_blocking(move || hold_clock.recv_timeout(Duration::from_secs(10)));
    let serve = async {
        let (mut socket, request) = accept(&world).await;
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body["tool_choice"], "auto");
        advance(Duration::from_secs(70)).await;
        http::reply(
            &mut socket,
            "429 Too Many Requests",
            "content-type: application/json\r\nretry-after: 20\r\n",
            br#"{"error":{"code":"rate_limit_exceeded"}}"#,
        )
        .await
        .unwrap();
        retry_observed.notified().await;
        advance(checkpoint - start.elapsed()).await;
        tokio::select! {
            _ = accept(&world) => panic!("early finalizer request"),
            () = checkpoint_reached.notified() => {
                // An early finalizer would have started its own heartbeat clock at 70s.
                assert_eq!(heartbeat.load(Ordering::Relaxed), 85_000);
            }
        }
        advance(Duration::from_secs(5)).await;
        let (mut finalizer, request) = accept(&world).await;
        assert_eq!(start.elapsed(), Duration::from_secs(90));
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body["tool_choice"], "none");
        reply_sse(&mut finalizer, &frame(
            json!({"type":"response.completed", "response":{"output":[message("final answer")]}}),
        )).await;
        Ok(())
    };
    let (result, ()) = tokio::try_join!(
        runner.run(revu_engine::runner::contracts::RunOptions {
            timeout: Duration::from_secs(100),
            finalize_on_limit: true,
            transport_retries: true,
            telemetry: Some(&telemetry),
            ..options(&cancel)
        }),
        serve,
    )
    .unwrap();
    release_clock.send(()).unwrap();
    clock_guard.await.unwrap().unwrap();
    assert_eq!(result.text, "final answer");
    assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
    assert_eq!(result.meta.steps, 1);
}

#[tokio::test(start_paused = true)]
async fn codex_http_date_retry_after_uses_failure_time_and_original_deadline() {
    use revu_engine::runner::telemetry::Event;
    use tokio::time::{Instant, advance};

    for (second, header) in [
        (45, "Mon, 01 Jan 2024 00:00:45 GMT"),
        (50, "Mon, 01 Jan 2024 00:00:50 GMT"),
        (51, "Mon, 01 Jan 2024 00:00:51 GMT"),
    ] {
        let mut fixture = CodexFixture::new().unwrap();
        seed_runner_credentials(&fixture);
        let world = http::Fixture::bind().await;
        let start = Instant::now();
        // Midnight on 1 Jan 2024, advanced by the same clock as the run budget.
        fixture.clock_epoch = Some((1_704_067_200_000, start));
        let mut runner = runner(&fixture, &world, 300_000, None);
        runner.freeze_routes(&[MODEL]).unwrap();
        let cancel = CancellationToken::new();
        let retry_observed = tokio::sync::Notify::new();
        let telemetry = |event: Event<'_>| {
            if matches!(event, Event::Retry { .. }) {
                retry_observed.notify_one();
            }
        };
        // Keep the paused runtime from auto-advancing while waiting for loopback I/O.
        let (release_clock, hold_clock) = std::sync::mpsc::channel();
        let clock_guard =
            tokio::task::spawn_blocking(move || hold_clock.recv_timeout(Duration::from_secs(10)));
        let mut requests = 0;
        let serve = async {
            let (mut socket, request) = accept(&world).await;
            requests += 1;
            assert_eq!(start.elapsed(), Duration::ZERO);
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["tool_choice"], "auto");
            advance(Duration::from_secs(35)).await;
            http::reply(
                &mut socket,
                "429 Too Many Requests",
                &format!("content-type: application/json\r\nretry-after: {header}\r\n"),
                br#"{"error":{"code":"rate_limit_exceeded"}}"#,
            )
            .await
            .unwrap();
            retry_observed.notified().await;
            if second == 45 {
                advance(Duration::from_secs(10)).await;
            }
            let (mut finalizer, request) = accept(&world).await;
            requests += 1;
            assert_eq!(second, 45, "no follow-up at or beyond the deadline");
            assert_eq!(start.elapsed(), Duration::from_secs(second));
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["tool_choice"], "none");
            reply_sse(&mut finalizer, &frame(
                json!({"type":"response.completed", "response":{"output":[message("final answer")]}}),
            )).await;
            let _ = accept(&world).await;
            panic!("unexpected extra request");
        };
        let result = tokio::select! {
            result = runner.run(revu_engine::runner::contracts::RunOptions {
                timeout: Duration::from_secs(50),
                finalize_on_limit: true,
                transport_retries: true,
                telemetry: Some(&telemetry),
                ..options(&cancel)
            }) => result,
            () = serve => unreachable!(),
        };
        release_clock.send(()).unwrap();
        clock_guard.await.unwrap().unwrap();
        if second == 45 {
            let result = result.unwrap();
            assert_eq!(result.text, "final answer");
            assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
            assert!(!result.meta.finalizer_timed_out);
            assert_eq!(requests, 2);
        } else {
            assert!(matches!(
                result.unwrap_err().kind,
                RunError::Transport(TransportError::Protocol("Codex request rate_limit"))
            ));
            assert_eq!(start.elapsed(), Duration::from_secs(35));
            assert_eq!(requests, 1);
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum RefreshCase {
    Finalize,
    Retry,
    TaskDeadline,
    Cancel,
    NoReserve,
    Rejected,
}

async fn reactive_refresh_at_cutoff(case: RefreshCase) {
    use tokio::time::{Instant, advance};

    let fixture = CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    let world = http::Fixture::bind().await;
    let mut runner = runner(&fixture, &world, 300_000, None);
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let start = Instant::now();
    let reserve = !matches!(case, RefreshCase::NoReserve);
    let expected_choice = match case {
        RefreshCase::Finalize => Some("none"),
        RefreshCase::Retry => Some("auto"),
        _ => None,
    };
    let refresh_at = Duration::from_secs(if reserve { 15 } else { 19 });
    let reply_at = match case {
        RefreshCase::Retry => Duration::from_millis(15_500),
        RefreshCase::TaskDeadline | RefreshCase::NoReserve => Duration::from_secs(21),
        _ => Duration::from_secs(17),
    };
    let (access, token_reply) = rotation_reply();

    // Keep paused time stable during loopback I/O, advancing only at the
    // checkpoints below. The original task deadline is 20s, cutoff 16s.
    let (release_clock, hold_clock) = std::sync::mpsc::channel();
    let clock_guard =
        tokio::task::spawn_blocking(move || hold_clock.recv_timeout(Duration::from_secs(10)));
    let serve = async {
        let (mut first, request) = accept(&world).await;
        assert_eq!(request.path, "/backend-api/codex/responses");
        assert_eq!(request.headers["authorization"], "Bearer access-canary-123");
        let first_body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(first_body["tool_choice"], "auto");
        advance(refresh_at).await;
        match case {
            RefreshCase::Retry => {
                use revu_engine::runner::http::MAX_RESPONSE_BYTES;
                let _ = http::reply(
                    &mut first,
                    "403 Forbidden",
                    "",
                    &vec![b'x'; MAX_RESPONSE_BYTES + 1],
                )
                .await;
            }
            RefreshCase::Finalize => {
                use tokio::io::AsyncWriteExt;
                first.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{").await.unwrap();
            }
            _ => http::reply(&mut first, "401 Unauthorized", "", b"{}")
                .await
                .unwrap(),
        }
        drop(first);
        let (mut refresh, request) = accept(&world).await;
        assert_eq!(request.path, "/oauth/token");
        assert!(
            String::from_utf8_lossy(&request.body).contains("refresh_token=refresh-canary-456")
        );

        assert_eq!(start.elapsed(), refresh_at);
        advance(reply_at - refresh_at).await;
        if matches!(case, RefreshCase::Cancel) {
            cancel.cancel();
        }
        if matches!(case, RefreshCase::Rejected) {
            http::reply(
                &mut refresh,
                "400 Bad Request",
                "content-type: application/json\r\n",
                b"{}",
            )
            .await
            .unwrap();
        } else if !matches!(case, RefreshCase::TaskDeadline | RefreshCase::NoReserve) {
            http::reply(
                &mut refresh,
                "200 OK",
                "content-type: application/json\r\n",
                token_reply.as_bytes(),
            )
            .await
            .unwrap();
        }
        if let Some(choice) = expected_choice {
            let (mut next, request) = accept(&world).await;
            assert_eq!(start.elapsed(), reply_at);
            assert_eq!(request.path, "/backend-api/codex/responses");
            assert_eq!(request.headers["authorization"], format!("Bearer {access}"));
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["tool_choice"], choice);
            assert_eq!(body["tools"], first_body["tools"]);
            reply_sse(&mut next, &frame(json!({"type":"response.completed", "response":{"output":[message("valid answer")], "usage":measured_usage()}}))).await;
        }
        // Leave a stalled refresh socket open until the run returns, so a
        // deadline test cannot accidentally pass due to a closed connection.
        refresh
    };
    let run = runner.run(revu_engine::runner::contracts::RunOptions {
        agent: if reserve { "reviewer" } else { "verifier" },
        timeout: Duration::from_secs(20),
        finalize_on_limit: reserve,
        transport_retries: true,
        ..options(&cancel)
    });
    let (result, _refresh) = if expected_choice.is_some() {
        let (result, refresh) = tokio::try_join!(run, async { Ok(serve.await) }).unwrap();
        (Ok(result), refresh)
    } else {
        tokio::join!(run, serve)
    };
    assert_eq!(start.elapsed(), reply_at);
    release_clock.send(()).unwrap();
    clock_guard.await.unwrap().unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(40), world.accept())
            .await
            .is_err(),
        "unexpected extra request: {case:?}"
    );
    match case {
        RefreshCase::Finalize | RefreshCase::Retry => {
            let result = result.unwrap();
            assert_eq!(result.text, "valid answer");
            assert_eq!(
                result.meta.limit,
                matches!(case, RefreshCase::Finalize).then_some(RunLimit::Timeout)
            );
            assert_eq!(result.meta.steps, 1);
            assert!(!result.meta.finalizer_timed_out);
        }
        _ => {
            let failure = result.unwrap_err();
            assert_eq!(failure.meta.steps, 0);
            match case {
                RefreshCase::TaskDeadline | RefreshCase::NoReserve => {
                    assert!(matches!(failure.kind, RunError::Limit(RunLimit::Timeout)));
                    assert_eq!(failure.meta.finalizer_timed_out, reserve);
                }
                RefreshCase::Cancel => assert!(matches!(failure.kind, RunError::Aborted)),
                RefreshCase::Rejected => {
                    assert!(matches!(failure.kind, RunError::CodexAuth));
                    assert_eq!(failure.meta.limit, None);
                }
                _ => unreachable!(),
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn codex_refresh_crossing_exploration_cutoff_finalizes_with_rotated_credentials() {
    reactive_refresh_at_cutoff(RefreshCase::Finalize).await;
}

#[tokio::test(start_paused = true)]
async fn codex_refresh_before_exploration_cutoff_retries_exploration() {
    reactive_refresh_at_cutoff(RefreshCase::Retry).await;
}

#[tokio::test(start_paused = true)]
async fn codex_refresh_cannot_exceed_original_task_deadline() {
    reactive_refresh_at_cutoff(RefreshCase::TaskDeadline).await;
}

#[tokio::test(start_paused = true)]
async fn codex_refresh_cancellation_after_exploration_cutoff_aborts() {
    reactive_refresh_at_cutoff(RefreshCase::Cancel).await;
}

#[tokio::test(start_paused = true)]
async fn codex_refresh_without_reserve_keeps_task_deadline() {
    reactive_refresh_at_cutoff(RefreshCase::NoReserve).await;
}

#[tokio::test(start_paused = true)]
async fn codex_refresh_rejected_after_exploration_cutoff_remains_fatal() {
    reactive_refresh_at_cutoff(RefreshCase::Rejected).await;
}

#[tokio::test]
async fn codex_sse_endpoint_timeout_is_not_a_task_limit() {
    let fixture = CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    let world = http::Fixture::bind().await;
    let mut runner = runner(&fixture, &world, 250, None);
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let serve = async {
        let (_stalled, _) = accept(&world).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(450), world.accept())
                .await
                .is_err()
        );
    };
    let (result, ()) = tokio::join!(
        runner.run(revu_engine::runner::contracts::RunOptions {
            finalize_on_limit: true,
            ..options(&cancel)
        }),
        serve
    );
    let failure = result.unwrap_err();
    assert!(matches!(
        failure.kind,
        RunError::Transport(TransportError::Timeout)
    ));
    assert_eq!(failure.meta.limit, None);
    assert_eq!(failure.meta.steps, 0);
}

#[tokio::test]
async fn codex_sse_cancellation_retains_measured_tokens_without_dispatch_or_completed_turn() {
    use tokio::io::AsyncReadExt as _;

    let fixture = CodexFixture::new().unwrap();
    seed_runner_credentials(&fixture);
    let world = http::Fixture::bind().await;
    let handled = std::sync::Arc::new(AtomicUsize::new(0));
    let mut runner = runner(
        &fixture,
        &world,
        300_000,
        Some(Box::new(ToolSpy(handled.clone()))),
    );
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let serve = async {
        let (mut socket, _) = accept(&world).await;
        fixture::begin_sse(&mut socket).await.unwrap();
        let call = tool_call();
        let body = frame(json!({"type":"response.output_item.added", "item":call}))
            + &frame(json!({"type":"response.output_item.done", "item":call}))
            + &frame(
                json!({"type":"response.completed", "response":{"output":[call],"usage":measured_usage()}}),
            );
        fixture::sse_chunk(&mut socket, body.as_bytes())
            .await
            .unwrap();
        // Keep HTTP open after the terminal SSE frame. Cancellation must stop its reader.
        tokio::time::sleep(Duration::from_millis(80)).await;
        cancel.cancel();
        let mut byte = [0];
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), socket.read(&mut byte))
                .await
                .unwrap()
                .unwrap(),
            0
        );
    };
    let (result, ()) = tokio::join!(runner.run(options(&cancel)), serve);
    let failure = result.unwrap_err();
    assert!(matches!(failure.kind, RunError::Aborted));
    assert_eq!(failure.meta.steps, 0);
    let usage = &failure.meta.usage;
    assert_eq!(
        (
            usage.input,
            usage.cache_read,
            usage.cache_write,
            usage.output,
            usage.reasoning
        ),
        (16, 3, 2, 6, 1)
    );
    assert_eq!(usage.turns, 0);
    assert_eq!(usage.first_turn_cache_read, None);
    assert!(!failure.meta.usage_complete);
    assert!(failure.meta.evidence.entries().is_empty());
    assert_eq!(handled.load(Ordering::Relaxed), 0);
}
