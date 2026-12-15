use revu_engine::runner::{
    contracts::{RunError, RunLimit},
    finalization::Finalization,
    http::ApiTransport,
};
use serde_json::json;

#[test]
fn direct_lifecycle_finalization_keeps_ordered_definitions_and_disables_handlers() {
    for transport in [ApiTransport::OpenAiCompatible, ApiTransport::Anthropic] {
        let mut finalizer = Finalization::default();
        let mut messages = vec![if transport == ApiTransport::Anthropic {
            json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"call","content":"result"}]})
        } else {
            json!({"role":"tool","tool_call_id":"call","content":"result"})
        }];
        let normal = json!({"tools":[{"name":"read_file"},{"name":"edit_file"}]});
        let mut final_body = normal.clone();
        assert!(finalizer.may_execute_tools());
        finalizer
            .start(RunLimit::Cap, true, transport, &mut messages, "finish")
            .unwrap();
        finalizer.apply(transport, &mut final_body);
        assert_eq!(finalizer.limit(), Some(RunLimit::Cap));
        assert_eq!(final_body["tools"], normal["tools"]);
        assert!(!finalizer.may_execute_tools());
        if transport == ApiTransport::Anthropic {
            assert_eq!(final_body["tool_choice"], json!({"type":"none"}));
            assert_eq!(messages.len(), 1);
            assert_eq!(
                messages[0]["content"][1],
                json!({"type":"text","text":"finish"})
            );
        } else {
            assert_eq!(final_body["tool_choice"], "none");
            assert_eq!(messages[1], json!({"role":"user","content":"finish"}));
        }
        assert_eq!(finalizer.validate_text("answer".into()).unwrap(), "answer");
        assert!(matches!(
            finalizer.validate_text(String::new()),
            Err(RunError::EmptyFinalizer)
        ));
    }
}

#[test]
fn direct_lifecycle_finalization_disabled_does_not_append_a_turn() {
    let mut finalizer = Finalization::default();
    let mut messages = vec![json!({"role":"user","content":"prompt"})];
    let original = messages.clone();
    assert!(matches!(
        finalizer.start(
            RunLimit::Cap,
            false,
            ApiTransport::OpenAiCompatible,
            &mut messages,
            "finish"
        ),
        Err(RunError::Limit(RunLimit::Cap))
    ));
    assert_eq!(messages, original);
    assert_eq!(finalizer.limit(), None);
}

#[tokio::test]
async fn direct_lifecycle_finalizer_ignores_authorized_fixer_calls_and_does_not_repair_empty_text()
{
    use revu_core::{config::parse_config, test_support::TestContext};
    use revu_engine::{
        runner::{contracts::*, direct::DirectRunner, http::TransportError},
        tools::policy::{ToolContext, ToolHandler, ToolPolicy, Worktree},
    };
    use serde_json::Value;
    use std::{
        sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };
    use tokio_util::sync::CancellationToken;

    struct Script {
        got: Arc<Mutex<Vec<Value>>>,
        final_text: &'static str,
    }
    impl Transport for Script {
        fn complete<'a>(
            &'a self,
            request: TurnRequest<'a>,
        ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
            Box::pin(async move {
                self.got.lock().unwrap().push(request.body.clone());
                Ok(TurnResponse::new(
                    if request.body["tool_choice"].is_null() {
                        ""
                    } else {
                        self.final_text
                    }
                    .into(),
                    vec![ToolCall {
                        id: "call".into(),
                        name: "edit_file".into(),
                        input: json!({
                            "path": "edit.rs",
                            "old_text": "synthetic source",
                            "new_text": "updated synthetic source",
                        }),
                    }],
                    json!({"role":"assistant","content":[]}),
                    revu_engine::runner::usage::TurnAccounting::new(
                        request.route,
                        RunUsage {
                            input: 5,
                            output: 2,
                            ..RunUsage::default()
                        },
                        true,
                    ),
                ))
            })
        }
    }
    struct Edit(Arc<AtomicUsize>);
    impl ToolHandler for Edit {
        fn call<'a>(
            &'a self,
            name: &'a str,
            _: &'a Value,
            _: &'a ToolContext<'_>,
        ) -> BoxFuture<'a, Value> {
            Box::pin(async move {
                assert_eq!(name, "edit_file");
                self.0.fetch_add(1, Ordering::Relaxed);
                json!({"ok":true})
            })
        }
    }
    let cancel = CancellationToken::new();
    for (transport, extra) in [
        ("openai-compatible", ""),
        ("anthropic", "max_tokens = 2048"),
    ] {
        for (finalize, text, expected_steps, max_turns, tool_budget) in [
            (true, "answer", 2, 1, None),
            (true, "", 2, 1, None),
            (false, "not used", 1, 1, None),
            (true, "budget answer", 2, 5, Some(1)),
        ] {
            let root = TestContext::new().unwrap();
            std::fs::write(root.repo.join("edit.rs"), "synthetic source").unwrap();
            let config = parse_config(
                &format!(
                    r#"
[engine.direct]
models = {{ "provider/model" = "gateway" }}
[engine.direct.endpoints.gateway]
transport = "{transport}"
base_url = "http://127.0.0.1:1/v1"
{extra}
"#
                ),
                Some(&root.home),
                &root.repo,
            )
            .unwrap();
            let got = Arc::new(Mutex::new(Vec::new()));
            let edits = Arc::new(AtomicUsize::new(0));
            let worktree = Worktree::bind(&root.repo).unwrap();
            let policy = ToolPolicy::new(&[], None);
            let scope = worktree
                .mint_write_scope(&["edit.rs".into()], &policy)
                .unwrap();
            let mut runner = DirectRunner::with_transport(
                &config,
                worktree,
                policy,
                Some(Box::new(Edit(edits.clone()))),
                Box::new(Script {
                    got: got.clone(),
                    final_text: text,
                }),
            );
            runner.freeze_routes(&["provider/model"]).unwrap();
            let result = runner
                .run(RunOptions {
                    model: "provider/model",
                    agent: "fixer",
                    prompt: "synthetic",
                    max_turns: Some(max_turns),
                    timeout: Duration::from_secs(2),
                    tool_budget,
                    transport_retries: true,
                    telemetry: None,
                    finalize_on_limit: finalize,
                    write_scope: Some(&scope),
                    cache_key: None,
                    variant: None,
                    cancel: &cancel,
                })
                .await;
            let meta = if finalize && !text.is_empty() {
                let result = result.unwrap();
                assert_eq!(result.text, text);
                result.meta
            } else {
                let error = result.unwrap_err();
                if finalize {
                    assert!(matches!(error.kind, RunError::EmptyFinalizer));
                } else {
                    assert!(matches!(error.kind, RunError::Limit(RunLimit::Cap)));
                }
                *error.meta
            };
            assert_eq!(meta.limit, Some(RunLimit::Cap));
            assert_eq!(meta.steps, expected_steps);
            assert_eq!(meta.usage.input, expected_steps as u64 * 5);
            assert_eq!(meta.evidence.entries().len(), 1);
            assert_eq!(edits.load(Ordering::Relaxed), 1);
            let requests = got.lock().unwrap();
            assert_eq!(requests.len(), expected_steps);
            assert!(
                requests[0]["tools"]
                    .as_array()
                    .is_some_and(|tools| !tools.is_empty())
            );
            if finalize {
                assert_eq!(requests[0]["tools"], requests[1]["tools"]);
                assert_eq!(
                    requests[1]["tool_choice"],
                    if transport == "anthropic" {
                        json!({"type":"none"})
                    } else {
                        json!("none")
                    }
                );
            }
        }
    }
}
