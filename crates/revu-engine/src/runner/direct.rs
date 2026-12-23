//! The sole runner: frozen trusted routes, bundled agents, and bounded turns.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use revu_core::config::Config;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep_until};

use super::{
    admission::{AdmissionGuards, AdmittedRunner},
    anthropic,
    codex_adapter::{self, Request as CodexRequest},
    codex_lifecycle::{CodexTask, CodexTurn},
    codex_route::CodexHost,
    contracts::*,
    deadline::{RequestDeadline, finalizer_deadline, retry_wait},
    finalization::Finalization,
    http::{ANTHROPIC_VERSION, ApiTransport, HttpClient, HttpRequest, TransportError},
    openai_compatible,
    registry::{Agent, AgentName, Registry, framed_digest},
    retry::{RetryDecision, RetryPolicy, http_retry_after},
    routing::{Route, RouteError, TrustedRoutes},
    telemetry::TurnTelemetry,
    usage::{TurnAccounting, UsageAccumulator},
};
use crate::tools::{
    dispatch::{DispatchBudget, SandboxTools, serialize_tool_output},
    evidence::EvidenceDetail,
    policy::{TOOL_LAYER_VERSION, ToolContext, ToolHandler, ToolPolicy, Worktree},
};
use revu_core::runner::{RunInputDigest, ToolStatus};

pub(crate) const HOSTED_COMPLETION_TOKENS: u64 = 4_096;

pub struct DirectRunner {
    trusted: Arc<TrustedRoutes>,
    frozen: Option<Arc<BTreeMap<String, Route>>>,
    execution: BTreeMap<(String, String), Option<String>>,
    registry: Arc<Registry>,
    local: Option<Arc<LocalTools>>,
    transport: Arc<dyn Transport>,
    max_turns: usize,
    codex: Option<(Arc<CodexHost>, Arc<HttpClient>)>,
    codex_notice: Option<Arc<NoticeSink>>,
}

struct LocalTools {
    worktree: Worktree,
    policy: ToolPolicy,
    handler: Box<dyn ToolHandler>,
}

type NoticeSink = dyn for<'a> Fn(CodexNotice<'a>) + Send + Sync;
type Environment = dyn Fn(&str) -> Option<String> + Send + Sync;

pub enum CodexNotice<'a> {
    Fallback {
        model: &'a str,
        from: &'a str,
        to: &'a str,
        billing: Billing,
    },
    Protocol(super::codex_sse::StreamError),
}

pub fn create_runner(
    config: &Config,
    worktree: Worktree,
    policy: ToolPolicy,
    tools: Option<Box<dyn ToolHandler>>,
    environment: Box<Environment>,
) -> Result<DirectRunner, TransportError> {
    let http = Arc::new(HttpClient::new()?);
    Ok(DirectRunner::with_transport(
        config,
        worktree,
        policy,
        tools,
        Box::new(ApiDispatch {
            client: http,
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
            trusted: Arc::new(TrustedRoutes::from_config(config)),
            frozen: None,
            execution: BTreeMap::new(),
            registry: Arc::new(Registry::bundled()),
            local: Some(Arc::new(LocalTools {
                worktree,
                policy,
                handler: tools.unwrap_or_else(|| Box::new(SandboxTools::default())),
            })),
            transport: Arc::from(transport),
            max_turns: config["engine"]["max_turns"]
                .as_u64()
                .map_or(45, |n| n as usize),
            codex: None,
            codex_notice: None,
        }
    }

    /// A fixed API route with no worktree, policy, or host handler to dispatch to.
    #[cfg(unix)]
    pub(crate) fn hosted_chat(
        endpoint: url::Url,
        model: &str,
        transport: Arc<dyn Transport>,
    ) -> Self {
        Self {
            trusted: Arc::new(TrustedRoutes::empty()),
            frozen: Some(Arc::new(BTreeMap::from([(
                model.to_owned(),
                Route::hosted_chat(endpoint, model),
            )]))),
            execution: BTreeMap::new(),
            registry: Arc::new(Registry::bundled()),
            local: None,
            transport,
            max_turns: 1,
            codex: None,
            codex_notice: None,
        }
    }

    /// Explicit host authority; never inferred from repository data.
    pub fn with_codex(mut self, host: CodexHost, http: Arc<HttpClient>) -> Self {
        self.codex = Some((Arc::new(host), http));
        self
    }

    pub fn with_codex_notices(
        mut self,
        report: impl Fn(CodexNotice<'_>) + Send + Sync + 'static,
    ) -> Self {
        self.codex_notice = Some(Arc::new(report));
        self
    }

    fn codex_notice(&self, notice: CodexNotice<'_>) {
        if let Some(report) = &self.codex_notice {
            report(notice);
        } else if let CodexNotice::Fallback {
            model, from, to, ..
        } = notice
        {
            use std::io::Write as _;
            let _ = writeln!(
                std::io::stderr().lock(),
                "explicit fallback: {model}: {from} → {to} (pre-existing subscription exhaustion; target billing applies)"
            );
        }
    }

    /// Attach the host's live admission policy without adding another execution loop.
    pub fn with_admission(self, guards: AdmissionGuards<'_>) -> AdmittedRunner<'_, Self> {
        AdmittedRunner::new(self, guards)
    }

    /// Fork a session after route admission. Sessions share the exact selected
    /// routes and trusted tools but not their mutable execution signatures.
    pub(crate) fn fork_frozen(&self) -> Result<Self, RouteError> {
        Ok(Self {
            trusted: self.trusted.clone(),
            frozen: Some(self.frozen.clone().ok_or(RouteError::NotFrozen)?),
            execution: BTreeMap::new(),
            registry: self.registry.clone(),
            local: self.local.clone(),
            transport: self.transport.clone(),
            max_turns: self.max_turns,
            codex: self.codex.clone(),
            codex_notice: self.codex_notice.clone(),
        })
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
        let hosted = self.local.is_none();
        if hosted
            && (!matches!(
                agent.definition.name,
                AgentName::Reviewer | AgentName::Verifier
            ) || options.transport_retries
                || options.finalize_on_limit)
        {
            return Err(RunError::Authority);
        }
        let write_allowed = agent.definition.name == AgentName::Fixer
            && agent.definition.writes
            && agent
                .definition
                .tools
                .iter()
                .any(|tool| tool == "edit_file")
            && self.local.as_ref().is_some_and(|local| {
                options
                    .write_scope
                    .is_some_and(|scope| scope.belongs_to(&local.worktree))
            });
        if (agent.definition.writes || options.write_scope.is_some()) && !write_allowed {
            return Err(RunError::Authority);
        }
        meta.application_prompt = Some(RunInputDigest {
            bytes: options.prompt.len() as u64,
            sha256: crate::input::pack::prompt_digest([options.prompt]),
        });
        meta.session_id = Some(uuid::Uuid::new_v4().to_string());
        let (effort, ignored) = dispatch_effort(route, options.variant);
        meta.variant_ignored = ignored.then_some(true);
        meta.backend = Some("direct");
        meta.endpoint = Some(route.alias().to_owned());
        meta.fallback_from = route.fallback_from().map(str::to_owned);
        meta.billing = Some(route.billing());
        let transport = route.transport();
        let anthropic = transport == Some(ApiTransport::Anthropic);
        let mut codex = if route.codex().is_some() {
            let (host, http) = self.codex.as_ref().ok_or(RunError::Authority)?;
            Some(CodexTask::new(host, route, Arc::clone(http))?)
        } else {
            None
        };
        let offered = self.local.as_ref().map_or_else(Vec::new, |local| {
            local.policy.offered_tools(agent, write_allowed)
        });
        let mut budget = DispatchBudget::new(options.tool_budget.unwrap_or(usize::MAX));
        let mut messages = if codex.is_some() {
            vec![codex_adapter::user_text(options.prompt)]
        } else if anthropic {
            vec![json!({"role":"user","content":anthropic_input(options.prompt)})]
        } else {
            let system = if hosted {
                hosted_system(agent).ok_or(RunError::Authority)?
            } else {
                agent.prompt.to_owned()
            };
            vec![
                json!({"role":"system","content":system}),
                json!({"role":"user","content":options.prompt}),
            ]
        };
        let maximum = options.max_turns.unwrap_or(self.max_turns).min(500);
        let task_budget = options.timeout.min(Duration::from_secs(1800));
        let main_deadline = Instant::now() + task_budget;
        let reserved_finalization =
            agent.definition.name == AgentName::Reviewer && options.finalize_on_limit;
        let mut deadline = if reserved_finalization {
            main_deadline - Duration::from_secs(120).min(task_budget / 5)
        } else {
            main_deadline
        };
        let mut finalization = Finalization::default();
        let mut turns = TurnLifecycle {
            options,
            telemetry: TurnTelemetry::new(options.telemetry),
            usage: UsageAccumulator::default(),
            usage_complete_before_abort: None,
            strict_metering: hosted,
        };
        let result = loop {
            if options.cancel.is_cancelled() {
                break Err(RunError::Aborted);
            }
            if finalization.may_execute_tools() {
                let limit = meta.limit.or_else(|| {
                    if Instant::now() >= deadline {
                        Some(RunLimit::Timeout)
                    } else if meta.steps >= maximum {
                        Some(RunLimit::Cap)
                    } else {
                        None
                    }
                });
                if let Some(limit) = limit {
                    meta.limit = Some(limit);
                    if let Err(error) = finalization.start(
                        limit,
                        options.finalize_on_limit,
                        transport,
                        &mut messages,
                        &agent.definition.finalizer,
                    ) {
                        break Err(error);
                    }
                    deadline = if reserved_finalization {
                        main_deadline
                    } else {
                        finalizer_deadline(main_deadline, Instant::now(), limit)
                    };
                }
            }
            let reserved_deadline = (reserved_finalization && finalization.may_execute_tools())
                .then_some(main_deadline);
            let attempt = meta.steps + 1;
            let result = if let (Some(task), Some(model)) = (&mut codex, route.codex()) {
                let tools = tool_definitions(agent, &offered, false)
                    .into_iter()
                    .map(|tool| {
                        let mut definition = tool["function"].clone();
                        definition["type"] = json!("function");
                        definition["strict"] = Value::Null;
                        definition
                    })
                    .collect();
                let body = CodexRequest {
                    model: model.id(),
                    instructions: agent.prompt,
                    history: &messages,
                    tools,
                    session: options.cache_key.unwrap_or_else(|| task.session()),
                    effort,
                    allow_calls: finalization.may_execute_tools(),
                }
                .body();
                turns
                    .telemetry
                    .pending(
                        options.agent,
                        attempt,
                        task.complete(
                            CodexTurn {
                                route,
                                body: &body,
                                deadline,
                                reserved_deadline,
                                cancel: options.cancel,
                                retries: options.transport_retries,
                                on_retry: Some(&|reason| {
                                    turns.telemetry.retry(options.agent, attempt, reason);
                                }),
                                on_protocol: Some(&|error| {
                                    self.codex_notice(CodexNotice::Protocol(error))
                                }),
                            },
                            &mut turns.usage,
                        ),
                    )
                    .await
                    .map(|native| {
                        TurnResponse::new(
                            native.text,
                            native.calls,
                            Value::Array(native.history),
                            TurnAccounting::new(
                                route,
                                RunUsage {
                                    turns: 1,
                                    ..native.usage
                                },
                                native.usage_complete,
                            ),
                        )
                    })
            } else {
                let mut body = request_body(route, agent, &offered, &messages, options, effort);
                finalization.apply(transport.expect("API route"), &mut body);
                if hosted {
                    body["max_completion_tokens"] = json!(HOSTED_COMPLETION_TOKENS);
                }
                turns
                    .complete(
                        &*self.transport,
                        route,
                        &body,
                        deadline,
                        reserved_deadline,
                        attempt,
                    )
                    .await
            };
            let response = match result {
                Ok(response) => response,
                Err(RunError::Limit(limit)) if finalization.may_execute_tools() => {
                    meta.limit = Some(limit);
                    continue;
                }
                Err(RunError::Limit(RunLimit::Timeout)) => {
                    meta.finalizer_timed_out = true;
                    break Err(RunError::Limit(RunLimit::Timeout));
                }
                Err(error) => break Err(error),
            };
            turns.telemetry.completed(options.agent, attempt);
            meta.steps += 1;
            turns.usage.add(&response.accounting);
            if hosted && !response.calls.is_empty() {
                break Err(TransportError::Protocol("hosted model requested a tool").into());
            }
            if !finalization.may_execute_tools() || response.calls.is_empty() {
                break finalization.validate_text(response.text);
            }
            if codex.is_some() {
                if let Value::Array(items) = response.assistant_message {
                    messages.extend(items);
                }
            } else {
                messages.push(response.assistant_message);
            }
            let mut native = Vec::new();
            for (index, call) in response.calls.into_iter().enumerate() {
                if options.cancel.is_cancelled() {
                    break;
                }
                let output = match budget.admit(index, &offered, &call.name, &call.input) {
                    Ok(()) => self.execute_tool(agent, options, deadline, &call).await,
                    Err(output) => output,
                };
                let is_error = output["ok"] == false;
                let capped = index >= crate::tools::dispatch::MAX_TOOL_CALLS;
                let status = if is_error {
                    ToolStatus::Error
                } else {
                    ToolStatus::Completed
                };
                if capped || output["reason"] != "budget exhausted" {
                    if capped || !offered.contains(&call.name.as_str()) {
                        let mut input = json!({"tool":call.name});
                        if capped {
                            input["id"] = json!(call.id);
                        }
                        meta.evidence.record(
                            "unknown",
                            &input,
                            status,
                            EvidenceDetail::default(),
                            None,
                        );
                    } else {
                        meta.evidence.record(
                            &call.name,
                            &call.input,
                            status,
                            EvidenceDetail::default(),
                            response.credential.as_deref(),
                        );
                    }
                }
                let content = serialize_tool_output(&output, response.credential.as_deref());
                if anthropic {
                    let mut block =
                        json!({"type":"tool_result","tool_use_id":call.id,"content":content});
                    if is_error {
                        block["is_error"] = json!(true);
                    }
                    native.push(block);
                } else if codex.is_some() {
                    messages.push(
                        json!({"type":"function_call_output","call_id":call.id,"output":content}),
                    );
                } else {
                    messages.push(json!({"role":"tool","tool_call_id":call.id,"content":content}));
                }
            }
            if anthropic && !native.is_empty() {
                messages.push(json!({"role":"user","content":native}));
            }
            if budget.exhausted() && (reserved_deadline.is_none() || Instant::now() < deadline) {
                meta.limit = Some(RunLimit::Cap);
            }
        };
        let usage = turns.usage;
        meta.cost_reported = usage.cost_reported();
        meta.usage = usage.usage;
        meta.usage_complete = usage.usage_complete;
        meta.usage_complete_before_abort = turns.usage_complete_before_abort;
        meta.usage_details_complete = usage.usage_details_complete;
        meta.cache_read_complete = usage.cache_read_complete;
        meta.first_step_usage = usage.first_step_usage;
        meta.provider = usage.provider;
        result
    }

    async fn execute_tool(
        &self,
        agent: &Agent,
        options: &RunOptions<'_>,
        deadline: Instant,
        call: &ToolCall,
    ) -> Value {
        let Some(local) = &self.local else {
            return json!({"ok":false,"error":"tools unavailable"});
        };
        let cancel = options.cancel.child_token();
        let _cleanup = cancel.drop_guard_ref();
        let context = ToolContext::new(
            &local.worktree,
            &local.policy,
            agent,
            options.write_scope,
            &cancel,
        );
        let expired = || json!({"ok":false,"error":"tool deadline exceeded"});
        if Instant::now() >= deadline {
            return expired();
        }
        tokio::select! {
            biased;
            () = cancel.cancelled() => expired(),
            () = sleep_until(deadline) => expired(),
            result = local.handler.call(&call.name, &call.input, &context) => result,
        }
    }
}

struct TurnLifecycle<'a, 'run> {
    options: &'a RunOptions<'run>,
    telemetry: TurnTelemetry<'run>,
    usage: UsageAccumulator,
    usage_complete_before_abort: Option<bool>,
    strict_metering: bool,
}

impl TurnLifecycle<'_, '_> {
    async fn complete(
        &mut self,
        transport: &dyn Transport,
        route: &Route,
        body: &Value,
        deadline: Instant,
        reserved_deadline: Option<Instant>,
        attempt: usize,
    ) -> Result<TurnResponse, RunError> {
        let timeout = Duration::from_millis(
            route.endpoint()["request_timeout_ms"]
                .as_u64()
                .unwrap_or(120_000),
        );
        let policy = RetryPolicy {
            enabled: self.options.transport_retries,
            transport: route.transport().ok_or(RunError::Authority)?,
        };
        let mut retries = 0;
        loop {
            let now = Instant::now();
            let bounds = RequestDeadline::new(now, deadline, timeout);
            let request = TurnRequest {
                route,
                body,
                timeout: bounds.remaining(now),
                cancel: self.options.cancel,
            };
            let mut dispatched = false;
            let result = bounds
                .run(
                    self.options.cancel,
                    self.telemetry.pending(self.options.agent, attempt, async {
                        dispatched = true;
                        transport.complete(request).await
                    }),
                )
                .await;
            let error = match result {
                Ok(response) => return Ok(response),
                Err(TransportError::Aborted) => {
                    if dispatched {
                        if policy.transport == ApiTransport::OpenAiCompatible {
                            self.usage_complete_before_abort = Some(self.usage.usage_complete);
                        }
                        self.usage.mark_uncertain();
                    }
                    return Err(RunError::Aborted);
                }
                Err(error) => error,
            };
            if self.strict_metering && dispatched && error != TransportError::NotConnected {
                // An unaccounted dispatched request is never a known zero charge.
                self.usage.mark_uncertain();
            }
            let dispatched = dispatched
                && !matches!(
                    error,
                    TransportError::Authentication
                        | TransportError::Endpoint
                        | TransportError::Proxy
                        | TransportError::NotConnected
                );
            let now = Instant::now();
            let remaining = bounds.overall_remaining(now);
            let unix_ms = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
                .timestamp_millis();
            let outcome = policy.decide(
                &error,
                retries,
                remaining,
                unix_ms,
                dispatched,
                fastrand::f64,
            );
            if outcome.usage_incomplete && dispatched {
                self.usage.mark_uncertain();
            } else if outcome.cache_incomplete {
                self.usage.mark_cache_incomplete();
            }
            if let Some(reason) = outcome.reason {
                self.telemetry.retry(self.options.agent, attempt, reason);
            }
            // Anthropic does not retry HTTP failures during exploration. Honor the
            // header only for the handoff to a reserved final answer.
            let decision = if reserved_deadline.is_some()
                && policy.transport == ApiTransport::Anthropic
                && policy.enabled
                && error.retryable()
                && let Some(delay) = http_retry_after(&error, unix_ms).filter(|d| *d >= remaining)
            {
                RetryDecision::RetryAfterExceedsDeadline(delay)
            } else {
                outcome.decision
            };
            match decision
                .for_deadline(now, reserved_deadline, self.options.cancel)
                .await?
            {
                RetryDecision::ReturnError | RetryDecision::RetryAfterExceedsDeadline(_) => {
                    return Err(error.into());
                }
                RetryDecision::Deadline => {
                    if dispatched
                        && policy.transport == ApiTransport::Anthropic
                        && matches!(decision, RetryDecision::RetryAfterExceedsDeadline(_))
                        && let TransportError::Http { status, .. } = error
                        && (500..=599).contains(&status)
                    {
                        // This failed request may have used tokens before the handoff.
                        self.usage.mark_uncertain();
                    }
                    return Err(RunError::Limit(RunLimit::Timeout));
                }
                RetryDecision::Wait(delay) => {
                    retry_wait(delay, self.options.cancel)
                        .await
                        .map_err(|_| RunError::Aborted)?;
                    retries += 1;
                }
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
        let frozen = if let Some((host, _)) = &self.codex {
            host.freeze(&self.trusted, models)?
        } else {
            let routes = self.trusted.freeze(models)?;
            if routes.values().any(|r| r.codex().is_some()) {
                return Err(RouteError::CodexAdmission);
            }
            routes
        };
        for (model, route) in &frozen {
            if let Some(from) = route.fallback_from() {
                self.codex_notice(CodexNotice::Fallback {
                    model,
                    from,
                    to: route.alias(),
                    billing: route.billing(),
                });
            }
        }
        self.frozen = Some(Arc::new(frozen));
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
        let local = self.local.as_ref()?;
        let tools = json!(local.policy.offered_tools(agent, false)).to_string();
        let ignore = json!(local.policy.ignores()).to_string();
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
        ];
        if let Some(codex) = route.codex() {
            parts.push(codex.id().into());
            parts.push(
                codex
                    .signature_capabilities(endpoint["reasoning_effort"] == true)
                    .to_string(),
            );
            return Some(framed_digest(
                "direct-runner",
                parts.iter().map(String::as_bytes),
            ));
        }
        parts.extend([host.into(), route.model().into()]);
        match route.transport()? {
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

fn hosted_system(agent: &Agent) -> Option<String> {
    let policy = match agent.definition.name {
        AgentName::Reviewer => include_str!("direct/hosted-review.md"),
        AgentName::Verifier => include_str!("direct/hosted-verify.md"),
        _ => return None,
    };
    Some(format!("{}\n\n{policy}", agent.prompt))
}

#[cfg(unix)]
pub(crate) fn hosted_input_token_bound(body: &Value) -> Option<u64> {
    // Charge up to one input token per UTF-8 byte of the serialized request,
    // plus a framing allowance. The operator route must honor that bound.
    let bytes = serde_json::to_vec(body).ok()?.len() as u64;
    bytes.checked_add(4_096)
}

#[cfg(unix)]
pub(crate) fn hosted_request_token_bound(model: &str, role: &str, prompt: &str) -> Option<u64> {
    let registry = Registry::bundled();
    let system = hosted_system(registry.get(role)?)?;
    hosted_input_token_bound(&json!({
        "model": model,
        "messages": [{"role":"system","content":system}, {"role":"user","content":prompt}],
        "max_completion_tokens": HOSTED_COMPLETION_TOKENS,
    }))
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

fn dispatch_effort<'a>(route: &Route, variant: Option<&'a str>) -> (Option<&'a str>, bool) {
    let endpoint = route.endpoint();
    if let Some(model) = route.codex() {
        return model.effort(endpoint["reasoning_effort"] == true, variant);
    }
    let flag = if route.transport() == Some(ApiTransport::Anthropic) {
        "thinking"
    } else {
        "reasoning_effort"
    };
    let effort = variant
        .filter(|value| endpoint[flag] == true && matches!(*value, "low" | "medium" | "high"));
    (effort, effort.is_none() && variant.is_some())
}

fn request_body(
    route: &Route,
    agent: &Agent,
    offered: &[&str],
    messages: &[Value],
    options: &RunOptions<'_>,
    effort: Option<&str>,
) -> Value {
    let ep = route.endpoint();
    let anthropic = route.transport() == Some(ApiTransport::Anthropic);
    let tools = tool_definitions(agent, offered, anthropic);
    if anthropic {
        let mut body = json!({"model":route.model(),"max_tokens":ep["max_tokens"],"system":[{"type":"text","text":agent.prompt,"cache_control":{"type":"ephemeral"}}],"messages":messages});
        if !tools.is_empty() {
            body["tools"] = json!(tools);
        }
        if let Some(variant) = effort {
            body["thinking"] =
                json!({"type":"enabled","budget_tokens":ep["thinking_budgets"][variant]});
        }
        body
    } else {
        let mut body = json!({"model":route.model(),"messages":messages});
        if !tools.is_empty() {
            body["tools"] = json!(tools);
        }
        if ep["prompt_cache_key"] == true
            && let Some(key) = options.cache_key.filter(|key| !key.is_empty())
        {
            body["prompt_cache_key"] = json!(key);
        }
        if let Some(variant) = effort {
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
    client: Arc<HttpClient>,
    environment: Box<Environment>,
}

impl Transport for ApiDispatch {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            let route = request.route;
            let transport = route.transport().ok_or(TransportError::Endpoint)?;
            self.client
                .post_and_decode(
                    HttpRequest {
                        transport,
                        base_url: route.endpoint()["base_url"].as_str().unwrap_or_default(),
                        key_env: route.endpoint()["api_key_env"].as_str(),
                        body: request.body,
                        timeout: request.timeout,
                        cancel: request.cancel,
                    },
                    self.environment.as_ref(),
                    |bytes, key| {
                        let mut turn = match transport {
                            ApiTransport::OpenAiCompatible => {
                                openai_compatible::decode_turn_with_key(route, &bytes, key)
                            }
                            ApiTransport::Anthropic => anthropic::decode_turn(route, &bytes),
                        }?;
                        turn.credential = key.map(str::to_owned);
                        Ok(turn)
                    },
                )
                .await
        })
    }
}
