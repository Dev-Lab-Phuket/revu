import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import picomatch from "picomatch";
import { type Config, DIRECT_MIGRATION } from "../config.ts";
import { INPUT_PACK_STABLE_BOUNDARY, framedDigest, promptDigest } from "../input/pack.ts";
import { SubscriptionCoordinator } from "../state/subscription.ts";
import {
  BudgetMeter,
  EvidenceRecorder,
  createEditTool,
  createGitTool,
  gitnexusContext,
  gitnexusImpact,
  glob,
  grep,
  list,
  readFile,
  readSignatures,
  validWriteScope,
} from "../tools/index.ts";
import { TOOL_LAYER_VERSION, type ToolPolicy, offeredTools } from "../tools/policy.ts";
import type { ToolContext, ToolDefinition } from "../tools/types.ts";
import { type AnthropicContentBlock, completeAnthropic } from "./anthropic.ts";
import { CODEX_LOGIN_EXPIRED } from "./codex-auth.ts";
import {
  type CodexModel,
  CodexModelResolutionError,
  codexSignatureCapabilities,
  resolveCodexEffort,
  resolveCodexModel,
} from "./codex-capabilities.ts";
import { CodexCredentialStore } from "./codex-credentials.ts";
import type { isolatedCodexInference, isolatedCodexOAuth } from "./codex-isolation.ts";
import { CodexLifecycle, codexFatalCode } from "./codex-lifecycle.ts";
import { CodexTransportError, type CodexUsage } from "./codex-raw-response.ts";
import {
  type CodexExecutionContext,
  CodexStoreSelectionError,
  admitReviewRoutes,
  resolveCodexAuthFile,
} from "./codex-route.ts";
import type { CodexInferenceRequest } from "./codex-worker-protocol.ts";
import {
  type ChatCompletionResult,
  OpenAICompatibleHttpError,
  OpenAICompatibleNetworkError,
  complete,
} from "./openai-compatible.ts";
import { type AgentRegistry, type RegistryAgent, loadAgentRegistry, registryDigest } from "./registry.ts";
import {
  RunFailure,
  type RunInputDigest,
  type RunOptions,
  type RunResult,
  type RunUsage,
  type Runner,
} from "./runner.ts";

type DirectConfig = NonNullable<Config["engine"]["direct"]>;
type Endpoint = DirectConfig["endpoints"][string] extends infer E
  ? E extends { billing: infer B }
    ? Omit<E, "billing"> & { billing?: B }
    : E
  : never;
type Request = typeof complete;
type AnthropicRequest = typeof completeAnthropic;
type Limit = "timeout" | "cap";
type Resolved = {
  name: string;
  endpoint: Endpoint;
  model: string;
  pin?: string[];
  codexModel?: CodexModel;
  fallback_from?: string;
};
type NativeToolCall = { id: string; name: string; input: unknown };
type DirectResponse = {
  text: string;
  calls: NativeToolCall[];
  rawCalls?: NonNullable<ChatCompletionResult["tool_calls"]>;
  raw?: AnthropicContentBlock[];
  nativeCodex?: Awaited<ReturnType<typeof isolatedCodexInference>>["message"];
  usage: RunUsage;
  usageComplete: boolean;
  usageDetailsComplete?: boolean;
  cacheReadComplete?: boolean;
  usage_fields?: string[];
  usage_fields_other?: number;
  provider?: string;
  cost_reported?: number;
};
type DirectTools = {
  read_file: typeof readFile;
  read_signatures: typeof readSignatures;
  grep: typeof grep;
  glob: typeof glob;
  list: typeof list;
  git: ReturnType<typeof createGitTool>;
  gitnexus_impact: typeof gitnexusImpact;
  gitnexus_context: typeof gitnexusContext;
  edit_file: ReturnType<typeof createEditTool>;
};
type DirectToolName = keyof DirectTools;
type DirectTool = DirectTools[DirectToolName];

export interface DirectRunnerOptions {
  endpoints: Record<string, Endpoint>;
  models: ReadonlyArray<readonly [string, string]>;
  fallback?: Readonly<Record<string, string>>;
  registry: AgentRegistry;
  policy: ToolPolicy;
  defaultMaxTurns?: number;
  requiredModels?: readonly string[];
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  request?: Request;
  anthropicRequest?: AnthropicRequest;
  codexRequest?: typeof isolatedCodexInference;
  codexOAuth?: typeof isolatedCodexOAuth;
  repositoryRoots?: readonly string[];
  /** Host-owned, never supplied through config or RunOptions/prompts. */
  context?: CodexExecutionContext;
}

class LimitError extends Error {
  constructor(readonly limit: Limit) {
    super(limit);
  }
}

export class DirectRunner implements Runner {
  readonly name = "direct";
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly request: Request;
  private readonly anthropicRequest: AnthropicRequest;
  private readonly random: () => number;

  constructor(private readonly options: DirectRunnerOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? delay;
    this.request = options.request ?? complete;
    this.anthropicRequest = options.anthropicRequest ?? completeAnthropic;
    this.random = options.random ?? Math.random;
  }

  private frozenRoutes?: Map<string, Resolved>;
  private routeObserved = false;
  private admitting = false;

  async freezeRoutes(
    models: readonly string[],
    announce: (message: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.frozenRoutes) {
      if (models.some((model) => !this.frozenRoutes?.has(model))) throw new Error("review route not frozen");
      return;
    }
    if (this.routeObserved || this.admitting)
      throw new Error("review routes must freeze before signatures or dispatch");
    this.admitting = true;
    try {
      signal?.throwIfAborted();
      const admission = {
        ...this.options,
        endpoints: Object.fromEntries(
          Object.entries(this.options.endpoints).map(([name, endpoint]) => [
            name,
            endpoint.transport === "openai-codex"
              ? endpoint
              : { ...endpoint, billing: endpoint.billing ?? "metered" },
          ]),
        ),
      };
      const plan = await admitReviewRoutes(admission, models, async (endpoint) => {
        const context = this.options.context ?? { kind: "hosted" as const };
        const store = new CodexCredentialStore({
          authFile: resolveCodexAuthFile(endpoint, context, homedir(), this.options.repositoryRoots),
          home: homedir(),
          repositoryRoots: this.options.repositoryRoots ?? [],
          context,
        });
        return new SubscriptionCoordinator(store, endpoint.max_concurrency).cooldown(this.now(), {
          ...(signal ? { signal } : {}),
        });
      });
      const routes = new Map<string, Resolved>();
      for (const [model, endpoint] of plan.routes) {
        const resolved = this.resolveAt(model, undefined, endpoint);
        if (!resolved) throw new Error("effective review route unavailable");
        const source = this.options.models.find(([glob]) => picomatch.isMatch(model, glob))?.[1];
        routes.set(model, {
          ...resolved,
          ...(source && source !== endpoint ? { fallback_from: source } : {}),
        });
      }
      signal?.throwIfAborted();
      // Label every effective target before signatures, cache lookup or quota use.
      for (const label of plan.labels) announce(label);
      this.frozenRoutes = routes;
    } finally {
      this.admitting = false;
    }
  }

  async signature(model?: string, agent?: string): Promise<string | null> {
    if (!agent) return null;
    this.routeObserved = true;
    const selected = this.options.registry[agent as keyof AgentRegistry];
    const resolved = this.resolve(model);
    if (!selected || selected.writes || !resolved) return null;
    if (resolved.endpoint.transport === "openai-codex") {
      if (!resolved.codexModel) return null;
      return framedDigest("direct-runner", [
        Buffer.from(registryDigest(this.options.registry, selected.name)),
        Buffer.from(String(TOOL_LAYER_VERSION)),
        Buffer.from(agent),
        Buffer.from(JSON.stringify(Object.keys(toolMap(selected, this.options.policy)))),
        Buffer.from(JSON.stringify(this.options.policy.ignore)),
        Buffer.from("openai-codex"),
        Buffer.from(resolved.model),
        Buffer.from(JSON.stringify(codexSignatureCapabilities(resolved.endpoint, resolved.codexModel))),
      ]);
    }
    if (resolved.endpoint.transport === "anthropic")
      return framedDigest("direct-runner", [
        Buffer.from(registryDigest(this.options.registry, selected.name)),
        Buffer.from(String(TOOL_LAYER_VERSION)),
        Buffer.from(agent),
        Buffer.from(JSON.stringify(Object.keys(toolMap(selected, this.options.policy)))),
        Buffer.from(JSON.stringify(this.options.policy.ignore)),
        Buffer.from("anthropic"),
        Buffer.from(new URL(resolved.endpoint.base_url).host),
        Buffer.from(resolved.model),
        Buffer.from("2023-06-01"),
        Buffer.from(String(resolved.endpoint.max_tokens)),
        Buffer.from(
          JSON.stringify({
            thinking: resolved.endpoint.thinking,
            budgets: resolved.endpoint.thinking_budgets,
          }),
        ),
        Buffer.from("cache-breakpoint-policy:1"),
        ...(resolved.endpoint.billing === "subscription" ? [Buffer.from("billing:subscription:1")] : []),
      ]);
    return framedDigest("direct-runner", [
      Buffer.from(registryDigest(this.options.registry, selected.name)),
      Buffer.from(String(TOOL_LAYER_VERSION)),
      Buffer.from(agent),
      Buffer.from(JSON.stringify(Object.keys(toolMap(selected, this.options.policy)))),
      Buffer.from(JSON.stringify(this.options.policy.ignore)),
      Buffer.from(resolved.endpoint.transport),
      // Endpoint paths are intentionally excluded by the Phase 3 cache identity contract.
      Buffer.from(new URL(resolved.endpoint.base_url).host),
      Buffer.from(resolved.model),
      Buffer.from(JSON.stringify(resolved.pin ?? null)),
      Buffer.from(JSON.stringify(capabilities(resolved.endpoint))),
      ...(resolved.endpoint.billing === "subscription" ? [Buffer.from("billing:subscription:1")] : []),
    ]);
  }

  billingForModel(model: string): "api" | "subscription" | undefined {
    const endpoint = this.resolve(model)?.endpoint;
    if (!endpoint) return undefined;
    return endpoint.transport === "openai-codex" || endpoint.billing === "subscription"
      ? "subscription"
      : "api";
  }

  async check(): Promise<{ ok: boolean; detail: string }> {
    if (!this.options.models.length)
      return { ok: false, detail: `no direct models configured; ${DIRECT_MIGRATION}` };
    try {
      for (const [model, name] of this.options.models) {
        const endpoint = this.options.endpoints[name];
        if (endpoint?.transport !== "openai-codex") continue;
        resolveCodexAuthFile(endpoint, this.options.context ?? { kind: "hosted" });
        // Glob routing cannot validate an alias until a concrete model is known.
        if (!/[*?{[\]]/.test(model)) resolveCodexModel(endpoint, model);
      }
      for (const model of this.options.requiredModels ?? []) {
        const pair = this.options.models.find(([glob]) => picomatch.isMatch(model, glob));
        const endpoint = pair && this.options.endpoints[pair[1]];
        if (endpoint?.transport === "openai-codex") resolveCodexModel(endpoint, model);
      }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : "Codex route refused" };
    }
    if (this.options.requiredModels?.some((model) => !this.resolve(model)))
      return { ok: false, detail: `configured model has no direct endpoint mapping; ${DIRECT_MIGRATION}` };
    if (this.options.models.some(([, name]) => !this.options.endpoints[name])) {
      return { ok: false, detail: "direct model endpoint mappings are invalid" };
    }
    const https = Object.values(this.options.endpoints)
      .filter(
        (endpoint): endpoint is Exclude<Endpoint, { transport: "openai-codex" }> =>
          endpoint.transport !== "openai-codex",
      )
      .filter((endpoint) => new URL(endpoint.base_url).protocol === "https:");
    if (https.some((endpoint) => !endpoint.api_key_env)) {
      return { ok: false, detail: "endpoint API key is required" };
    }
    const missing = [
      ...new Set(
        https
          .map((endpoint) => endpoint.api_key_env)
          .filter((name): name is string => Boolean(name))
          .filter((name) => !process.env[name]),
      ),
    ];
    return missing.length
      ? { ok: false, detail: `missing direct API key environment variables: ${missing.join(", ")}` }
      : { ok: true, detail: "direct configured" };
  }

  private executionSignatures = new Map<string, string | null>();

  async executionSignature(model: string, agent: string): Promise<string | null> {
    const key = JSON.stringify([model, agent]);
    return this.executionSignatures.has(key)
      ? (this.executionSignatures.get(key) ?? null)
      : this.signature(model, agent);
  }

  async run(options: RunOptions): Promise<RunResult> {
    const key = JSON.stringify([options.model, options.agent]);
    // Cache evidence must not bypass the runner's authoritative preflight errors.
    const signature = await this.signature(options.model, options.agent).catch(() => null);
    const route = this.resolve(options.model);
    try {
      const result = await this.execute(options);
      const actual = result.endpoint === route?.name && result.backend === "direct" ? signature : null;
      const previous = this.executionSignatures.get(key);
      this.executionSignatures.set(key, previous === undefined || previous === actual ? actual : null);
      return result;
    } catch (error) {
      this.executionSignatures.set(key, null);
      throw error;
    }
  }

  private effortMetadata(options: RunOptions, resolved: Resolved) {
    const effort =
      resolved.endpoint.transport === "openai-codex" && resolved.codexModel
        ? resolveCodexEffort(resolved.codexModel, resolved.endpoint.reasoning_effort, options.variant)
            .reasoningEffort
        : supportsVariant(resolved.endpoint, options.variant ?? "") &&
            options.variant &&
            isEffort(options.variant)
          ? options.variant
          : undefined;
    return {
      ...(effort ? { effective_effort: effort } : {}),
      ...(effort &&
      options.variant &&
      ["low", "medium", "high"].indexOf(effort) < ["low", "medium", "high"].indexOf(options.variant)
        ? { variant_downgraded: true }
        : {}),
    };
  }

  private async execute(options: RunOptions): Promise<RunResult> {
    this.routeObserved = true;
    if (options.maxSteps !== undefined) throw new Error("maxSteps is not supported; use maxTurns instead");
    const applicationPrompt = digestPrompt(options.prompt);
    const sessionId = randomUUID();
    const usage = emptyUsage();
    const evidence = new EvidenceRecorder();
    const agent = Object.hasOwn(this.options.registry, options.agent)
      ? this.options.registry[options.agent as keyof AgentRegistry]
      : undefined;
    let resolutionDetail: string | undefined;
    const resolved = this.resolve(options.model, (detail) => {
      resolutionDetail = detail;
    });
    let dispatchedEffort: Pick<RunResult, "effective_effort" | "variant_downgraded"> = {};
    let steps = 0;
    let initialTurnReported = false;
    let usageComplete = true;
    let usageDetailsComplete = resolved?.endpoint.transport === "openai-compatible" ? true : undefined;
    let cacheReadComplete: boolean | undefined = usageDetailsComplete;
    const usageFields = new Set<string>();
    let usageFieldsOther = 0;
    let limit: Limit | undefined;
    let firstStep: RunUsage | undefined;
    let provider: string | undefined;
    let cost = 0;
    let costComplete = true;
    let costTurns = 0;
    const variantIgnored =
      options.variant !== undefined &&
      (resolved?.endpoint.transport === "openai-codex" && resolved.codexModel
        ? resolveCodexEffort(resolved.codexModel, resolved.endpoint.reasoning_effort, options.variant)
            .variant_ignored
        : !supportsVariant(resolved?.endpoint, options.variant));
    const writeAllowed =
      options.agent === "fixer" &&
      agent?.name === "fixer" &&
      agent.writes &&
      agent.tools.includes("edit_file") &&
      (await validWriteScope(options.writeScope, options.cwd));
    if (
      !agent ||
      !resolved ||
      (agent.writes && !writeAllowed) ||
      (options.writeScope !== undefined && !writeAllowed)
    )
      throw new RunFailure(
        resolutionDetail ??
          `direct runner requires a configured agent/model and valid write authority; ${DIRECT_MIGRATION}`,
        partial(
          usage,
          steps,
          usageComplete,
          usageDetailsComplete,
          cacheReadComplete,
          evidence,
          resolved,
          applicationPrompt,
          sessionId,
          firstStep,
          provider,
          undefined,
          undefined,
          variantIgnored,
        ),
        undefined,
        resolutionDetail !== undefined || resolved?.endpoint.transport === "openai-codex"
          ? "policy"
          : undefined,
      );

    let deadline = this.now() + (options.timeoutMs ?? 300_000);
    const mainDeadline = deadline;
    const toolDeadline = deadlineSignal(mainDeadline - this.now(), options.signal);
    const context: ToolContext = {
      root: options.cwd,
      budget: new BudgetMeter(options.toolBudget ?? Number.MAX_SAFE_INTEGER),
      evidence,
      ignore: [...this.options.policy.ignore],
      signal: toolDeadline.signal,
      ...(this.options.policy.gitnexus ? { gitnexus: this.options.policy.gitnexus } : {}),
    };
    const tools = toolMap(agent, this.options.policy, writeAllowed ? options.writeScope : undefined);
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: agent.prompt },
      { role: "user", content: options.prompt },
    ];
    const anthropicMessages: Array<Record<string, unknown>> = [
      { role: "user", content: anthropicPrompt(options.prompt) },
    ];
    const codexMessages: CodexInferenceRequest["messages"] = [
      { role: "user", content: options.prompt, timestamp: this.now() },
    ];
    let codex: CodexLifecycle | undefined;
    const finalize = (next: Limit, append = false) => {
      if (options.signal?.aborted) throw new Error("aborted");
      if (options.finalizeOnLimit === false) throw new LimitError(next);
      limit = next;
      deadline = next === "cap" ? Math.max(mainDeadline, this.now() + 60_000) : this.now() + 60_000;
      if (resolved.endpoint.transport === "anthropic") {
        const last = anthropicMessages.at(-1);
        if (
          last &&
          Array.isArray(last.content) &&
          (append || last.content.some((block) => block?.type === "tool_result"))
        )
          last.content.push({ type: "text", text: agent.finalizer });
        else anthropicMessages.push({ role: "user", content: agent.finalizer });
      } else if (resolved.endpoint.transport === "openai-codex") {
        codexMessages.push({ role: "user", content: agent.finalizer, timestamp: this.now() });
      } else messages.push({ role: "user", content: agent.finalizer });
    };

    try {
      if (resolved.endpoint.transport === "openai-codex") {
        try {
          codex = new CodexLifecycle(
            resolved.endpoint,
            this.options.context ?? { kind: "hosted" },
            [...(this.options.repositoryRoots ?? []), options.cwd],
            this.options.codexRequest,
            this.options.codexOAuth,
          );
        } catch {
          throw new CodexTransportError("policy");
        }
      }
      for (;;) {
        if (options.signal?.aborted) throw new Error("aborted");
        if (limit === undefined && this.now() >= deadline) finalize("timeout");
        if (limit === undefined && steps >= (options.maxTurns ?? this.options.defaultMaxTurns ?? 45))
          finalize("cap");
        let called: { response: DirectResponse; usageIncomplete: boolean };
        try {
          called = await this.call(
            resolved,
            messages,
            anthropicMessages,
            tools,
            limit !== undefined,
            options,
            variantIgnored,
            agent,
            deadline,
            steps + 1,
            (failedUsage) => {
              usageComplete = false;
              if (usageDetailsComplete !== undefined) usageDetailsComplete = false;
              if (cacheReadComplete !== undefined) cacheReadComplete = false;
              if (failedUsage) {
                const measured =
                  failedUsage.input +
                    failedUsage.output +
                    failedUsage.reasoning +
                    failedUsage.cache_read +
                    failedUsage.cache_write >
                  0;
                addUsage(usage, { ...failedUsage, turns: measured ? 1 : 0 });
                if (measured) steps++;
              }
            },
            codex,
            codexMessages,
            options.cacheKey ?? sessionId,
            () => {
              dispatchedEffort = this.effortMetadata(options, resolved);
            },
            () => {
              if (limit === undefined && steps >= (options.maxTurns ?? this.options.defaultMaxTurns ?? 45))
                throw new LimitError("cap");
            },
            () => {
              cacheReadComplete = false;
              // The persisted combined flag must not contradict missing cache evidence.
              usageDetailsComplete = false;
            },
          );
        } catch (error) {
          if (error instanceof LimitError && limit === undefined) {
            finalize(error.limit);
            continue;
          }
          throw error;
        }
        if (!initialTurnReported) {
          initialTurnReported = true;
          emitTelemetry(() =>
            options.telemetry?.onInitialTurn?.({ agent: options.agent, attempt: steps + 1, turns: 1 }),
          );
        }
        steps++;
        usageComplete &&= !called.usageIncomplete && called.response.usageComplete;
        if (called.response.usageDetailsComplete !== undefined)
          usageDetailsComplete &&= !called.usageIncomplete && called.response.usageDetailsComplete;
        if (cacheReadComplete !== undefined)
          cacheReadComplete &&= !called.usageIncomplete && called.response.cacheReadComplete === true;
        for (const field of called.response.usage_fields ?? []) usageFields.add(field);
        usageFieldsOther += called.response.usage_fields_other ?? 0;
        costComplete &&= !called.usageIncomplete;
        addUsage(usage, called.response.usage);
        if (!firstStep) {
          firstStep = called.response.usage;
          if (
            called.response.cacheReadComplete === true ||
            resolved.endpoint.transport !== "openai-compatible"
          )
            usage.first_turn_cache_read = called.response.usage.cache_read;
        }
        if (called.response.provider) provider = called.response.provider;
        if (resolved.endpoint.transport !== "anthropic") {
          costTurns++;
          if (finiteCost(called.response.cost_reported)) cost += called.response.cost_reported;
          else costComplete = false;
        }
        const calls = limit === undefined ? called.response.calls : [];
        if (resolved.endpoint.transport === "anthropic") {
          anthropicMessages.push({
            role: "assistant",
            content: called.response.raw ?? [{ type: "text", text: called.response.text }],
          });
        } else if (resolved.endpoint.transport === "openai-codex") {
          if (!called.response.nativeCodex) throw new CodexTransportError("protocol");
          codexMessages.push(called.response.nativeCodex);
        } else {
          const openaiCalls =
            called.response.rawCalls ??
            calls.map((call) => ({
              id: call.id,
              function: { name: call.name, arguments: JSON.stringify(call.input) },
            }));
          messages.push({
            role: "assistant",
            content: called.response.text,
            ...(openaiCalls.length
              ? {
                  tool_calls: safeToolCalls(
                    openaiCalls,
                    resolved.endpoint.api_key_env ? process.env[resolved.endpoint.api_key_env] : undefined,
                  ),
                }
              : {}),
          });
        }
        if (!calls.length) {
          if (limit !== undefined && !called.response.text)
            throw new Error("direct finalizer produced no assistant text");
          return {
            ...result(
              called.response.text,
              usage,
              steps,
              usageComplete,
              usageDetailsComplete,
              cacheReadComplete,
              evidence,
              resolved,
              applicationPrompt,
              sessionId,
              firstStep,
              provider,
              resolved.endpoint.transport === "anthropic"
                ? undefined
                : reportedCost(cost, costComplete, costTurns),
              limit,
              variantIgnored,
            ),
            ...dispatchedEffort,
            ...(usageFields.size || usageFieldsOther
              ? { usage_fields: [...usageFields].sort(), usage_fields_other: usageFieldsOther }
              : {}),
          };
        }
        const outputs: Array<{ id: string; name: string; content: string; isError: boolean }> = [];
        for (const [index, call] of calls.entries()) {
          if (options.signal?.aborted) throw new Error("aborted");
          outputs.push({
            id: call.id,
            name: call.name,
            ...(await executeNativeToolCall(call, tools, context, index)),
          });
        }
        if (resolved.endpoint.transport === "anthropic") {
          anthropicMessages.push({
            role: "user",
            content: outputs.map(({ id, content, isError }) => ({
              type: "tool_result",
              tool_use_id: id,
              content,
              ...(isError ? { is_error: true } : {}),
            })),
          });
          if (context.budget.exhausted) finalize("cap", true);
        } else if (resolved.endpoint.transport === "openai-codex") {
          for (const output of outputs) {
            codexMessages.push({
              role: "toolResult",
              toolCallId: output.id,
              toolName: output.name,
              content: [{ type: "text", text: output.content }],
              isError: output.isError,
              timestamp: this.now(),
            });
          }
          if (context.budget.exhausted) finalize("cap");
        } else {
          for (const output of outputs)
            messages.push({ role: "tool", tool_call_id: output.id, content: output.content });
          if (context.budget.exhausted) finalize("cap");
        }
      }
    } catch (error) {
      if (resolved.endpoint.transport === "openai-codex") usageComplete = false;
      const timedOut = error instanceof LimitError ? error.limit === "timeout" : limit === "timeout";
      const aborted = options.signal?.aborted || (error instanceof Error && error.message === "aborted");
      throw new RunFailure(
        codexFatalCode(error) === "auth"
          ? CODEX_LOGIN_EXPIRED
          : aborted
            ? "direct runner aborted"
            : timedOut
              ? "direct runner timed out"
              : "direct runner failed",
        {
          ...partial(
            usage,
            steps,
            usageComplete,
            usageDetailsComplete,
            cacheReadComplete,
            evidence,
            resolved,
            applicationPrompt,
            sessionId,
            firstStep,
            provider,
            resolved?.endpoint.transport === "anthropic"
              ? undefined
              : reportedCost(cost, costComplete, costTurns),
            aborted ? undefined : (limit ?? (timedOut ? "timeout" : undefined)),
            variantIgnored,
            timedOut,
          ),
          ...dispatchedEffort,
          ...(usageFields.size || usageFieldsOther
            ? { usage_fields: [...usageFields].sort(), usage_fields_other: usageFieldsOther }
            : {}),
        },
        resolved.endpoint.transport === "openai-codex"
          ? error instanceof CodexTransportError
            ? error
            : undefined
          : error instanceof Error
            ? error
            : undefined,
        codexFatalCode(error),
      );
    } finally {
      toolDeadline.dispose();
    }
  }

  private resolve(model: string | undefined, diagnostic?: (detail: string) => void): Resolved | undefined {
    if (this.admitting) return undefined;
    if (this.frozenRoutes) return model ? this.frozenRoutes.get(model) : undefined;
    return this.resolveAt(model, diagnostic);
  }

  private resolveAt(
    model: string | undefined,
    diagnostic?: (detail: string) => void,
    selectedEndpoint?: string,
  ): Resolved | undefined {
    if (!model) return undefined;
    try {
      const name =
        selectedEndpoint ?? this.options.models.find(([glob]) => picomatch.isMatch(model, glob))?.[1];
      const endpoint = name ? this.options.endpoints[name] : undefined;
      if (!name || !endpoint) return undefined;
      if (endpoint.transport === "openai-codex") {
        if (this.options.context?.kind !== "owner-local")
          diagnostic?.(
            "Codex requires host-owned owner-local execution; hosted, multi-user and on-behalf use is refused",
          );
        resolveCodexAuthFile(endpoint, this.options.context ?? { kind: "hosted" });
        const codexModel = resolveCodexModel(endpoint, model);
        return { name, endpoint, model: codexModel.id, codexModel };
      }
      const pin =
        endpoint.transport === "openai-compatible"
          ? Object.entries(endpoint.provider_pin ?? {}).find(([glob]) => picomatch.isMatch(model, glob))?.[1]
          : undefined;
      const fallback = endpoint.transport === "anthropic" ? model.slice(model.indexOf("/") + 1) : model;
      return {
        name,
        endpoint,
        model: endpoint.model_map?.[model] ?? fallback,
        ...(pin ? { pin } : {}),
      };
    } catch (error) {
      if (error instanceof CodexModelResolutionError || error instanceof CodexStoreSelectionError)
        diagnostic?.(error.message);
      return undefined;
    }
  }

  private async call(
    resolved: Resolved,
    messages: Record<string, unknown>[],
    anthropicMessages: Record<string, unknown>[],
    tools: Partial<DirectTools>,
    finalizing: boolean,
    options: RunOptions,
    variantIgnored: boolean,
    agent: RegistryAgent,
    deadline: number,
    turn: number,
    markUsageIncomplete: (usage?: CodexUsage) => void,
    codex: CodexLifecycle | undefined,
    codexMessages: CodexInferenceRequest["messages"],
    sessionId: string,
    onDispatch: () => void,
    checkTurnCap: () => void,
    markCacheIncomplete: () => void,
  ): Promise<{ response: DirectResponse; usageIncomplete: boolean }> {
    let usageIncomplete = false;
    for (let retry = 0; ; retry++) {
      if (options.signal?.aborted) throw new Error("aborted");
      if (resolved.endpoint.transport === "openai-codex") checkTurnCap();
      const remaining = deadline - this.now();
      if (remaining <= 0) throw new LimitError("timeout");
      const requestSignal = deadlineSignal(
        Math.min(resolved.endpoint.request_timeout_ms, remaining),
        options.signal,
      );
      const started = this.now();
      const heartbeat = setInterval(
        () =>
          emitTelemetry(() =>
            options.telemetry?.onHeartbeat?.({
              agent: options.agent,
              attempt: turn,
              elapsed_ms: this.now() - started,
            }),
          ),
        15_000,
      );
      heartbeat.unref?.();
      let heartbeatActive = true;
      const stopHeartbeat = () => {
        if (!heartbeatActive) return;
        heartbeatActive = false;
        clearInterval(heartbeat);
      };
      let dispatched = false;
      const compatibleDispatch = () => {
        dispatched = true;
        onDispatch();
      };
      try {
        if (resolved.endpoint.transport === "openai-codex") {
          if (!codex || !resolved.codexModel) throw new CodexTransportError("policy");
          const enabled = directToolNames.flatMap((name) => {
            const tool = tools[name];
            return tool ? [tool] : [];
          });
          const response = await codex.complete(
            {
              model: resolved.model,
              instructions: agent.prompt,
              messages: codexMessages,
              tools: enabled.map((tool) => ({
                name: tool.name,
                description: toolDescriptions[tool.name as DirectToolName],
                parameters:
                  tool.name === "git"
                    ? object(
                        {
                          subcommand: { type: "string", enum: agent.git_allow },
                          args: { type: "array", items: { type: "string" } },
                        },
                        ["subcommand", "args"],
                      )
                    : toolSchemas[tool.name as Exclude<DirectToolName, "git">],
              })),
              sessionId,
              toolChoice: finalizing ? "none" : "auto",
              ...(resolveCodexEffort(resolved.codexModel, resolved.endpoint.reasoning_effort, options.variant)
                .reasoningEffort
                ? {
                    reasoningEffort: resolveCodexEffort(
                      resolved.codexModel,
                      resolved.endpoint.reasoning_effort,
                      options.variant,
                    ).reasoningEffort,
                  }
                : {}),
            },
            requestSignal.signal,
            Date.now() + remaining,
            markUsageIncomplete,
            () =>
              emitTelemetry(() =>
                options.telemetry?.onRetry?.({
                  agent: options.agent,
                  attempt: turn,
                  reason: "authentication refresh",
                }),
              ),
            checkTurnCap,
            onDispatch,
            options.transportRetries !== false,
          );
          return {
            response: {
              text: response.message.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join(""),
              calls: response.message.content.flatMap((block) =>
                block.type === "toolCall" ? [{ id: block.id, name: block.name, input: block.arguments }] : [],
              ),
              nativeCodex: response.message,
              usage: {
                input: response.usage.input,
                cache_read: response.usage.cache_read,
                cache_write: response.usage.cache_write,
                output: response.usage.output,
                reasoning: response.usage.reasoning,
                turns: 1,
              },
              usageComplete: response.usage.complete,
            },
            usageIncomplete,
          };
        }
        const endpoint = {
          baseUrl: resolved.endpoint.base_url,
          ...(resolved.endpoint.api_key_env ? { apiKeyEnv: resolved.endpoint.api_key_env } : {}),
        };
        const response =
          resolved.endpoint.transport === "anthropic"
            ? normalizeAnthropic(
                await this.anthropicRequest(
                  endpoint,
                  anthropicRequestBody(
                    resolved,
                    anthropicMessages,
                    tools,
                    finalizing,
                    options,
                    variantIgnored,
                    agent,
                  ),
                  requestSignal.signal,
                  onDispatch,
                ),
              )
            : normalizeOpenAI(
                await this.request(
                  endpoint,
                  requestBody(resolved, messages, tools, finalizing, options, variantIgnored, agent),
                  requestSignal.signal,
                  compatibleDispatch,
                ),
              );
        return { response, usageIncomplete };
      } catch (error) {
        // A dispatched malformed/failed response can conceal cache usage. A rejected
        // 429 establishes no usage; keep billing totals and native transport policy unchanged.
        if (
          resolved.endpoint.transport === "openai-compatible" &&
          dispatched &&
          !(error instanceof OpenAICompatibleHttpError && error.status === 429)
        )
          markCacheIncomplete();
        if (codexFatalCode(error)) throw error;
        if (options.signal?.aborted) throw new Error("aborted");
        const requestTimedOut =
          requestSignal.expired() ||
          (error instanceof CodexTransportError && error.code === "abort" && this.now() >= deadline);
        if (requestTimedOut && this.now() >= deadline) {
          markUsageIncomplete();
          throw new LimitError("timeout");
        }
        const retryable =
          requestTimedOut ||
          error instanceof OpenAICompatibleNetworkError ||
          (error instanceof OpenAICompatibleHttpError && error.retryable) ||
          (error instanceof CodexTransportError && error.retryable);
        if (codexFatalCode(error) || !retryable || retry >= 3) throw error;
        if (options.transportRetries === false) {
          if (!(error instanceof OpenAICompatibleHttpError && error.status === 429)) markUsageIncomplete();
          throw error;
        }
        stopHeartbeat();
        if (!(error instanceof OpenAICompatibleHttpError && error.status === 429)) {
          usageIncomplete = true;
          markUsageIncomplete();
        }
        emitTelemetry(() =>
          options.telemetry?.onRetry?.({
            agent: options.agent,
            attempt: turn,
            reason: requestTimedOut
              ? "request timeout"
              : error instanceof OpenAICompatibleHttpError ||
                  (error instanceof CodexTransportError && error.status)
                ? `http ${error.status}`
                : error instanceof CodexTransportError && error.code === "provider_transient"
                  ? "provider transient"
                  : "network",
          }),
        );
        const retryAfterMs =
          error instanceof CodexTransportError
            ? (error.retryAfterMs ?? 0)
            : error instanceof OpenAICompatibleHttpError
              ? retryAfter(error.retryAfter, this.now())
              : 0;
        if (retryAfterMs > 0 && this.now() + retryAfterMs >= deadline) throw error;
        const ms = retryAfterMs || Math.floor(this.random() * (1000 * 2 ** retry));
        if (this.now() + ms >= deadline) throw new LimitError("timeout");
        if (ms) await this.sleep(ms, options.signal);
      } finally {
        stopHeartbeat();
        requestSignal.dispose();
      }
    }
  }
}

function emitTelemetry(callback: (() => void) | undefined) {
  try {
    callback?.();
  } catch {}
}

const MAX_TOOL_CALLS = 32;
const directToolNames = [
  "read_file",
  "read_signatures",
  "grep",
  "glob",
  "list",
  "git",
  "gitnexus_impact",
  "gitnexus_context",
  "edit_file",
] as const satisfies readonly DirectToolName[];
const toolDescriptions: Record<DirectToolName, string> = {
  read_file: "Read a repository file or line range.",
  read_signatures: "Read parsed declarations from a repository file.",
  grep: "Search repository text with a pattern.",
  glob: "Find repository paths matching a glob.",
  list: "List one repository directory level.",
  git: "Run an allowlisted Git subcommand with separate argv and -- pathspecs.",
  gitnexus_impact: "Analyze symbol impact with GitNexus.",
  gitnexus_context: "Read symbol context with GitNexus.",
  edit_file:
    "Replace exactly one non-empty old_text occurrence in an allowlisted existing text file. Preserve all other bytes; no create/delete or mode changes. Both texts are capped at 64 KiB.",
};
const toolSchemas: Record<Exclude<DirectToolName, "git">, Record<string, unknown>> = {
  read_file: {
    ...object({ path: string(1), start_line: integer(1), end_line: integer(1) }, ["path"]),
    dependentRequired: { start_line: ["end_line"], end_line: ["start_line"] },
  },
  read_signatures: object({ path: string(1) }, ["path"]),
  grep: object({ pattern: string(1), path: string(1), glob: string(1) }, ["pattern"]),
  glob: object({ pattern: string(1) }, ["pattern"]),
  list: object({ path: string() }),
  gitnexus_impact: object(
    {
      symbol: string(1, 200),
      file: string(1, 512),
      direction: { type: "string", enum: ["upstream", "downstream"], default: "upstream" },
      depth: { type: "integer", minimum: 1, maximum: 3, default: 2 },
    },
    ["symbol"],
    false,
  ),
  gitnexus_context: object({ name: string(1, 200), file: string(1, 512) }, ["name"], false),
  edit_file: object(
    { path: string(1), old_text: string(1), new_text: string() },
    ["path", "old_text", "new_text"],
    false,
  ),
};

function string(minLength?: number, maxLength?: number) {
  return { type: "string", ...(minLength ? { minLength } : {}), ...(maxLength ? { maxLength } : {}) };
}

function integer(minimum?: number) {
  return { type: "integer", ...(minimum ? { minimum } : {}) };
}

function object(properties: Record<string, unknown>, required: string[] = [], additionalProperties = true) {
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties };
}

function toolMap(
  agent: RegistryAgent,
  policy: ToolPolicy,
  scope?: RunOptions["writeScope"],
): Partial<DirectTools> {
  const selected: Partial<DirectTools> = {};
  for (const name of offeredTools(agent.tools, policy)) {
    switch (name) {
      case "edit_file":
        if (scope && agent.name === "fixer" && agent.writes) selected.edit_file = createEditTool(scope);
        break;
      case "read_file":
        selected.read_file = readFile;
        break;
      case "read_signatures":
        selected.read_signatures = readSignatures;
        break;
      case "grep":
        selected.grep = grep;
        break;
      case "glob":
        selected.glob = glob;
        break;
      case "list":
        selected.list = list;
        break;
      case "git":
        selected.git = createGitTool(agent.git_allow);
        break;
      case "gitnexus_impact":
        selected.gitnexus_impact = gitnexusImpact;
        break;
      case "gitnexus_context":
        selected.gitnexus_context = gitnexusContext;
        break;
    }
  }
  return selected;
}

function isDirectToolName(value: string): value is DirectToolName {
  return directToolNames.some((name) => name === value);
}

function capabilities(endpoint: Endpoint) {
  if (endpoint.transport === "openai-codex") throw new Error("Codex has a separate capability policy");
  return endpoint.transport === "anthropic"
    ? {
        max_tokens: endpoint.max_tokens,
        thinking: endpoint.thinking,
        thinking_budgets: endpoint.thinking_budgets,
      }
    : {
        prompt_cache_key: endpoint.prompt_cache_key,
        reasoning_effort: endpoint.reasoning_effort,
        provider_routing: endpoint.provider_routing,
      };
}

function requestBody(
  resolved: Resolved,
  messages: unknown[],
  tools: Partial<DirectTools>,
  finalizing: boolean,
  options: RunOptions,
  variantIgnored: boolean,
  agent: RegistryAgent,
): Record<string, unknown> {
  const endpoint = resolved.endpoint;
  if (endpoint.transport !== "openai-compatible") throw new Error("invalid OpenAI-compatible endpoint");
  const enabled = directToolNames.flatMap((name) => {
    const tool = tools[name];
    return tool ? [tool] : [];
  });
  return {
    model: resolved.model,
    messages,
    ...(enabled.length
      ? {
          tools: enabled.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: toolDescriptions[tool.name as DirectToolName],
              parameters:
                tool.name === "git"
                  ? object(
                      {
                        subcommand: { type: "string", enum: agent.git_allow },
                        args: { type: "array", items: { type: "string" } },
                      },
                      ["subcommand", "args"],
                    )
                  : toolSchemas[tool.name as Exclude<DirectToolName, "git">],
            },
          })),
        }
      : {}),
    ...(finalizing ? { tool_choice: "none" } : {}),
    ...(endpoint.prompt_cache_key && options.cacheKey ? { prompt_cache_key: options.cacheKey } : {}),
    ...(endpoint.reasoning_effort && options.variant && !variantIgnored
      ? { reasoning_effort: options.variant }
      : {}),
    ...(endpoint.provider_routing && resolved.pin
      ? { provider: { order: resolved.pin, allow_fallbacks: false } }
      : {}),
  };
}

function anthropicPrompt(prompt: string): Array<Record<string, unknown>> {
  const marker = INPUT_PACK_STABLE_BOUNDARY;
  const index = prompt.indexOf(marker);
  if (index < 0) return [{ type: "text", text: prompt }];
  const split = index + marker.length;
  if (!index || split === prompt.length) return [{ type: "text", text: prompt }];
  return [
    { type: "text", text: prompt.slice(0, split), cache_control: { type: "ephemeral" } },
    { type: "text", text: prompt.slice(split) },
  ];
}

function anthropicRequestBody(
  resolved: Resolved,
  messages: unknown[],
  tools: Partial<DirectTools>,
  finalizing: boolean,
  _options: RunOptions,
  variantIgnored: boolean,
  agent: RegistryAgent,
): Record<string, unknown> {
  const endpoint = resolved.endpoint;
  if (endpoint.transport !== "anthropic") throw new Error("invalid Anthropic endpoint");
  const enabled = directToolNames.flatMap((name) => (tools[name] ? [tools[name]] : []));
  const variant = _options.variant;
  const thinking =
    endpoint.thinking && !variantIgnored && variant && isEffort(variant)
      ? { thinking: { type: "enabled", budget_tokens: endpoint.thinking_budgets[variant] } }
      : {};
  return {
    model: resolved.model,
    max_tokens: endpoint.max_tokens,
    system: [{ type: "text", text: agent.prompt, cache_control: { type: "ephemeral" } }],
    messages,
    ...(enabled.length
      ? {
          tools: enabled.map((tool) => ({
            name: tool.name,
            description: toolDescriptions[tool.name as DirectToolName],
            input_schema:
              tool.name === "git"
                ? object(
                    {
                      subcommand: { type: "string", enum: agent.git_allow },
                      args: { type: "array", items: { type: "string" } },
                    },
                    ["subcommand", "args"],
                  )
                : toolSchemas[tool.name as Exclude<DirectToolName, "git">],
          })),
        }
      : {}),
    ...(finalizing && enabled.length ? { tool_choice: { type: "none" } } : {}),
    ...thinking,
  };
}

function normalizeOpenAI(response: ChatCompletionResult): DirectResponse {
  const mapped = mapUsage(response.usage);
  return {
    text: response.content ?? "",
    calls: (response.tool_calls ?? []).map((call) => ({
      id: call.id ?? "invalid",
      name: call.function?.name ?? "",
      input: parseJson(call.function?.arguments),
    })),
    ...(response.tool_calls ? { rawCalls: response.tool_calls } : {}),
    usage: mapped.usage,
    usageComplete: mapped.complete,
    usageDetailsComplete: mapped.detailsComplete,
    cacheReadComplete: mapped.cacheReadComplete,
    ...(response.usage_fields ? { usage_fields: response.usage_fields } : {}),
    ...(response.usage_fields_other === undefined ? {} : { usage_fields_other: response.usage_fields_other }),
    ...(response.provider ? { provider: response.provider } : {}),
    ...(finiteCost(response.cost_reported) ? { cost_reported: response.cost_reported } : {}),
  };
}

function normalizeAnthropic(response: Awaited<ReturnType<AnthropicRequest>>): DirectResponse {
  return {
    text: response.text,
    calls: response.tool_calls,
    raw: response.content,
    usage: { ...response.usage, turns: 1 },
    usageComplete: response.usageComplete,
    provider: response.provider,
  };
}

function supportsVariant(endpoint: Endpoint | undefined, variant: string): boolean {
  return (
    isEffort(variant) &&
    (endpoint?.transport === "anthropic" ? endpoint.thinking : endpoint?.reasoning_effort === true)
  );
}

function toolError(value: unknown): boolean {
  return typeof value === "object" && value !== null && "ok" in value && value.ok === false;
}

async function executeNativeToolCall(
  call: NativeToolCall,
  tools: Partial<DirectTools>,
  context: ToolContext,
  index: number,
): Promise<{ content: string; isError: boolean }> {
  let output: unknown;
  if (index >= MAX_TOOL_CALLS) {
    context.evidence.record("unknown", { tool: call.name || "invalid", id: call.id }, "error");
    output = { ok: false, error: "tool call limit exceeded" };
  } else if (!call.name || !isDirectToolName(call.name) || !tools[call.name]) {
    if (!context.budget.charge(1).ok) output = { ok: false, reason: "budget exhausted" };
    else {
      context.evidence.record("unknown", { tool: call.name || "invalid" }, "error");
      output = { ok: false, error: "unknown tool" };
    }
  } else {
    try {
      output = await runDirectTool(call.name, tools, call.input, context);
    } catch {
      context.evidence.record(call.name, call.input, "error");
      output = { ok: false, error: "tool failed" };
    }
  }
  return { content: serializeToolOutput(output), isError: toolError(output) };
}

function runDirectTool(
  name: DirectToolName,
  tools: Partial<DirectTools>,
  input: unknown,
  context: ToolContext,
): Promise<unknown> {
  switch (name) {
    case "edit_file":
      return tools.edit_file ? runValidatedTool(tools.edit_file, input, context) : Promise.resolve(undefined);
    case "read_file":
      return tools.read_file ? runValidatedTool(tools.read_file, input, context) : Promise.resolve(undefined);
    case "read_signatures":
      return tools.read_signatures
        ? runValidatedTool(tools.read_signatures, input, context)
        : Promise.resolve(undefined);
    case "grep":
      return tools.grep ? runValidatedTool(tools.grep, input, context) : Promise.resolve(undefined);
    case "glob":
      return tools.glob ? runValidatedTool(tools.glob, input, context) : Promise.resolve(undefined);
    case "list":
      return tools.list ? runValidatedTool(tools.list, input, context) : Promise.resolve(undefined);
    case "git":
      return tools.git ? runValidatedTool(tools.git, input, context) : Promise.resolve(undefined);
    case "gitnexus_impact":
      return tools.gitnexus_impact
        ? runValidatedTool(tools.gitnexus_impact, input, context)
        : Promise.resolve(undefined);
    case "gitnexus_context":
      return tools.gitnexus_context
        ? runValidatedTool(tools.gitnexus_context, input, context)
        : Promise.resolve(undefined);
  }
}

async function runValidatedTool<Input, Output>(
  tool: ToolDefinition<Input, Output>,
  input: unknown,
  context: ToolContext,
): Promise<Output | { ok: false; error: string; reason?: string }> {
  const parsed = tool.schema.safeParse(input);
  if (!parsed.success) {
    if (!context.budget.charge(1).ok)
      return { ok: false, reason: "budget exhausted", error: "budget exhausted" };
    context.evidence.record(tool.name, input, "error");
    return { ok: false, error: "invalid input" };
  }
  return tool.run(parsed.data, context);
}

function parseJson(value: string | undefined): unknown {
  try {
    return JSON.parse(value ?? "");
  } catch {
    return undefined;
  }
}

function safeToolCalls(calls: NonNullable<ChatCompletionResult["tool_calls"]>, secret: string | undefined) {
  return calls.map((call) => ({
    ...call,
    ...(call.function
      ? { function: { ...call.function, arguments: redact(call.function.arguments, secret) } }
      : {}),
  }));
}

function redact(value: string, secret: string | undefined): string {
  return secret ? value.replaceAll(secret, "[REDACTED]") : value;
}

function serializeToolOutput(value: unknown): string {
  try {
    return bound(JSON.stringify(value));
  } catch {
    return JSON.stringify({ ok: false, error: "tool output serialization failed" });
  }
}

function digestPrompt(prompt: string): RunInputDigest {
  return { bytes: Buffer.byteLength(prompt), sha256: promptDigest(prompt) };
}

function isEffort(value: string): value is "low" | "medium" | "high" {
  return value === "low" || value === "medium" || value === "high";
}

function bound(text: string): string {
  return Buffer.byteLength(text) <= 1048576
    ? text
    : `${Buffer.from(text).subarray(0, 1048576).toString("utf8")}…`;
}

function finiteCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function reportedCost(cost: number, complete: boolean, turns: number): number | undefined {
  return complete && turns > 0 ? cost : undefined;
}

function retryAfter(value: string | undefined, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : Math.max(0, time - now);
}

function emptyUsage(): RunUsage {
  return { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function mapUsage(value: ChatCompletionResult["usage"]): {
  usage: RunUsage;
  complete: boolean;
  detailsComplete: boolean;
  cacheReadComplete: boolean;
} {
  const prompt = count(value?.prompt_tokens);
  const completion = count(value?.completion_tokens);
  const cached = count(value?.cached_tokens);
  const reasoning = count(value?.reasoning_tokens);
  const cacheValid = cached !== undefined && prompt !== undefined && cached <= prompt;
  const reasoningValid = reasoning !== undefined && completion !== undefined && reasoning <= completion;
  // Totals establish billable usage. Unknown cache is priced at full input rate;
  // reasoning and visible output share a price. Invalid supplied details fail closed.
  const complete =
    prompt !== undefined &&
    completion !== undefined &&
    (value?.cached_tokens === undefined || cacheValid) &&
    (value?.reasoning_tokens === undefined || reasoningValid);
  return {
    usage: {
      input: (prompt ?? 0) - (cacheValid ? cached : 0),
      cache_read: cacheValid ? cached : 0,
      cache_write: 0,
      output: (completion ?? 0) - (reasoningValid ? reasoning : 0),
      reasoning: reasoningValid ? reasoning : 0,
      turns: 1,
    },
    complete,
    detailsComplete: complete && cacheValid && reasoningValid,
    cacheReadComplete: cacheValid,
  };
}

function addUsage(total: RunUsage, next: RunUsage): void {
  total.input += next.input;
  total.cache_read += next.cache_read;
  total.cache_write += next.cache_write;
  total.output += next.output;
  total.reasoning += next.reasoning;
  total.turns += next.turns;
}

function meta(
  usage: RunUsage,
  steps: number,
  usageComplete: boolean,
  usageDetailsComplete: boolean | undefined,
  cacheReadComplete: boolean | undefined,
  evidence: EvidenceRecorder,
  resolved: Resolved | undefined,
  applicationPrompt: RunInputDigest,
  sessionId: string,
  firstStep: RunUsage | undefined,
  provider: string | undefined,
  cost: number | undefined,
  limit: Limit | undefined,
  variantIgnored: boolean,
  finalizerTimedOut = false,
) {
  return {
    usage,
    steps,
    usageComplete,
    ...((cacheReadComplete ?? usageDetailsComplete) === false
      ? {}
      : { cached_input_tokens: usage.cache_read }),
    ...(usageDetailsComplete === undefined ? {} : { usageDetailsComplete }),
    ...(cacheReadComplete === undefined ? {} : { cacheReadComplete }),
    application_prompt: applicationPrompt,
    sessionId,
    ...(firstStep ? { first_step_usage: firstStep } : {}),
    tool_evidence: [...evidence.entries],
    tool_evidence_truncated: evidence.truncated,
    tool_targets: [...evidence.toolTargets],
    tool_targets_truncated: evidence.toolTargetsTruncated,
    ...(limit === "timeout" || finalizerTimedOut ? { timed_out: true } : {}),
    ...(limit === "cap" ? { finalized_after_cap: true } : {}),
    backend: "direct",
    ...(resolved
      ? {
          endpoint: resolved.name,
          billing:
            resolved.endpoint.transport === "openai-codex" || resolved.endpoint.billing === "subscription"
              ? ("subscription" as const)
              : ("api" as const),
        }
      : {}),
    ...(resolved?.fallback_from ? { fallback_from: resolved.fallback_from } : {}),
    ...(provider ? { provider } : {}),
    ...(cost !== undefined ? { cost_reported: cost } : {}),
    ...(variantIgnored ? { variant_ignored: true } : {}),
  };
}

function result(
  text: string,
  usage: RunUsage,
  steps: number,
  usageComplete: boolean,
  usageDetailsComplete: boolean | undefined,
  cacheReadComplete: boolean | undefined,
  evidence: EvidenceRecorder,
  resolved: Resolved,
  applicationPrompt: RunInputDigest,
  sessionId: string,
  firstStep: RunUsage | undefined,
  provider: string | undefined,
  cost: number | undefined,
  limit: Limit | undefined,
  variantIgnored: boolean,
): RunResult {
  return {
    text,
    tokens_est: usage.input + usage.cache_read + usage.cache_write + usage.output + usage.reasoning,
    ...meta(
      usage,
      steps,
      usageComplete,
      usageDetailsComplete,
      cacheReadComplete,
      evidence,
      resolved,
      applicationPrompt,
      sessionId,
      firstStep,
      provider,
      cost,
      limit,
      variantIgnored,
    ),
  };
}

function partial(
  usage: RunUsage,
  steps: number,
  usageComplete: boolean,
  usageDetailsComplete: boolean | undefined,
  cacheReadComplete: boolean | undefined,
  evidence: EvidenceRecorder,
  resolved: Resolved | undefined,
  applicationPrompt: RunInputDigest,
  sessionId: string,
  firstStep: RunUsage | undefined,
  provider: string | undefined,
  cost: number | undefined,
  limit: Limit | undefined,
  variantIgnored: boolean,
  finalizerTimedOut = false,
) {
  return meta(
    usage,
    steps,
    usageComplete,
    usageDetailsComplete,
    cacheReadComplete,
    evidence,
    resolved,
    applicationPrompt,
    sessionId,
    firstStep,
    provider,
    cost,
    limit,
    variantIgnored,
    finalizerTimedOut,
  );
}

function deadlineSignal(timeoutMs: number, caller?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeoutMs));
  return {
    signal: caller ? AbortSignal.any([caller, controller.signal]) : controller.signal,
    dispose: () => clearTimeout(timer),
    expired: () => controller.signal.aborted,
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}

export function defaultDirectRunnerOptions(config: Config, policy: ToolPolicy): DirectRunnerOptions {
  const direct = config.engine.direct ?? { endpoints: {}, models: {} };
  const requiredModels = Object.entries(config.models).flatMap(([role, model]) =>
    role !== "fixer" && typeof model === "string" ? [model] : [],
  );
  if (config.repos.some((repo) => repo.fix_agent))
    requiredModels.push(config.models.fixer ?? config.models.correctness);
  return {
    endpoints: direct.endpoints,
    models: Object.entries(direct.models),
    fallback: "fallback" in direct ? direct.fallback : {},
    requiredModels: [...new Set(requiredModels)],
    registry: loadAgentRegistry(),
    policy,
    repositoryRoots: config.repos.map((repo) => repo.path),
    ...(config.engine.max_turns ? { defaultMaxTurns: config.engine.max_turns } : {}),
  };
}
