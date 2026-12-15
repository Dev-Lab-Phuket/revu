#[path = "support/codex_fixture.rs"]
mod fixture;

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
        contracts::{BoxFuture, RunError, RunLimit, Runner},
        http::TransportError,
    },
    tools::policy::{ToolContext, ToolHandler},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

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

#[tokio::test]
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
    let serve = async {
        let (_stalled, first) = accept(&world).await;
        let first: Value = serde_json::from_slice(&first.body).unwrap();
        assert_eq!(first["tool_choice"], "auto");
        let (mut finalizer, final_request) = accept(&world).await;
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
            timeout: Duration::from_millis(350),
            finalize_on_limit: true,
            ..options(&cancel)
        }),
        serve
    )
    .unwrap();
    assert_eq!(result.text, "final answer");
    assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
    assert_eq!(result.meta.steps, 1);
    assert!(!result.meta.finalizer_timed_out);
    assert!(result.meta.evidence.entries().is_empty());
    assert_eq!(handled.load(Ordering::Relaxed), 0);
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
