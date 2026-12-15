//! The sole runner: frozen trusted routes, bundled agents, and bounded turns.

use std::{collections::BTreeMap, time::Duration};

use revu_core::config::Config;
use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};

use super::{
    contracts::*,
    http::{ANTHROPIC_VERSION, ApiTransport, HttpClient, HttpRequest, TransportError},
    registry::{Agent, AgentName, Registry, framed_digest},
    routing::{Route, RouteError, TrustedRoutes},
};
use crate::tools::policy::{TOOL_LAYER_VERSION, ToolContext, ToolHandler, ToolPolicy, Worktree};

pub struct DirectRunner {
    trusted: TrustedRoutes,
    frozen: Option<BTreeMap<String, Route>>,
    execution: BTreeMap<(String, String), Option<String>>,
    registry: Registry,
    worktree: Worktree,
    policy: ToolPolicy,
    transport: Box<dyn Transport>,
    tools: Option<Box<dyn ToolHandler>>,
    max_turns: usize,
}

type Environment = dyn Fn(&str) -> Option<String> + Send + Sync;

pub fn create_runner(
    config: &Config,
    worktree: Worktree,
    policy: ToolPolicy,
    tools: Option<Box<dyn ToolHandler>>,
    environment: Box<Environment>,
) -> Result<DirectRunner, TransportError> {
    Ok(DirectRunner::with_transport(
        config,
        worktree,
        policy,
        tools,
        Box::new(ApiDispatch {
            client: HttpClient::new()?,
            environment,
        }),
    ))
}

impl DirectRunner {
    pub fn with_transport(
        config: &Config,
        worktree: Worktree,
        policy: ToolPolicy,
        tools: Option<Box<dyn ToolHandler>>,
        transport: Box<dyn Transport>,
    ) -> Self {
        Self {
            trusted: TrustedRoutes::from_config(config),
            frozen: None,
            execution: BTreeMap::new(),
            registry: Registry::bundled(),
            worktree,
            policy,
            tools,
            transport,
            max_turns: config["engine"]["max_turns"]
                .as_u64()
                .map_or(45, |n| n as usize),
        }
    }

    pub fn route(&self, model: &str) -> Option<&Route> {
        self.frozen.as_ref()?.get(model)
    }

    pub fn check(&self, env: &dyn Fn(&str) -> Option<String>) -> Result<(), RouteError> {
        self.trusted.check(env)
    }

    async fn execute(
        &self,
        options: &RunOptions<'_>,
        meta: &mut RunMeta,
    ) -> Result<String, RunError> {
        let route = self.route(options.model).ok_or(RunError::Authority)?;
        let agent = self
            .registry
            .get(options.agent)
            .ok_or(RunError::Authority)?;
        let write_allowed = agent.definition.name == AgentName::Fixer
            && agent.definition.writes
            && agent
                .definition
                .tools
                .iter()
                .any(|tool| tool == "edit_file")
            && options
                .write_scope
                .is_some_and(|scope| scope.belongs_to(&self.worktree));
        if (agent.definition.writes || options.write_scope.is_some()) && !write_allowed {
            return Err(RunError::Authority);
        }
        let context = ToolContext::new(&self.worktree, &self.policy, agent, options.write_scope);
        let offered = self.policy.offered_tools(agent, write_allowed);
        let anthropic = route.transport() == ApiTransport::Anthropic;
        let mut messages = if anthropic {
            vec![json!({"role":"user","content":anthropic_input(options.prompt)})]
        } else {
            vec![
                json!({"role":"system","content":agent.prompt}),
                json!({"role":"user","content":options.prompt}),
            ]
        };
        let maximum = options.max_turns.unwrap_or(self.max_turns).min(500);
        let mut deadline = Instant::now() + options.timeout.min(Duration::from_secs(1800));
        loop {
            if options.cancel.is_cancelled() {
                return Err(RunError::Aborted);
            }
            if meta.limit.is_none() {
                let limit = if Instant::now() >= deadline {
                    Some(RunLimit::Timeout)
                } else if meta.steps >= maximum {
                    Some(RunLimit::Cap)
                } else {
                    None
                };
                if let Some(limit) = limit {
                    meta.limit = Some(limit);
                    if !options.finalize_on_limit {
                        return Err(RunError::Limit(limit));
                    }
                    let grace = Instant::now() + Duration::from_secs(60);
                    deadline = if limit == RunLimit::Cap {
                        deadline.max(grace)
                    } else {
                        grace
                    };
                    append_finalizer(&mut messages, anthropic, &agent.definition.finalizer);
                }
            }
            let body = request_body(
                route,
                agent,
                &offered,
                &messages,
                meta.limit.is_some(),
                options,
            );
            let request_timeout = Duration::from_millis(
                route.endpoint()["request_timeout_ms"]
                    .as_u64()
                    .unwrap_or(120_000),
            );
            let mut attempts = 0;
            let result = loop {
                let expires = deadline.min(Instant::now() + request_timeout);
                let request = TurnRequest {
                    route,
                    body: &body,
                    timeout: expires.saturating_duration_since(Instant::now()),
                    cancel: options.cancel,
                };
                // Internal dispatch seam: subscription dispatch belongs here, not in a second runner.
                let response = tokio::select! {
                    biased;
                    () = options.cancel.cancelled() => return Err(RunError::Aborted),
                    result = timeout_at(expires, self.transport.complete(request)) => result.unwrap_or(Err(TransportError::Timeout)),
                };
                if let Err(error) = &response {
                    if matches!(
                        error,
                        TransportError::Timeout
                            | TransportError::Network
                            | TransportError::Protocol(_)
                            | TransportError::Http {
                                status: 500..=599,
                                ..
                            }
                    ) {
                        meta.usage_complete = false;
                    }
                    let can_retry = (!anthropic || *error == TransportError::Timeout)
                        && error.retryable()
                        && attempts < 3;
                    if can_retry {
                        let pause = retry_delay(error, attempts);
                        if Instant::now() + pause < deadline {
                            tokio::select! {
                                biased;
                                () = options.cancel.cancelled() => return Err(RunError::Aborted),
                                () = tokio::time::sleep(pause) => {},
                            }
                            attempts += 1;
                            continue;
                        }
                    }
                }
                break response;
            };
            let response = match result {
                Err(TransportError::Timeout)
                    if Instant::now() >= deadline && meta.limit.is_none() =>
                {
                    continue;
                }
                Err(TransportError::Aborted) => return Err(RunError::Aborted),
                other => other?,
            };
            meta.steps += 1;
            meta.usage_complete &= response.usage_complete;
            add_usage(&mut meta.usage, &response.usage);
            if meta.limit.is_some() || response.calls.is_empty() {
                if meta.limit.is_some() && response.text.is_empty() {
                    return Err(RunError::EmptyFinalizer);
                }
                return Ok(response.text);
            }
            messages.push(response.assistant_message);
            let mut native = Vec::new();
            for call in response.calls {
                let output = if offered.contains(&call.name.as_str())
                    && let Some(tools) = &self.tools
                {
                    tokio::select! {
                        biased;
                        () = options.cancel.cancelled() => return Err(RunError::Aborted),
                        result = timeout_at(deadline, tools.call(&call.name, &call.input, &context)) => result.unwrap_or_else(|_| json!({"ok":false,"error":"tool deadline exceeded"})),
                    }
                } else {
                    json!({"ok":false,"error":"tool unavailable"})
                };
                if anthropic {
                    let mut block = json!({"type":"tool_result","tool_use_id":call.id,"content":output.to_string()});
                    if output["ok"] == false {
                        block["is_error"] = json!(true);
                    }
                    native.push(block);
                } else {
                    messages.push(
                        json!({"role":"tool","tool_call_id":call.id,"content":output.to_string()}),
                    );
                }
            }
            if anthropic {
                messages.push(json!({"role":"user","content":native}));
            }
        }
    }
}

impl Runner for DirectRunner {
    fn freeze_routes(&mut self, models: &[&str]) -> Result<(), RouteError> {
        if let Some(frozen) = &self.frozen {
            return if models.iter().all(|model| frozen.contains_key(*model)) {
                Ok(())
            } else {
                Err(RouteError::NotFrozen)
            };
        }
        self.frozen = Some(self.trusted.freeze(models)?);
        Ok(())
    }

    fn signature(&self, model: &str, name: &str) -> Option<String> {
        self.agent_signature(model, name, self.registry.get(name)?)
    }

    fn execution_signature(&self, model: &str, agent: &str) -> Option<String> {
        self.execution
            .get(&(model.into(), agent.into()))
            .cloned()
            .unwrap_or_else(|| self.signature(model, agent))
    }

    fn billing_for_model(&self, model: &str) -> Option<Billing> {
        self.route(model).map(Route::billing)
    }

    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        Box::pin(async move {
            let key = (options.model.to_owned(), options.agent.to_owned());
            let previous = self.execution.insert(key.clone(), None);
            let mut meta = RunMeta::default();
            match self.execute(&options, &mut meta).await {
                Ok(text) => {
                    let signature = self.signature(options.model, options.agent);
                    let stable = previous.is_none_or(|prior| prior == signature);
                    self.execution.insert(key, signature.filter(|_| stable));
                    Ok(RunResult { text, meta })
                }
                Err(kind) => {
                    if matches!(kind, RunError::Aborted) {
                        meta.limit = None;
                    }
                    Err(RunFailure {
                        kind,
                        meta: Box::new(meta),
                    })
                }
            }
        })
    }
}

impl DirectRunner {
    fn agent_signature(&self, model: &str, name: &str, agent: &Agent) -> Option<String> {
        let route = self.route(model)?;
        if agent.definition.writes {
            return None;
        }
        let digest = self.registry.digest(Some(agent.definition.name));
        let tools = json!(self.policy.offered_tools(agent, false)).to_string();
        let ignore = json!(self.policy.ignores()).to_string();
        let host = &route.url()[url::Position::BeforeHost..url::Position::AfterPort];
        let endpoint = route.endpoint();
        let transport = endpoint["transport"].as_str()?;
        let mut parts = vec![
            digest,
            TOOL_LAYER_VERSION.into(),
            name.into(),
            tools,
            ignore,
            transport.into(),
            host.into(),
            route.model().into(),
        ];
        match route.transport() {
            ApiTransport::OpenAiCompatible => parts.extend([
                json!(route.provider_pin()).to_string(),
                json!({"prompt_cache_key":endpoint["prompt_cache_key"],"reasoning_effort":endpoint["reasoning_effort"],"provider_routing":endpoint["provider_routing"]}).to_string(),
            ]),
            ApiTransport::Anthropic => parts.extend([
                ANTHROPIC_VERSION.into(), endpoint["max_tokens"].to_string(),
                json!({"thinking":endpoint["thinking"],"budgets":endpoint["thinking_budgets"]}).to_string(), "cache-breakpoint-policy:1".into(),
            ]),
        }
        if route.billing() == Billing::Subscription {
            parts.push("billing:subscription:1".into());
        }
        Some(framed_digest(
            "direct-runner",
            parts.iter().map(String::as_bytes),
        ))
    }
}

#[cfg(test)]
#[test]
fn direct_identity_registry_tool_order_affects_both_signatures() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../parity/direct/identity.json")).unwrap();
    let root = revu_core::test_support::TestContext::new().unwrap();
    for (transport, extra) in [
        ("openai-compatible", ""),
        ("anthropic", "max_tokens = 2048"),
    ] {
        let config = revu_core::config::parse_config(
            &format!(
                r#"
[engine.direct]
models = {{ "provider/model" = "local" }}
[engine.direct.endpoints.local]
transport = "{transport}"
base_url = "http://127.0.0.1:9161/v1"
{extra}
"#
            ),
            Some(&root.home),
            &root.repo,
        )
        .unwrap();
        let mut runner = create_runner(
            &config,
            Worktree::bind(&root.repo).unwrap(),
            ToolPolicy::new(&[], None),
            None,
            Box::new(|_| None),
        )
        .unwrap();
        runner.freeze_routes(&["provider/model"]).unwrap();
        let mut agent = runner.registry.get("reviewer").unwrap().clone();
        agent.definition.tools.reverse();
        let expected = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["name"] == "order" && case["endpoint"]["transport"] == transport)
            .unwrap();
        assert_eq!(
            runner
                .agent_signature("provider/model", "reviewer", &agent)
                .unwrap(),
            expected["signature"]
        );
        assert_ne!(
            runner.signature("provider/model", "reviewer").unwrap(),
            expected["signature"]
        );
    }
}

fn add_usage(total: &mut RunUsage, step: &RunUsage) {
    if total.turns == 0 {
        total.first_turn_cache_read = step.first_turn_cache_read;
    }
    total.input = total.input.saturating_add(step.input);
    total.cache_read = total.cache_read.saturating_add(step.cache_read);
    total.cache_write = total.cache_write.saturating_add(step.cache_write);
    total.output = total.output.saturating_add(step.output);
    total.reasoning = total.reasoning.saturating_add(step.reasoning);
    total.turns = total.turns.saturating_add(1);
}

fn retry_delay(error: &TransportError, attempt: u32) -> Duration {
    if let TransportError::Http {
        retry_after: Some(value),
        ..
    } = error
    {
        if let Ok(seconds) = value.parse::<u64>() {
            if seconds > 0 {
                // All run deadlines are at most 30 minutes plus finalizer grace.
                return Duration::from_secs(seconds.min(3600));
            }
        } else if let Ok(date) = chrono::DateTime::parse_from_rfc2822(value) {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            let delay =
                Duration::from_millis(date.timestamp_millis().max(0) as u64).saturating_sub(now);
            if !delay.is_zero() {
                return delay;
            }
        }
    }
    Duration::from_millis(100 * 2_u64.pow(attempt))
}

fn anthropic_input(prompt: &str) -> Vec<Value> {
    const MARKER: &str = "<!-- revu:volatile -->";
    if let Some(start) = prompt.find(MARKER)
        && start > 0
        && start + MARKER.len() < prompt.len()
    {
        let (stable, rest) = prompt.split_at(start + MARKER.len());
        return vec![
            json!({"type":"text","text":stable,"cache_control":{"type":"ephemeral"}}),
            json!({"type":"text","text":rest}),
        ];
    }
    vec![json!({"type":"text","text":prompt})]
}

fn append_finalizer(messages: &mut Vec<Value>, anthropic: bool, prompt: &str) {
    if anthropic
        && let Some(last) = messages.last_mut()
        && let Some(content) = last["content"].as_array_mut()
        && content.iter().any(|block| block["type"] == "tool_result")
    {
        content.push(json!({"type":"text","text":prompt}));
    } else {
        messages.push(json!({"role":"user","content":prompt}));
    }
}

fn request_body(
    route: &Route,
    agent: &Agent,
    offered: &[&str],
    messages: &[Value],
    finalizing: bool,
    options: &RunOptions<'_>,
) -> Value {
    let ep = route.endpoint();
    let anthropic = route.transport() == ApiTransport::Anthropic;
    let tools = tool_definitions(agent, offered, anthropic);
    if anthropic {
        let mut body = json!({"model":route.model(),"max_tokens":ep["max_tokens"],"system":[{"type":"text","text":agent.prompt,"cache_control":{"type":"ephemeral"}}],"messages":messages});
        if !tools.is_empty() {
            body["tools"] = json!(tools);
            if finalizing {
                body["tool_choice"] = json!({"type":"none"});
            }
        }
        if ep["thinking"] == true
            && let Some(variant @ ("low" | "medium" | "high")) = options.variant
        {
            body["thinking"] =
                json!({"type":"enabled","budget_tokens":ep["thinking_budgets"][variant]});
        }
        body
    } else {
        let mut body = json!({"model":route.model(),"messages":messages});
        if !tools.is_empty() {
            body["tools"] = json!(tools);
        }
        if finalizing {
            body["tool_choice"] = json!("none");
        }
        if ep["prompt_cache_key"] == true
            && let Some(key) = options.cache_key.filter(|key| !key.is_empty())
        {
            body["prompt_cache_key"] = json!(key);
        }
        if ep["reasoning_effort"] == true
            && let Some(variant @ ("low" | "medium" | "high")) = options.variant
        {
            body["reasoning_effort"] = json!(variant);
        }
        if ep["provider_routing"] == true
            && let Some(pin) = route.provider_pin()
        {
            body["provider"] = json!({"order":pin,"allow_fallbacks":false});
        }
        body
    }
}

fn tool_definitions(agent: &Agent, offered: &[&str], anthropic: bool) -> Vec<Value> {
    let string = json!({"type":"string","minLength":1});
    let line = json!({"type":"integer","minimum":1});
    let specs = [
        (
            "read_file",
            "Read a repository file or line range.",
            json!({"path":string,"start_line":line,"end_line":line}),
            vec!["path"],
            true,
        ),
        (
            "read_signatures",
            "Read parsed declarations from a repository file.",
            json!({"path":string}),
            vec!["path"],
            true,
        ),
        (
            "grep",
            "Search repository text with a pattern.",
            json!({"pattern":string,"path":string,"glob":string}),
            vec!["pattern"],
            true,
        ),
        (
            "glob",
            "Find repository paths matching a glob.",
            json!({"pattern":string}),
            vec!["pattern"],
            true,
        ),
        (
            "list",
            "List one repository directory level.",
            json!({"path":{"type":"string"}}),
            vec![],
            true,
        ),
        (
            "git",
            "Run an allowlisted Git subcommand with separate argv and -- pathspecs.",
            json!({"subcommand":{"type":"string","enum":agent.definition.git_allow},"args":{"type":"array","items":{"type":"string"}}}),
            vec!["subcommand", "args"],
            true,
        ),
        (
            "gitnexus_impact",
            "Analyze symbol impact with GitNexus.",
            json!({"symbol":{"type":"string","minLength":1,"maxLength":200},"file":{"type":"string","minLength":1,"maxLength":512},"direction":{"type":"string","enum":["upstream","downstream"],"default":"upstream"},"depth":{"type":"integer","minimum":1,"maximum":3,"default":2}}),
            vec!["symbol"],
            false,
        ),
        (
            "gitnexus_context",
            "Read symbol context with GitNexus.",
            json!({"name":{"type":"string","minLength":1,"maxLength":200},"file":{"type":"string","minLength":1,"maxLength":512}}),
            vec!["name"],
            false,
        ),
        (
            "edit_file",
            "Replace exactly one non-empty old_text occurrence in an allowlisted existing text file. Preserve all other bytes; no create/delete or mode changes. Both texts are capped at 64 KiB.",
            json!({"path":string,"old_text":string,"new_text":{"type":"string"}}),
            vec!["path", "old_text", "new_text"],
            false,
        ),
    ];
    specs.into_iter().filter(|(name, ..)| offered.contains(name)).map(|(name, description, properties, required, additional)| {
        let mut schema = json!({"type":"object","properties":properties});
        if !required.is_empty() { schema["required"] = json!(required); }
        schema["additionalProperties"] = json!(additional);
        if name == "read_file" { schema["dependentRequired"] = json!({"start_line":["end_line"],"end_line":["start_line"]}); }
        if anthropic { json!({"name":name,"description":description,"input_schema":schema}) }
        else { json!({"type":"function","function":{"name":name,"description":description,"parameters":schema}}) }
    }).collect()
}

struct ApiDispatch {
    client: HttpClient,
    environment: Box<Environment>,
}

impl Transport for ApiDispatch {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            let route = request.route;
            let bytes = self
                .client
                .post(
                    HttpRequest {
                        transport: route.transport(),
                        base_url: route.base_url(),
                        key_env: route.endpoint()["api_key_env"].as_str(),
                        body: request.body,
                        timeout: request.timeout,
                        cancel: request.cancel,
                    },
                    self.environment.as_ref(),
                )
                .await?;
            decode_turn(route.transport(), &bytes)
        })
    }
}

// Minimal normalization for foundation integration; provider-specific accounting
// and full wire validation are the adapter owners' responsibility.
fn decode_turn(transport: ApiTransport, bytes: &[u8]) -> Result<TurnResponse, TransportError> {
    let invalid = TransportError::Protocol("malformed completion response");
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|_| TransportError::Protocol("malformed completion response"))?;
    let usage = &value["usage"];
    let count = |key: &str| usage[key].as_u64().unwrap_or(0);
    let (text, calls, assistant_message, usage, usage_complete) = match transport {
        ApiTransport::OpenAiCompatible => {
            let message = value["choices"]
                .get(0)
                .and_then(|choice| choice.get("message"))
                .filter(|v| v.is_object())
                .ok_or(invalid)?;
            let calls = message["tool_calls"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|call| ToolCall {
                    id: call["id"].as_str().unwrap_or("invalid").to_owned(),
                    name: call["function"]["name"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    input: call["function"]["arguments"]
                        .as_str()
                        .and_then(|input| serde_json::from_str(input).ok())
                        .unwrap_or(Value::Null),
                })
                .collect();
            let prompt = count("prompt_tokens");
            let completion = count("completion_tokens");
            let reported_cache = usage["prompt_tokens_details"]["cached_tokens"]
                .as_u64()
                .or_else(|| usage["prompt_cache_hit_tokens"].as_u64());
            let reported_reasoning =
                usage["completion_tokens_details"]["reasoning_tokens"].as_u64();
            let cached = reported_cache.filter(|n| *n <= prompt && usage["prompt_tokens"].is_u64());
            let reasoning = reported_reasoning
                .filter(|n| *n <= completion && usage["completion_tokens"].is_u64());
            (
                message["content"].as_str().unwrap_or_default().to_owned(),
                calls,
                message.clone(),
                RunUsage {
                    input: prompt - cached.unwrap_or_default(),
                    cache_read: cached.unwrap_or_default(),
                    output: completion - reasoning.unwrap_or_default(),
                    reasoning: reasoning.unwrap_or_default(),
                    first_turn_cache_read: cached,
                    ..Default::default()
                },
                usage["prompt_tokens"].is_u64()
                    && usage["completion_tokens"].is_u64()
                    && reported_cache == cached
                    && reported_reasoning == reasoning,
            )
        }
        ApiTransport::Anthropic => {
            if value["role"] != "assistant" || value["type"] != "message" {
                return Err(invalid);
            }
            let blocks = value["content"].as_array().ok_or(invalid)?;
            let text = blocks
                .iter()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str())
                .collect::<String>();
            let calls = blocks
                .iter()
                .filter(|b| b["type"] == "tool_use")
                .map(|b| ToolCall {
                    id: b["id"].as_str().unwrap_or_default().into(),
                    name: b["name"].as_str().unwrap_or_default().into(),
                    input: b["input"].clone(),
                })
                .collect();
            (
                text,
                calls,
                json!({"role":"assistant","content":blocks}),
                RunUsage {
                    input: count("input_tokens"),
                    output: count("output_tokens"),
                    cache_read: count("cache_read_input_tokens"),
                    cache_write: count("cache_creation_input_tokens"),
                    first_turn_cache_read: Some(count("cache_read_input_tokens")),
                    ..Default::default()
                },
                usage["input_tokens"].is_u64() && usage["output_tokens"].is_u64(),
            )
        }
    };
    Ok(TurnResponse {
        text,
        calls,
        assistant_message,
        usage,
        usage_complete,
    })
}
