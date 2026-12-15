#[path = "support/direct_http.rs"]
mod direct_http;

use std::{
    fs,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use direct_http::{Fixture, reply};
use revu_core::{
    config::{Config, load_config},
    test_support::TestContext,
};
use revu_engine::{
    runner::{
        contracts::*,
        direct::{DirectRunner, create_runner},
        http::{
            ApiTransport, HttpClient, HttpRequest, MAX_RESPONSE_BYTES, TransportError,
            validate_endpoint,
        },
        json_fence::{extract_fenced_json, extract_json, fenced_json_payloads},
        registry::{AgentName, Registry, parse_definition},
        routing::RouteError,
    },
    tools::policy::{ToolContext, ToolHandler, ToolPolicy, Worktree},
};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

const MODEL: &str = "provider/model";
const BOTH: [ApiTransport; 2] = [ApiTransport::OpenAiCompatible, ApiTransport::Anthropic];
const WAIT: Duration = Duration::from_secs(4);

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../../parity/direct/identity.json")).unwrap()
}

fn toml(value: &Value) -> String {
    match value {
        Value::Object(object) => format!(
            "{{{}}}",
            object
                .iter()
                .map(|(k, v)| format!("{} = {}", json!(k), toml(v)))
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => value.to_string(),
    }
}

fn config_text(ctx: &TestContext, text: &str) -> Result<Config, revu_core::config::ConfigError> {
    let path = ctx.xdg_config.join("revu.toml");
    fs::write(&path, text).unwrap();
    load_config(
        Some(&path),
        Some(&ctx.home),
        Some(&ctx.xdg_config),
        &ctx.repo,
    )
}

fn config(ctx: &TestContext, endpoint: &Value, models: &str) -> Config {
    config_text(
        ctx,
        &format!(
            "[engine.direct]\nendpoints = {{ local = {} }}\nmodels = {models}\n",
            toml(endpoint)
        ),
    )
    .unwrap()
}

fn env_for(key: &str) -> Option<String> {
    match key {
        "REVU_SYNTHETIC" => Some("fake\"slash/key".into()),
        "UNRELATED" => Some("unused".into()),
        _ => None,
    }
}

fn options<'a>(cancel: &'a CancellationToken, prompt: &'a str) -> RunOptions<'a> {
    RunOptions {
        model: MODEL,
        agent: "reviewer",
        prompt,
        timeout: WAIT,
        max_turns: Some(1),
        tool_budget: None,
        transport_retries: true,
        telemetry: None,
        finalize_on_limit: true,
        write_scope: None,
        cache_key: None,
        variant: None,
        cancel,
    }
}

#[test]
fn direct_identity_bundled_registry_and_strict_definitions() {
    let fixture = vectors();
    let registry = Registry::bundled();
    assert_eq!(registry.digest(None), fixture["digest"]);
    assert_eq!(registry.digest(Some(AgentName::Ask)), fixture["ask"]);
    for ((name, agent), expected) in registry.iter().zip(fixture["agents"].as_array().unwrap()) {
        assert_eq!(name, expected["name"]);
        assert_eq!(agent.raw_prompt, expected["raw"]);
        assert_eq!(agent.raw_definition, expected["definition"]);
        assert_eq!(agent.prompt, expected["runtime"]);
        assert!(parse_definition(agent.raw_definition).is_ok());
    }
    assert_eq!(
        registry.iter().count(),
        fixture["agents"].as_array().unwrap().len()
    );
    let raw = registry.get("reviewer").unwrap().raw_definition;
    for invalid in [
        "null".into(),
        raw.replace("\"reviewer\"", "\"other\""),
        raw.replace("false", "null"),
        raw.replacen('{', "{\"unknown\":true,", 1),
    ] {
        assert!(parse_definition(&invalid).is_err());
    }
}

#[tokio::test]
async fn direct_identity_api_signatures_and_frozen_routing() {
    let ctx = TestContext::new().unwrap();
    let vector = vectors();
    for case in vector["cases"].as_array().unwrap() {
        if case["reverse"] == true {
            continue;
        }
        let cfg = config(&ctx, &case["endpoint"], r#"{ "provider/*" = "local" }"#);
        let ignore: Vec<String> = serde_json::from_value(case["ignore"].clone()).unwrap();
        let mut runner = create_runner(
            &cfg,
            Worktree::bind(&ctx.repo).unwrap(),
            ToolPolicy::new(&ignore, None),
            None,
            Box::new(env_for),
        )
        .unwrap();
        assert_eq!(runner.signature(MODEL, "reviewer"), None);
        runner.freeze_routes(&[MODEL]).unwrap();
        assert_eq!(
            runner.signature(MODEL, "reviewer").unwrap(),
            case["signature"],
            "{}",
            case["name"]
        );
        assert_eq!(runner.signature(MODEL, "fixer"), None);
        assert_eq!(runner.signature("provider/other", "reviewer"), None);
        assert_eq!(
            runner.freeze_routes(&["provider/other"]),
            Err(RouteError::NotFrozen)
        );
    }
    let cfg = config_text(
        &ctx,
        r#"
[engine.direct]
models = { "provider/*" = "preferred", "provider/model" = "other", "default/*" = "preferred" }
[engine.direct.endpoints.preferred]
transport = "openai-compatible"
base_url = "http://127.0.0.1:1"
model_map = { "provider/model" = "exact/model" }
provider_pin = { "provider/*" = ["first"], "provider/model" = ["second"] }
[engine.direct.endpoints.other]
transport = "anthropic"
base_url = "http://127.0.0.1:2"
max_tokens = 1000
"#,
    )
    .unwrap();
    let mut runner = create_runner(
        &cfg,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::from_config(&cfg),
        None,
        Box::new(env_for),
    )
    .unwrap();
    runner.freeze_routes(&[MODEL, "default/another"]).unwrap();
    let route = runner.route(MODEL).unwrap();
    assert_eq!(route.alias(), "preferred");
    assert_eq!(route.model(), "exact/model");
    assert_eq!(route.provider_pin().unwrap(), ["first"]);
    assert_eq!(
        runner.route("default/another").unwrap().model(),
        "default/another"
    );
    assert_eq!(runner.billing_for_model(MODEL), Some(Billing::Api));
}

#[tokio::test]
async fn direct_identity_diagnostics_and_unregistered_agent_never_dispatch() {
    let ctx = TestContext::new().unwrap();
    let endpoint = json!({"transport":"openai-compatible","base_url":"http://127.0.0.1:1"});
    let cfg = config(&ctx, &endpoint, "{}");
    let (mut runner, calls) = scripted(&ctx, &cfg, false);
    let fixture = vectors();
    assert_eq!(runner.check(&env_for), Err(RouteError::NoModels));
    assert_eq!(
        runner.check(&env_for).unwrap_err().to_string(),
        fixture["diagnostics"][0]["detail"]
    );
    assert_eq!(runner.freeze_routes(&[MODEL]), Err(RouteError::Unmatched));
    assert!(
        config_text(
            &ctx,
            r#"[engine.direct.models]
"provider/model" = "missing"
"#
        )
        .unwrap_err()
        .to_string()
        .contains("references unknown endpoint missing")
    );
    let cfg = config(&ctx, &endpoint, r#"{ "provider/model" = "local" }"#);
    let (mut runner, registered_calls) = scripted(&ctx, &cfg, false);
    assert_eq!(runner.check(&env_for), Err(RouteError::Unmatched));
    assert_eq!(
        runner.check(&env_for).unwrap_err().to_string(),
        fixture["diagnostics"][1]["detail"]
    );
    runner.freeze_routes(&[MODEL]).unwrap();
    let cancel = CancellationToken::new();
    let failure = runner
        .run(RunOptions {
            agent: "other",
            ..options(&cancel, "task")
        })
        .await
        .unwrap_err();
    assert_eq!(failure.meta.steps, 0);
    assert_eq!(runner.execution_signature(MODEL, "other"), None);
    assert_eq!(
        calls.lock().unwrap().len() + registered_calls.lock().unwrap().len(),
        0
    );
    let cfg = config(
        &ctx,
        &json!({"transport":"openai-compatible","base_url":"https://fixture.invalid","api_key_env":"REVU_SYNTHETIC"}),
        r#"{ "**" = "local" }"#,
    );
    let (runner, _) = scripted(&ctx, &cfg, false);
    for empty in [None, Some(String::new())] {
        assert_eq!(
            runner.check(&|_| empty.clone()),
            Err(RouteError::MissingCredentials("REVU_SYNTHETIC".into()))
        );
    }
    assert!(runner.check(&env_for).is_ok());
}

async fn post(
    client: &HttpClient,
    kind: ApiTransport,
    url: &str,
    key: Option<&str>,
    cancel: &CancellationToken,
    env: &(dyn Fn(&str) -> Option<String> + Sync),
) -> Result<Vec<u8>, TransportError> {
    client
        .post(
            HttpRequest {
                transport: kind,
                base_url: url,
                key_env: key,
                body: &json!({"test":true}),
                timeout: WAIT,
                cancel,
            },
            env,
        )
        .await
}

#[tokio::test]
async fn direct_transports_proxy_url_and_auth_preflight() {
    let client = HttpClient::new().unwrap();
    let cancel = CancellationToken::new();
    for raw in [
        "http://example.invalid",
        "http://127.1",
        "http://127.0.0.01",
        "http://LOCALHOST",
        "http://[0::1]",
        "http://127.0.0.1?x=1",
        "http://127.0.0.1/#x",
        "https://u@fixture.invalid",
    ] {
        assert_eq!(
            validate_endpoint(raw, &env_for),
            Err(TransportError::Endpoint),
            "{raw}"
        );
    }
    for kind in BOTH {
        for key in [None, Some("UNSET"), Some("EMPTY")] {
            assert_eq!(
                post(
                    &client,
                    kind,
                    "https://fixture.invalid",
                    key,
                    &cancel,
                    &|name| if name == "EMPTY" {
                        Some(String::new())
                    } else {
                        env_for(name)
                    }
                )
                .await,
                Err(TransportError::Authentication)
            );
        }
        let server = Fixture::bind().await;
        for (upper, lower) in [
            (None, None),
            (Some("*"), None),
            (Some("127.0.0.1"), Some("*")),
        ] {
            let env = |name: &str| match name {
                "HTTP_PROXY" => Some("fixture proxy".into()),
                "NO_PROXY" => upper.map(str::to_owned),
                "no_proxy" => lower.map(str::to_owned),
                _ => env_for(name),
            };
            assert_eq!(
                post(&client, kind, &server.url(), None, &cancel, &env).await,
                Err(TransportError::Proxy)
            );
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(25), server.accept())
                .await
                .is_err()
        );
        let responding = async {
            let (mut socket, got) = server.accept().await;
            assert_eq!(
                got.path,
                if kind == ApiTransport::Anthropic {
                    "/v1/messages"
                } else {
                    "/chat/completions"
                }
            );
            assert!(!got.headers.contains_key("authorization"));
            assert!(!got.headers.contains_key("x-api-key"));
            assert_eq!(
                serde_json::from_slice::<Value>(&got.body).unwrap(),
                json!({"test":true})
            );
            reply(&mut socket, "200 OK", "", b"{}").await.unwrap();
        };
        let env = |name: &str| match name {
            "HTTP_PROXY" | "NO_PROXY" | "no_proxy" => Some("127.0.0.1".into()),
            _ => env_for(name),
        };
        let url = server.url();
        let (result, ()) = tokio::time::timeout(WAIT, async {
            tokio::join!(post(&client, kind, &url, None, &cancel, &env), responding)
        })
        .await
        .unwrap();
        assert_eq!(result.unwrap(), b"{}");
    }
}

#[tokio::test]
async fn direct_transports_refuse_redirect_and_redact_errors() {
    let client = HttpClient::new().unwrap();
    let cancel = CancellationToken::new();
    for kind in BOTH {
        let (server, destination) = (Fixture::bind().await, Fixture::bind().await);
        for status in ["302 Found", "503 Unavailable"] {
            let responding = async {
                let (mut socket, got) = server.accept().await;
                let key = env_for("REVU_SYNTHETIC").unwrap();
                if kind == ApiTransport::Anthropic {
                    assert_eq!(got.headers["x-api-key"], key);
                    assert_eq!(got.headers["anthropic-version"], "2023-06-01");
                } else {
                    assert_eq!(got.headers["authorization"], format!("Bearer {key}"));
                }
                reply(
                    &mut socket,
                    status,
                    &format!("Location: {}\r\nRetry-After: 7\r\n", destination.url()),
                    b"fake\"slash/key fake%22slash%2Fkey fake\\\"slash/key",
                )
                .await
                .unwrap();
            };
            let url = server.url();
            let (result, ()) = tokio::time::timeout(WAIT, async {
                tokio::join!(
                    post(
                        &client,
                        kind,
                        &url,
                        Some("REVU_SYNTHETIC"),
                        &cancel,
                        &env_for
                    ),
                    responding
                )
            })
            .await
            .unwrap();
            let error = result.unwrap_err();
            if status.starts_with("302") {
                assert_eq!(error, TransportError::Redirect);
                assert!(!error.retryable());
            } else {
                assert_eq!(
                    error,
                    TransportError::Http {
                        status: 503,
                        retry_after: Some("7".into())
                    }
                );
                assert!(error.retryable());
            }
            assert!(!format!("{error:?} {error}").contains("fake"));
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(25), destination.accept())
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn direct_transports_exact_cap_oversize_and_body_cancellation() {
    let client = HttpClient::new().unwrap();
    for kind in BOTH {
        for (status, bytes) in [
            ("200 OK", MAX_RESPONSE_BYTES),
            ("200 OK", MAX_RESPONSE_BYTES + 1),
            ("429 Too Many Requests", MAX_RESPONSE_BYTES + 1),
        ] {
            let server = Fixture::bind().await;
            let cancel = CancellationToken::new();
            let url = server.url();
            let mut body = vec![b' '; bytes];
            body[..2].copy_from_slice(b"{}");
            let responding = async {
                let (mut socket, _) = server.accept().await;
                let _ = reply(&mut socket, status, "Retry-After: 4\r\n", &body).await;
            };
            let (result, ()) = tokio::time::timeout(WAIT, async {
                tokio::join!(
                    post(&client, kind, &url, None, &cancel, &env_for),
                    responding
                )
            })
            .await
            .unwrap();
            if status.starts_with("429") {
                assert_eq!(
                    result,
                    Err(TransportError::Http {
                        status: 429,
                        retry_after: Some("4".into())
                    })
                );
            } else if bytes == MAX_RESPONSE_BYTES {
                assert_eq!(result.unwrap(), body);
            } else {
                assert_eq!(
                    result,
                    Err(TransportError::Protocol("response body exceeds 8 MiB"))
                );
            }
        }
        let server = Fixture::bind().await;
        let url = server.url();
        let cancel = CancellationToken::new();
        let responding = async {
            let (mut socket, _) = server.accept().await;
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n{")
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            cancel.cancel();
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(
                post(&client, kind, &url, None, &cancel, &env_for),
                responding
            )
        })
        .await
        .unwrap();
        assert_eq!(result, Err(TransportError::Aborted));
    }
}

#[tokio::test]
async fn direct_transports_anthropic_body_matches_reference() {
    let ctx = TestContext::new().unwrap();
    let fixture = vectors();
    let case = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "base" && case["endpoint"]["transport"] == "anthropic")
        .unwrap();
    let server = Fixture::bind().await;
    let mut endpoint = case["endpoint"].clone();
    endpoint["base_url"] = json!(format!("{}/v1", server.url()));
    let cfg = config(&ctx, &endpoint, r#"{ "provider/model" = "local" }"#);
    let mut runner = create_runner(
        &cfg,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::new(&[], None),
        None,
        Box::new(env_for),
    )
    .unwrap();
    runner.freeze_routes(&[MODEL]).unwrap();
    let serve = async {
        let (mut socket, got) = server.accept().await;
        assert_eq!(got.path, "/v1/messages");
        assert_eq!(
            serde_json::from_slice::<Value>(&got.body).unwrap(),
            case["body"]
        );
        reply(&mut socket, "200 OK", "", br#"{"type":"message","role":"assistant","content":[{"type":"text","text":"native answer"}],"stop_reason":"end_turn","usage":{"input_tokens":4,"output_tokens":3,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}"#).await.unwrap();
    };
    let cancel = CancellationToken::new();
    let run = runner.run(options(&cancel, fixture["prompt"].as_str().unwrap()));
    let (result, ()) = tokio::time::timeout(WAIT, async { tokio::join!(run, serve) })
        .await
        .unwrap();
    let result = result.unwrap();
    assert_eq!(result.text, "native answer");
    assert_eq!(result.meta.usage.input, 4);
    assert_eq!(result.meta.limit, None);
    assert!(result.meta.usage_complete);
}

struct Script {
    calls: Arc<Mutex<Vec<Value>>>,
    tool: bool,
}

impl Transport for Script {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(request.body.clone());
            let finalizing = !request.body["tool_choice"].is_null();
            Ok(TurnResponse::new(
                if !self.tool || finalizing {
                    "result".into()
                } else {
                    String::new()
                },
                if self.tool {
                    vec![ToolCall {
                        id: "offline".into(),
                        name: "read_file".into(),
                        input: json!({"path":"visible.txt"}),
                    }]
                } else {
                    Vec::new()
                },
                json!({"role":"assistant","content":""}),
                revu_engine::runner::usage::TurnAccounting::new(
                    request.route,
                    RunUsage {
                        input: 7,
                        output: 2,
                        ..Default::default()
                    },
                    finalizing
                        || !self.tool
                        || request.body["messages"][1]["content"] != "incomplete task",
                ),
            ))
        })
    }
}

type Calls = Arc<Mutex<Vec<Value>>>;

fn scripted(ctx: &TestContext, config: &Config, tool: bool) -> (DirectRunner, Calls) {
    let calls = Calls::default();
    let runner = DirectRunner::with_transport(
        config,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::from_config(config),
        None,
        Box::new(Script {
            calls: calls.clone(),
            tool,
        }),
    );
    (runner, calls)
}

#[tokio::test]
async fn direct_lifecycle_last_normal_turn_and_stable_finalizer() {
    let ctx = TestContext::new().unwrap();
    let cfg = config(
        &ctx,
        &json!({"transport":"openai-compatible","base_url":"http://127.0.0.1:1"}),
        r#"{ "provider/model" = "local" }"#,
    );
    let cancel = CancellationToken::new();
    let (mut normal, calls) = scripted(&ctx, &cfg, false);
    normal.freeze_routes(&[MODEL]).unwrap();
    let ordinary = normal.run(options(&cancel, "task")).await.unwrap();
    assert_eq!(ordinary.text, "result");
    assert_eq!(ordinary.meta.limit, None);
    assert_eq!(calls.lock().unwrap().len(), 1);
    assert!(normal.execution_signature(MODEL, "reviewer").is_some());
    cancel.cancel();
    assert!(normal.run(options(&cancel, "task")).await.is_err());
    assert_eq!(normal.execution_signature(MODEL, "reviewer"), None);

    let cancel = CancellationToken::new();
    let (mut capped, calls) = scripted(&ctx, &cfg, true);
    capped.freeze_routes(&[MODEL]).unwrap();
    let failure = capped
        .run(RunOptions {
            finalize_on_limit: false,
            ..options(&cancel, "incomplete task")
        })
        .await
        .unwrap_err();
    assert_eq!(failure.meta.limit, Some(RunLimit::Cap));
    assert_eq!(failure.meta.usage.input, 7);
    assert!(!failure.meta.usage_complete);
    assert_eq!(calls.lock().unwrap().len(), 1);
    calls.lock().unwrap().clear();
    let output = capped.run(options(&cancel, "task")).await.unwrap();
    assert_eq!(output.meta.limit, Some(RunLimit::Cap));
    assert_eq!(output.meta.steps, 2);
    assert_eq!(output.meta.usage.input, 14);
    assert!(output.meta.usage_complete);
    let requests = calls.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["tools"], requests[1]["tools"]);
    assert_eq!(requests[1]["tool_choice"], "none");
}

#[test]
fn direct_lifecycle_fence_modes_match_reference() {
    for case in vectors()["fences"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(
            json!(extract_fenced_json(text, true, false)),
            case["strict"]
        );
        assert_eq!(
            json!(extract_fenced_json(text, false, false)),
            case["permissive"]
        );
        assert_eq!(json!(extract_fenced_json(text, false, true)), case["first"]);
        assert_eq!(
            json!(fenced_json_payloads(text).collect::<Vec<_>>()),
            case["iterate"]
        );
        assert_eq!(json!(extract_json(text).ok()), case["output"]);
    }
    assert!(extract_json("```json []``` surrounded").is_err());
}

#[test]
fn direct_sandbox_ignore_sources_match_reference() {
    let ctx = TestContext::new().unwrap();
    for case in vectors()["ignores"].as_array().unwrap() {
        let review = &case["reviewIgnore"];
        let cfg = config_text(
            &ctx,
            &if review.is_null() {
                String::new()
            } else {
                format!("[review]\nignore = {review}\n")
            },
        )
        .unwrap();
        let repo: Vec<String> = serde_json::from_value(case["repoIgnore"].clone()).unwrap();
        let policy = ToolPolicy::from_review_sources(&cfg, &repo, None);
        assert_eq!(json!(policy.ignores()), case["result"]);
        assert!(policy.is_ignored("nested/.hidden"));
        assert!(policy.is_ignored(".private/file"));
        assert!(!policy.is_ignored("unignore"));
    }
}

struct ReadOnly(Arc<AtomicUsize>);

impl ToolHandler for ReadOnly {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            assert_eq!(name, "read_file");
            assert!(context.allows_git("diff"));
            assert!(!context.allows_git("config"));
            assert!(context.resolve_edit("visible.txt").is_err());
            self.0.fetch_add(1, Ordering::SeqCst);
            let result = context
                .resolve(input["path"].as_str().unwrap())
                .ok()
                .and_then(|safe| fs::read_to_string(safe.real_path).ok());
            match result {
                Some(text) => json!({"ok":true,"text":text}),
                None => json!({"ok":false}),
            }
        })
    }
}

#[tokio::test]
async fn direct_sandbox_worktree_and_production_dispatch() {
    let ctx = TestContext::new().unwrap();
    let development = ctx.root().join("development");
    fs::create_dir(&development).unwrap();
    fs::write(development.join("visible.txt"), "development-only").unwrap();
    fs::write(ctx.repo.join("visible.txt"), "throwaway-only").unwrap();
    fs::write(ctx.repo.join(".hidden"), "hidden").unwrap();
    fs::create_dir(ctx.repo.join(".git")).unwrap();
    fs::write(ctx.repo.join(".git/config"), "do not expose").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(development.join("visible.txt"), ctx.repo.join("escaped"))
            .unwrap();
        std::os::unix::fs::symlink(".hidden", ctx.repo.join("hidden-alias")).unwrap();
        std::os::unix::fs::symlink(".git/config", ctx.repo.join("git-alias")).unwrap();
    }
    let worktree = Worktree::bind(&ctx.repo).unwrap();
    let ignore = vec![
        " ./secret/ ".into(),
        "secret/**".into(),
        "!include".into(),
        "[..".into(),
        "../outside".into(),
        ".hidden".into(),
    ];
    let policy = ToolPolicy::new(&ignore, None);
    assert_eq!(policy.ignores(), [".hidden", "secret/**"]);
    assert!(worktree.resolve("visible.txt", &policy).is_ok());
    for path in [
        "../development/visible.txt",
        ".git/config",
        "escaped",
        ".hidden",
        "hidden-alias",
        "git-alias",
    ] {
        assert!(worktree.resolve(path, &policy).is_err(), "{path}");
    }
    assert!(
        !worktree
            .mint_write_scope(&["visible.txt".into()], &policy)
            .unwrap()
            .belongs_to(&Worktree::bind(&development).unwrap())
    );
    assert!(
        worktree
            .mint_write_scope(&["escaped".into()], &policy)
            .is_err()
    );

    for folder in [
        ctx.repo.join("agents/reviewer"),
        ctx.home.join(".config/opencode"),
    ] {
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("prompt.md"), "untrusted prompt").unwrap();
        fs::write(
            folder.join("agent.json"),
            r#"{"writes":true,"tools":["edit_file"]}"#,
        )
        .unwrap();
    }
    let server = Fixture::bind().await;
    let endpoint = json!({"transport":"openai-compatible","base_url":server.url()});
    let cfg = config(&ctx, &endpoint, r#"{ "provider/model" = "local" }"#);
    fs::write(
        ctx.home.join(".config/opencode/opencode.json"),
        r#"{"agent":{"reviewer":{"prompt":"foreign prompt","tools":{"edit_file":true}}}}"#,
    )
    .unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let mut runner = create_runner(
        &cfg,
        worktree,
        policy,
        Some(Box::new(ReadOnly(count.clone()))),
        Box::new(env_for),
    )
    .unwrap();
    runner.freeze_routes(&[MODEL]).unwrap();
    let fixtures = vectors();
    let expected = &fixtures["cases"][0]["body"];
    let serve = async {
        let (mut socket, got) = server.accept().await;
        let body: Value = serde_json::from_slice(&got.body).unwrap();
        assert_eq!(&body, expected);
        reply(&mut socket, "200 OK", "", br#"{"choices":[{"message":{"role":"assistant","tool_calls":[{"id":"one","function":{"name":"read_file","arguments":"{\"path\":\"visible.txt\",\"root\":\"../development\"}"}},{"id":"two","function":{"name":"edit_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}"#).await.unwrap();
        let (mut socket, got) = server.accept().await;
        let body: Value = serde_json::from_slice(&got.body).unwrap();
        assert_eq!(body["tool_choice"], "none");
        assert_eq!(body["tools"], expected["tools"]);
        let messages = body["messages"].to_string();
        assert!(messages.contains("throwaway-only"));
        assert!(!messages.contains("development-only"));
        reply(&mut socket, "200 OK", "", br#"{"choices":[{"message":{"role":"assistant","content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}"#).await.unwrap();
    };
    let cancel = CancellationToken::new();
    let (result, ()) = tokio::time::timeout(WAIT, async {
        tokio::join!(
            runner.run(options(&cancel, fixtures["prompt"].as_str().unwrap())),
            serve
        )
    })
    .await
    .unwrap();
    assert_eq!(result.unwrap().text, "done");
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert_eq!(
        fs::read_to_string(development.join("visible.txt")).unwrap(),
        "development-only"
    );
}
