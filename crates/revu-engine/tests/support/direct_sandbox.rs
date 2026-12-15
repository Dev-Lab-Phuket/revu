use revu_core::{config::parse_config, test_support::TestContext};
use revu_engine::{
    runner::{contracts::*, http::TransportError, usage::TurnAccounting},
    tools::policy::{ToolHandler, ToolPolicy, Worktree, WriteScope},
};
use serde_json::{Value, json};
use std::{sync::Mutex, time::Duration};
use tokio_util::sync::CancellationToken;

const MODEL: &str = "provider/model";

struct FixtureTransport(Mutex<Vec<ToolCall>>);

impl Transport for FixtureTransport {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            let calls = std::mem::take(&mut *self.0.lock().unwrap());
            let text = if calls.is_empty() { "done" } else { "" };
            Ok(TurnResponse::new(
                text.into(),
                calls,
                json!({"role":"assistant","content":text}),
                TurnAccounting::new(request.route, Default::default(), true),
            ))
        })
    }
}

pub async fn run(
    ctx: &TestContext,
    policy: ToolPolicy,
    handler: Box<dyn ToolHandler>,
    agent: &str,
    scope: Option<&WriteScope>,
    calls: &[(&str, Value)],
) -> Result<RunResult, RunFailure> {
    let cfg = parse_config(
        r#"
[engine.direct]
models = { "provider/model" = "local" }
[engine.direct.endpoints.local]
transport = "openai-compatible"
base_url = "http://127.0.0.1:9161/v1"
"#,
        Some(&ctx.home),
        &ctx.repo,
    )
    .unwrap();
    let transport = FixtureTransport(Mutex::new(
        calls
            .iter()
            .enumerate()
            .map(|(i, (name, input))| ToolCall {
                id: i.to_string(),
                name: (*name).into(),
                input: input.clone(),
            })
            .collect(),
    ));
    let mut runner = revu_engine::runner::direct::DirectRunner::with_transport(
        &cfg,
        Worktree::bind(&ctx.repo).unwrap(),
        policy,
        Some(handler),
        Box::new(transport),
    );
    runner.freeze_routes(&[MODEL]).unwrap();
    runner
        .run(RunOptions {
            model: MODEL,
            agent,
            prompt: "fixture",
            max_turns: Some(2),
            tool_budget: None,
            transport_retries: true,
            telemetry: None,
            timeout: Duration::from_secs(15),
            finalize_on_limit: false,
            write_scope: scope,
            cache_key: None,
            variant: None,
            cancel: &CancellationToken::new(),
        })
        .await
}
