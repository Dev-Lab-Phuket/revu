#[path = "support/direct_http.rs"]
mod direct_http;

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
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
const KEY: &str = "anthropic-fixture-key";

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
models = {{ "provider/model" = "native" }}
[engine.direct.endpoints.native]
transport = "anthropic"
base_url = "{url}/v1/"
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
            cache_key: Some("ignored"),
            variant,
            cancel: &CancellationToken::new(),
        })
        .await
}

fn message(content: Value, stop: &str) -> Value {
    json!({"type":"message","role":"assistant","content":content,"stop_reason":stop,
        "usage":{"input_tokens":10,"output_tokens":8,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}})
}

struct Tools(Arc<AtomicUsize>);
impl ToolHandler for Tools {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        _: &'a ToolContext<'_>,
    ) -> BoxFuture<'a, Value> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Box::pin(async move {
            assert_eq!(name, "read_file");
            if input["path"] == "missing" {
                json!({"ok":false,"error":"missing"})
            } else {
                json!({"ok":true,"path":input["path"]})
            }
        })
    }
}

#[tokio::test]
async fn direct_transports_anthropic_typescript_request_and_response() {
    let reference: Value =
        serde_json::from_str(include_str!("../../../parity/direct/identity.json")).unwrap();
    let expected = reference["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "base" && case["endpoint"]["transport"] == "anthropic")
        .unwrap();
    let server = Fixture::bind().await;
    let (_ctx, mut runner) = runner(&server.url(), "max_tokens = 2048", None);
    let served = async {
        let (mut socket, got) = server.accept().await;
        assert_eq!(got.path, "/v1/messages");
        assert_eq!(got.headers["x-api-key"], KEY);
        assert_eq!(got.headers["anthropic-version"], "2023-06-01");
        assert!(!got.headers.contains_key("authorization"));
        assert_eq!(
            serde_json::from_slice::<Value>(&got.body).unwrap(),
            expected["body"]
        );
        let response = message(json!([{"type":"text","text":"ok"}]), "end_turn");
        reply(&mut socket, "200 OK", "", response.to_string().as_bytes())
            .await
            .unwrap();
    };
    let (result, ()) = tokio::time::timeout(WAIT, async {
        tokio::join!(
            run(&mut runner, reference["prompt"].as_str().unwrap(), None),
            served
        )
    })
    .await
    .unwrap();
    let result = result.unwrap();
    assert_eq!(result.text, "ok");
    assert_eq!(result.meta.limit, None);
    assert_eq!(result.meta.usage.input, 10);
    assert!(result.meta.usage_complete);
}

#[tokio::test]
async fn direct_transports_anthropic_native_continuation_and_thinking() {
    let blocks = json!([
        {"type":"thinking","thinking":"synthetic","signature":"signed"},
        {"type":"redacted_thinking","data":"opaque"},
        {"type":"tool_use","id":"z","name":"read_file","input":{"path":"missing"}},
        {"type":"tool_use","id":"a","name":"read_file","input":{"path":"found"}}
    ]);
    for (thinking, variant, prompt, stable) in [
        (true, "high", "stable<!-- revu:volatile -->tail", true),
        (false, "high", "stable<!-- revu:volatile -->tail", true),
        (true, "unsupported", "<!-- revu:volatile -->tail", false),
    ] {
        let server = Fixture::bind().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let extra = format!(
            "max_tokens = 20000\nthinking = {thinking}\nmodel_map = {{ \"provider/model\" = \"mapped-exact\" }}"
        );
        let (_ctx, mut runner) =
            runner(&server.url(), &extra, Some(Box::new(Tools(calls.clone()))));
        let served = async {
            for step in 0..2 {
                let (mut socket, got) = server.accept().await;
                let body: Value = serde_json::from_slice(&got.body).unwrap();
                assert_eq!(got.headers["x-api-key"], KEY);
                assert_eq!(body["model"], "mapped-exact");
                assert_eq!(
                    body["system"][0]["cache_control"],
                    json!({"type":"ephemeral"})
                );
                let content = if stable {
                    json!([{"type":"text","text":"stable<!-- revu:volatile -->","cache_control":{"type":"ephemeral"}},{"type":"text","text":"tail"}])
                } else {
                    json!([{"type":"text","text":prompt}])
                };
                assert_eq!(
                    body["messages"][0],
                    json!({"role":"user","content":content})
                );
                assert_eq!(
                    body.get("thinking"),
                    (thinking && variant == "high")
                        .then(|| json!({"type":"enabled","budget_tokens":16384}))
                        .as_ref()
                );
                let response = if step == 0 {
                    message(blocks.clone(), "tool_use")
                } else {
                    assert_eq!(
                        body["messages"].as_array().unwrap()[1..],
                        [
                            json!({"role":"assistant","content":blocks}),
                            json!({"role":"user","content":[
                                {"type":"tool_result","tool_use_id":"z","content":"{\"ok\":false,\"error\":\"missing\"}","is_error":true},
                                {"type":"tool_result","tool_use_id":"a","content":"{\"ok\":true,\"path\":\"found\"}"}
                            ]}),
                        ]
                    );
                    message(
                        json!([{"type":"text","text":"usable "},{"type":"text","text":"answer"}]),
                        "end_turn",
                    )
                };
                reply(&mut socket, "200 OK", "", response.to_string().as_bytes())
                    .await
                    .unwrap();
            }
        };
        let (result, ()) = tokio::time::timeout(WAIT, async {
            tokio::join!(run(&mut runner, prompt, Some(variant)), served)
        })
        .await
        .unwrap();
        let result = result.unwrap();
        assert_eq!(result.text, "usable answer");
        assert_eq!(result.meta.steps, 2);
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }
}

#[tokio::test]
async fn direct_transports_anthropic_text_only_max_tokens_is_incomplete() {
    let server = Fixture::bind().await;
    let (_ctx, mut runner) = runner(&server.url(), "max_tokens = 2048", None);
    let served = async {
        let (mut socket, _) = server.accept().await;
        let response = message(
            json!([{"type":"text","text":"partial answer"}]),
            "max_tokens",
        );
        reply(&mut socket, "200 OK", "", response.to_string().as_bytes())
            .await
            .unwrap();
    };
    let (result, ()) = tokio::time::timeout(WAIT / 2, async {
        tokio::join!(run(&mut runner, "prompt", None), served)
    })
    .await
    .unwrap();
    let failure = result.unwrap_err();
    assert!(matches!(
        failure.kind,
        RunError::Transport(TransportError::Protocol(
            "incomplete Anthropic message response"
        ))
    ));
}

#[tokio::test]
async fn direct_transports_anthropic_malformed_never_executes_tools_or_retries() {
    for response in [b"".as_slice(), b"raw-body-secret {", br#"{"type":"message","content":[]}"#,
        br#"{"type":"message","role":"assistant","content":[{"type":"tool_use","id":"one","name":"read_file","input":{"path":"valid.txt"}},{"type":"raw-body-secret"}],"stop_reason":"tool_use"}"#,
        br#"{"type":"message","role":"assistant","content":[{"type":"tool_use","id":"one","name":"read_file","input":{}}],"stop_reason":"max_tokens"}"#,
    ] {
        let server = Fixture::bind().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let (_ctx, mut runner) = runner(&server.url(), "max_tokens = 2048", Some(Box::new(Tools(calls.clone()))));
        let served = async {
            let (mut socket, _) = server.accept().await;
            reply(&mut socket, "200 OK", "", response).await.unwrap();
        };
        let (result, ()) = tokio::time::timeout(WAIT / 2, async { tokio::join!(run(&mut runner, "prompt", None), served) }).await.unwrap();
        let failure = result.unwrap_err();
        assert_eq!(calls.load(Ordering::Relaxed), 0);
        assert!(matches!(failure.kind, RunError::Transport(ref error @ TransportError::Protocol(_)) if !error.retryable()));
        assert!(!format!("{failure:?}").contains("raw-body-secret"));
    }
}
