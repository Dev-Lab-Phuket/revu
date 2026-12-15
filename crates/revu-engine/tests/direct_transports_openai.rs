#[path = "support/direct_http.rs"]
mod direct_http;

use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use direct_http::{Fixture, reply};
use revu_core::{config::parse_config, test_support::TestContext};
use revu_engine::{
    runner::{
        contracts::*,
        direct::{DirectRunner, create_runner},
        http::TransportError,
    },
    tools::policy::{ToolContext, ToolHandler, ToolPolicy, Worktree},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

const WAIT: Duration = Duration::from_secs(4);
const MODEL: &str = "provider/model";
const KEY: &str = "fixture-only-key";
const SUCCESS: &[u8] = br#"{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}"#;

fn runner(
    url: &str,
    extra: &str,
    tools: Option<Box<dyn ToolHandler>>,
) -> (TestContext, DirectRunner) {
    let ctx = TestContext::new().unwrap();
    let config = parse_config(
        &format!(
            r#"
[engine.direct]
models = {{ "provider/model" = "gateway" }}
[engine.direct.endpoints.gateway]
transport = "openai-compatible"
base_url = "{url}/v1"
api_key_env = "REVU_OFFLINE_KEY"
{extra}
"#
        ),
        Some(&ctx.home),
        &ctx.repo,
    )
    .unwrap();
    let mut runner = create_runner(
        &config,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::new(&[], None),
        tools,
        Box::new(|name| (name == "REVU_OFFLINE_KEY").then(|| KEY.into())),
    )
    .unwrap();
    runner.freeze_routes(&[MODEL]).unwrap();
    (ctx, runner)
}

async fn run(
    runner: &mut DirectRunner,
    prompt: &str,
    variant: Option<&str>,
) -> Result<RunResult, RunFailure> {
    runner
        .run(RunOptions {
            model: MODEL,
            agent: "reviewer",
            prompt,
            max_turns: Some(3),
            timeout: WAIT,
            tool_budget: None,
            transport_retries: true,
            telemetry: None,
            finalize_on_limit: false,
            write_scope: None,
            cache_key: Some("fixture-cache"),
            variant,
            cancel: &CancellationToken::new(),
        })
        .await
}

struct Echo;
impl ToolHandler for Echo {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        _: &'a ToolContext<'_>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            assert_eq!(name, "read_file");
            json!({"path": input["path"]})
        })
    }
}

#[tokio::test]
async fn direct_transports_openai_typescript_request_and_response() {
    let reference: Value =
        serde_json::from_str(include_str!("../../../parity/direct/identity.json")).unwrap();
    let expected = reference["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "base" && case["endpoint"]["transport"] == "openai-compatible")
        .unwrap();
    let server = Fixture::bind().await;
    let (_ctx, mut runner) = runner(&server.url(), "", None);
    let served = async {
        let (mut socket, got) = server.accept().await;
        assert_eq!(got.path, "/v1/chat/completions");
        assert_eq!(got.headers["authorization"], format!("Bearer {KEY}"));
        assert!(!got.headers.contains_key("x-api-key"));
        assert_eq!(
            serde_json::from_slice::<Value>(&got.body).unwrap(),
            expected["body"]
        );
        reply(&mut socket, "200 OK", "", SUCCESS).await.unwrap();
    };
    let (result, ()) = tokio::time::timeout(WAIT, async {
        tokio::join!(
            run(&mut runner, reference["prompt"].as_str().unwrap(), None),
            served
        )
    })
    .await
    .unwrap();
    assert_eq!(result.unwrap().text, "ok");
}

#[tokio::test]
async fn direct_transports_openai_ordered_continuation_and_capabilities() {
    let tools = json!([
        {"id":"call-b","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"b\"}"}},
        {"id":"call-a","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"a\"}"}}
    ]);
    for (flags, effort, enabled) in [
        (
            "prompt_cache_key = true\nreasoning_effort = true\nprovider_routing = true",
            "high",
            true,
        ),
        (
            "prompt_cache_key = false\nreasoning_effort = false\nprovider_routing = false",
            "high",
            false,
        ),
        (
            "prompt_cache_key = true\nreasoning_effort = true\nprovider_routing = true",
            "unsupported",
            true,
        ),
    ] {
        let server = Fixture::bind().await;
        let config = format!(
            "{flags}\nmodel_map = {{ \"provider/model\" = \"upstream/exact\" }}\nprovider_pin = {{ \"provider/*\" = [\"first\"], \"provider/model\" = [\"second\"] }}"
        );
        let (_ctx, mut runner) = runner(&server.url(), &config, Some(Box::new(Echo)));
        let served = async {
            for step in 0..2 {
                let (mut socket, got) = server.accept().await;
                let body: Value = serde_json::from_slice(&got.body).unwrap();
                assert_eq!(got.headers["authorization"], format!("Bearer {KEY}"));
                assert_eq!(body["model"], "upstream/exact");
                assert_eq!(
                    body.get("prompt_cache_key"),
                    enabled.then(|| json!("fixture-cache")).as_ref()
                );
                assert_eq!(
                    body.get("reasoning_effort"),
                    (enabled && effort == "high")
                        .then(|| json!("high"))
                        .as_ref()
                );
                assert_eq!(
                    body.get("provider"),
                    enabled
                        .then(|| json!({"order":["first"],"allow_fallbacks":false}))
                        .as_ref()
                );
                if step == 0 {
                    let response = json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":tools,"reasoning_content":"not replayed"},"finish_reason":"tool_calls"}]});
                    reply(&mut socket, "200 OK", "", response.to_string().as_bytes())
                        .await
                        .unwrap();
                } else {
                    assert_eq!(
                        body["messages"].as_array().unwrap()[2..],
                        [
                            json!({"role":"assistant","content":"","tool_calls":tools}),
                            json!({"role":"tool","tool_call_id":"call-b","content":"{\"path\":\"b\"}"}),
                            json!({"role":"tool","tool_call_id":"call-a","content":"{\"path\":\"a\"}"}),
                        ]
                    );
                    reply(&mut socket, "200 OK", "", SUCCESS).await.unwrap();
                }
            }
        };
        let (result, ()) = tokio::time::timeout(WAIT, async {
            tokio::join!(run(&mut runner, "prompt", Some(effort)), served)
        })
        .await
        .unwrap();
        let result = result.unwrap();
        assert_eq!(result.text, "ok");
        assert_eq!(result.meta.steps, 2);
    }
}

#[tokio::test]
async fn direct_transports_openai_executes_at_most_32_calls_per_turn() {
    struct CountedEcho(std::sync::Arc<AtomicUsize>);
    impl ToolHandler for CountedEcho {
        fn call<'a>(
            &'a self,
            name: &'a str,
            input: &'a Value,
            context: &'a ToolContext<'_>,
        ) -> BoxFuture<'a, Value> {
            self.0.fetch_add(1, Ordering::Relaxed);
            Echo.call(name, input, context)
        }
    }
    let server = Fixture::bind().await;
    let count = std::sync::Arc::new(AtomicUsize::new(0));
    let (_ctx, mut runner) = runner(
        &server.url(),
        "",
        Some(Box::new(CountedEcho(count.clone()))),
    );
    let served = async {
        let (mut socket, _) = server.accept().await;
        let calls: Vec<_> = (0..33).map(|index| json!({
            "id": format!("call-{index}"),
            "type": "function",
            "function": {"name":"read_file","arguments":r#"{"path":"visible.txt","start_line":1,"end_line":1}"#}
        })).collect();
        let response =
            json!({"choices":[{"message":{"tool_calls":calls},"finish_reason":"tool_calls"}]});
        reply(&mut socket, "200 OK", "", response.to_string().as_bytes())
            .await
            .unwrap();
        let (mut socket, request) = server.accept().await;
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let results: Vec<_> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|message| message["role"] == "tool")
            .collect();
        assert_eq!(results.len(), 33);
        for (index, result) in results.iter().enumerate() {
            assert_eq!(result["tool_call_id"], format!("call-{index}"));
            let output: Value = serde_json::from_str(result["content"].as_str().unwrap()).unwrap();
            let expected = if index < 32 {
                json!({"path":"visible.txt"})
            } else {
                json!({"ok":false,"error":"tool call limit exceeded"})
            };
            assert_eq!(output, expected);
        }
        reply(&mut socket, "200 OK", "", SUCCESS).await.unwrap();
    };
    let (result, ()) = tokio::time::timeout(WAIT, async {
        tokio::join!(run(&mut runner, "prompt", None), served)
    })
    .await
    .unwrap();
    assert_eq!(count.load(Ordering::Relaxed), 32);
    assert_eq!(result.unwrap().text, "ok");
}

#[tokio::test]
async fn direct_transports_openai_malformed_never_executes_tools_or_retries() {
    struct Counter(std::sync::Arc<AtomicUsize>);
    impl ToolHandler for Counter {
        fn call<'a>(
            &'a self,
            _: &'a str,
            _: &'a Value,
            _: &'a ToolContext<'_>,
        ) -> BoxFuture<'a, Value> {
            self.0.fetch_add(1, Ordering::Relaxed);
            Box::pin(async { Value::Null })
        }
    }
    for response in [b"".as_slice(), b"raw-body-secret {", br#"{"choices":[]}"#,
        br#"{"choices":[{"message":{"tool_calls":[{"id":"one","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"valid.txt\"}"}},"raw-body-secret"]},"finish_reason":"tool_calls"}]}"#,
    ] {
        let server = Fixture::bind().await;
        let calls = std::sync::Arc::new(AtomicUsize::new(0));
        let (_ctx, mut runner) = runner(&server.url(), "", Some(Box::new(Counter(calls.clone()))));
        let served = async {
            let (mut socket, _) = server.accept().await;
            reply(&mut socket, "200 OK", "", response).await.unwrap();
        };
        // Leave the listener bound without serving another request: a retry cannot pass.
        let (result, ()) = tokio::time::timeout(WAIT / 2, async {
            tokio::join!(run(&mut runner, "prompt", None), served)
        }).await.unwrap();
        let failure = result.unwrap_err();
        assert_eq!(calls.load(Ordering::Relaxed), 0);
        assert!(matches!(failure.kind, RunError::Transport(ref error @ TransportError::Protocol(_)) if !error.retryable()));
        assert!(!format!("{failure:?}").contains("raw-body-secret"));
    }
}
