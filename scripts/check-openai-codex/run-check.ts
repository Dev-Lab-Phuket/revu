import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent, Context, Tool, ToolCall } from "@mariozechner/pi-ai";
import { DirectRunner } from "../../src/runner/direct.ts";
import { loadAgentRegistry } from "../../src/runner/registry.ts";
import { MAX_RESPONSE_BYTES } from "../../src/runner/transport.ts";
import { BudgetMeter, EvidenceRecorder, readFile } from "../../src/tools/index.ts";
import { normalizeToolPolicy, offeredTools } from "../../src/tools/policy.ts";
import { inventory } from "./auth.ts";
import { questionRows, record, summarizePayload, usageSummary } from "./evidence.ts";
import { hasUnexpectedRawTools, observeRawResponses } from "./raw-response.ts";
import { PINNED_PI_AI_VERSION } from "./runtime.ts";
import type { CheckOptions, ProbeSdk } from "./runtime.ts";

export async function runCheck(sdk: ProbeSdk, options: CheckOptions) {
  const rows = questionRows();
  const notes: string[] = [];
  const hooks: ReturnType<typeof summarizePayload>[] = [];
  const statuses: {
    status: number;
    retryAfterPresent: boolean;
    resetHeaderPresent: boolean;
    retryAfterSeconds: number | null;
    numericHeaders: Record<string, number>;
    headerNames: string[];
    headerNamesOmitted: number;
    headersOmitted: number;
  }[] = [];
  const usage: ReturnType<typeof usageSummary>[] = [];
  const agent = loadAgentRegistry().reviewer;
  const policy = normalizeToolPolicy({ ignore: [] });
  // Minimal actual policy intersection; only the real Revu read executor is offered.
  const selected = offeredTools(agent.tools, policy).filter((name) => name === readFile.name);
  if (selected.length !== 1) throw new Error("registry read tool unavailable");
  const models = sdk.getModels();
  const registered = models.find((entry) => entry.id === options.model);
  const template = registered ?? (options.customModel ? models[0] : undefined);
  if (!template || template.provider !== "openai-codex" || template.api !== "openai-codex-responses")
    throw new Error("explicit supported model or custom descriptor required");
  const model = { ...template, id: options.model };
  const descriptor = registered ? "registry" : "custom";
  if (!options.credentials.access || options.credentials.expires <= Date.now() + 300_000)
    throw new Error("revu login expired; no automatic login or refresh");
  const attempts = options.attemptsPerCall ?? 4;
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 4) throw new Error("invalid request reserve");
  const maxBytes = Math.min(options.maxBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
  const wall = new AbortController();
  const wallDeadline = performance.now() + 600_000;
  const abort = () => wall.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) wall.abort();
  const wallTimer = setTimeout(abort, 600_000);
  const evidence = new EvidenceRecorder();
  const budget = new BudgetMeter(3);
  let root = "";
  let requests = 0;
  let reservedRequests = 0;
  let stop = false;
  let rawResponseEvents = 0;
  const offeredInRun = new Set<string>();
  let toolFreeOfferedCalls = 0;
  let roundtrip = false;
  let sample2 = false;
  let finalizer = false;
  let stableTurn2 = false;
  let turn2Usage: ReturnType<typeof usageSummary> | undefined;
  let sampleUsage: ReturnType<typeof usageSummary> | undefined;
  const sessionId = randomUUID();
  // Inert deterministic fixture data, not instructions or repository content.
  // Generous whitespace-word estimate avoids a sub-threshold cache experiment;
  // actual backend tokenization/eligibility still cannot be inferred from bytes.
  const cachePrefix =
    options.cachePrefix ?? Array.from({ length: 2500 }, (_, index) => `fixture_${index}`).join(" ");
  const prefixBytes = Buffer.byteLength(cachePrefix);
  const prefixEstimatedTokens = cachePrefix.trim().split(/\s+/).filter(Boolean).length;
  const prefixEligible = prefixBytes >= 8192 && prefixEstimatedTokens >= 2048;
  try {
    root = await mkdtemp(join(tmpdir(), "revu-codex-probe-"));
    options.onFixture?.(root);
    await writeFile(join(root, "fixture.ts"), "export const answer = 42;\n", { mode: 0o600 });
    const registry = loadAgentRegistry();
    const runner = new DirectRunner({
      registry: { ...registry, reviewer: { ...registry.reviewer, tools: selected } },
      policy,
      endpoints: {
        fixture: {
          transport: "openai-compatible",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          prompt_cache_key: false,
          reasoning_effort: false,
          provider_routing: false,
        },
      },
      models: [["probe/fixture", "fixture"]],
      request: async (_endpoint, body) => {
        captured = Array.isArray(body.tools) ? body.tools : [];
        return { content: "[]", finish_reason: "stop" };
      },
    });
    let captured: unknown[] = [];
    await runner.run({ agent: "reviewer", model: "probe/fixture", cwd: root, prompt: "[]" });
    const tools: Tool[] = captured.map((entry) => {
      const fn = record(record(entry).function);
      return {
        name: String(fn.name),
        description: String(fn.description),
        parameters: fn.parameters as Tool["parameters"],
      };
    });
    const initial: Context = {
      systemPrompt: agent.prompt,
      ...(options.mode === "samples" ? {} : { tools }),
      messages: [
        {
          role: "user",
          content: `<inert-cache-fixture>\n${cachePrefix}\n</inert-cache-fixture>\n${
            options.mode === "samples"
              ? "G1 same-prefix sample. Return [] only."
              : "G1 probe only. Call read_file for fixture.ts lines 1-1 exactly once. Then return [] without commentary or more calls."
          }`,
          timestamp: 0,
        },
      ],
    };
    const request = async (context: Context): Promise<AssistantMessage | undefined> => {
      if (performance.now() >= wallDeadline) wall.abort();
      if (wall.signal.aborted || reservedRequests + attempts > 8) return undefined;
      reservedRequests += attempts;
      requests++;
      for (const tool of context.tools ?? []) offeredInRun.add(tool.name);
      const toolFreeCallIds = new Set<string>();
      const controller = new AbortController();
      const cancel = () => controller.abort();
      wall.signal.addEventListener("abort", cancel, { once: true });
      const requestMs = Math.min(options.requestMs ?? 60_000, 60_000);
      const deadline = Math.min(performance.now() + requestMs, wallDeadline);
      const timer = setTimeout(cancel, requestMs);
      const nextEvent = (iterator: AsyncIterator<AssistantMessageEvent>) =>
        new Promise<IteratorResult<AssistantMessageEvent>>((resolve, reject) => {
          const cleanup = () => controller.signal.removeEventListener("abort", abort);
          const abort = () => {
            cleanup();
            reject(new Error("response bound or abort"));
          };
          controller.signal.addEventListener("abort", abort, { once: true });
          if (controller.signal.aborted) {
            abort();
            return;
          }
          try {
            // Both handlers remain attached after abort, consuming late next() rejections.
            void Promise.resolve(iterator.next()).then(
              (event) => {
                cleanup();
                resolve(event);
              },
              (error: unknown) => {
                cleanup();
                reject(error);
              },
            );
          } catch (error) {
            cleanup();
            reject(error);
          }
        });
      let iterator: AsyncIterator<AssistantMessageEvent> | undefined;
      let bytes = 0;
      let restoreFetch: (() => void) | undefined;
      try {
        restoreFetch = observeRawResponses(maxBytes, (event) => {
          if (controller.signal.aborted) throw new Error("response bound or abort");
          rawResponseEvents++;
          if (hasUnexpectedRawTools(event, offeredInRun)) {
            stop = true;
            controller.abort();
            throw new Error("unexpected backend tools");
          }
        });
        const stream = sdk.stream(model, context, {
          apiKey: options.credentials.access,
          transport: "sse",
          maxRetries: 0,
          timeoutMs: 60_000,
          maxTokens: 128,
          reasoningEffort: "low",
          textVerbosity: "low",
          sessionId,
          signal: controller.signal,
          onPayload: (payload) => {
            const summary = summarizePayload(payload, agent.prompt, context.tools ? selected : []);
            hooks.push(summary);
            if (summary.unexpected) {
              stop = true;
              controller.abort();
              throw new Error("unexpected backend tools");
            }
            if (!summary.instructionsEqual)
              notes.push("instruction injection noted and replaced through SDK hook");
            return {
              ...record(payload),
              instructions: agent.prompt,
            };
          },
          onResponse: (response) => {
            const numericHeaders: Record<string, number> = {};
            const entries = Object.entries(response.headers);
            const headers = entries.slice(0, 128);
            const headerNames: string[] = [];
            let headerNamesOmitted = 0;
            for (const [rawName, value] of headers) {
              const name = rawName.toLowerCase();
              if (
                name.length > 128 ||
                !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) ||
                /token|cookie|authorization|auth|account|session/i.test(name)
              )
                continue;
              // Match recursive evidence's 16-item array cap and disclose omissions.
              if (headerNames.length < 16) headerNames.push(name);
              else headerNamesOmitted++;
              if (!/retry|rate|limit|reset|usage|used|percent|window|codex/i.test(name)) continue;
              if (typeof value !== "string" || value.length > 64 || !/^\d+(?:\.\d+)?$/.test(value.trim()))
                continue;
              const number = Number(value);
              if (Number.isFinite(number) && Object.keys(numericHeaders).length < 64)
                numericHeaders[name] = number;
            }
            statuses.push({
              status: response.status,
              retryAfterPresent: headers.some(([name]) => name.toLowerCase() === "retry-after"),
              resetHeaderPresent: headers.some(([name]) => /reset/i.test(name)),
              retryAfterSeconds: numericHeaders["retry-after"] ?? null,
              numericHeaders,
              headerNames,
              headerNamesOmitted,
              headersOmitted: Math.max(0, entries.length - headers.length),
            });
            // Abort before SDK retries an HTTP rejection or consumes unsafe error text.
            if (response.status < 200 || response.status >= 300) controller.abort();
          },
        });
        iterator = stream[Symbol.asyncIterator]();
        let events = 0;
        while (true) {
          // Immediate iterator promises cannot starve timers or interrupt delivery.
          if (++events % 64 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
          if (performance.now() >= wallDeadline) wall.abort();
          if (controller.signal.aborted || performance.now() >= deadline) {
            controller.abort();
            throw new Error("response bound or abort");
          }
          const event = await nextEvent(iterator);
          if (performance.now() >= wallDeadline) wall.abort();
          if (controller.signal.aborted || performance.now() >= deadline) {
            controller.abort();
            throw new Error("response bound or abort");
          }
          if (event.done) return undefined;
          const item = event.value;
          const partial =
            "partial" in item
              ? item.partial
              : "message" in item
                ? item.message
                : "error" in item
                  ? item.error
                  : undefined;
          // Inspect exposed names first, without touching or serializing arguments.
          const returned =
            partial?.content.filter((block): block is ToolCall => block.type === "toolCall") ?? [];
          if (item.type === "toolcall_end") returned.push(item.toolCall);
          if (returned.some((call) => !offeredInRun.has(call.name))) {
            stop = true;
            controller.abort();
            throw new Error("unexpected backend tools");
          }
          // Charge only new delta bytes; never serialize accumulated bodies per delta.
          if ("delta" in item) bytes += Buffer.byteLength(item.delta);
          if (bytes > maxBytes || (partial && partial.content.length > 128)) {
            controller.abort();
            throw new Error("response bound or abort");
          }
          const terminal = item.type === "done" || item.type === "error";
          const metadata: Record<string, unknown>[] = [];
          let characters = 0;
          for (const block of partial?.content ?? []) {
            const fields = { ...block } as Record<string, unknown>;
            for (const key of ["text", "thinking", "partialJson"]) {
              if (typeof fields[key] === "string") {
                characters += fields[key].length;
                delete fields[key];
              }
            }
            metadata.push(fields);
          }
          if (characters > maxBytes) throw new Error("response bound or abort");
          // Tiny probe metadata (including arguments) has a constant 16 KiB cap.
          // Terminal bodies receive the full response cap and exact serialized check.
          const limit = terminal ? maxBytes : Math.min(maxBytes, 16 * 1024);
          const bounded = terminal ? partial : partial && { ...partial, content: metadata };
          const pending: { value: unknown; depth: number }[] = [{ value: bounded, depth: 0 }];
          if (item.type === "toolcall_end") pending.push({ value: item.toolCall, depth: 0 });
          let measured = 0;
          let nodes = pending.length;
          while (pending.length) {
            const entry = pending.pop();
            if (!entry || entry.depth > 16) throw new Error("response bound or abort");
            const value = entry.value;
            measured += 4;
            if (typeof value === "string") {
              if (value.length > limit - measured) throw new Error("response bound or abort");
              measured += Buffer.byteLength(JSON.stringify(value));
            } else if (value && typeof value === "object") {
              for (const key in value) {
                if (!Object.hasOwn(value, key)) continue;
                if (++nodes > 2048 || key.length > limit - measured)
                  throw new Error("response bound or abort");
                measured += Buffer.byteLength(JSON.stringify(key));
                pending.push({ value: (value as Record<string, unknown>)[key], depth: entry.depth + 1 });
              }
            }
            if (measured > limit) throw new Error("response bound or abort");
          }
          if (terminal && partial && Buffer.byteLength(JSON.stringify(partial)) > maxBytes)
            throw new Error("response bound or abort");
          if (performance.now() >= wallDeadline) wall.abort();
          if (controller.signal.aborted || performance.now() >= deadline)
            throw new Error("response bound or abort");
          if (!context.tools && returned.length > 0) {
            for (const call of returned) {
              if (toolFreeCallIds.has(call.id)) continue;
              toolFreeCallIds.add(call.id);
              toolFreeOfferedCalls++;
            }
            const note = "offered tool call returned during tool-free turn: noted, not executed";
            if (!notes.includes(note)) notes.push(note);
          }
          if (item.type === "error") {
            notes.push("SDK error omitted; rejection is note-and-handle");
            return undefined;
          }
          if (item.type === "done") {
            usage.push(usageSummary(item.message));
            return item.message;
          }
        }
      } catch {
        notes.push(stop ? "unexpected backend tools: STOP" : "response bound or abort");
        return undefined;
      } finally {
        restoreFetch?.();
        controller.abort();
        clearTimeout(timer);
        wall.signal.removeEventListener("abort", cancel);
        // Noncooperative iterators must not hold fixture or wall budget.
        void iterator?.return?.().catch(() => undefined);
      }
    };
    const first = await request(initial);
    if (options.mode === "samples" && first && !stop && !wall.signal.aborted) {
      sample2 = !!(await request(structuredClone(initial)));
      if (sample2) sampleUsage = usage.at(-1);
    } else if (first && !stop && !wall.signal.aborted) {
      const history: Context = { systemPrompt: agent.prompt, messages: [...initial.messages, first] };
      const calls = first.content.filter((block) => block.type === "toolCall");
      if (calls.length > 1) notes.push("extra offered calls refused by tiny fixture budget");
      for (const call of calls) {
        const parsed = readFile.schema.safeParse(call.arguments);
        const result =
          calls.length === 1 && parsed.success
            ? await readFile.run(parsed.data, { root, budget, evidence, ignore: [], signal: wall.signal })
            : { ok: false, error: "probe accepts one read_file call" };
        roundtrip ||= "content" in result;
        history.messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: !result.ok,
          timestamp: 0,
        });
      }
      // Real SSE reserves four attempts/call. Explicit --turn2 spends its second
      // call on the stable tooled prefix; the default spends it on the finalizer.
      if (roundtrip && (options.mode === "turn2" || attempts < 4)) {
        const continuation = await request({ ...history, tools });
        stableTurn2 = !!continuation;
        if (continuation) {
          turn2Usage = usage.at(-1);
          history.messages.push(continuation);
          for (const call of continuation.content.filter((block) => block.type === "toolCall")) {
            history.messages.push({
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: [{ type: "text", text: "Probe read budget exhausted" }],
              isError: true,
              timestamp: 0,
            });
          }
        }
      }
      if (options.mode !== "turn2" && !stop && !wall.signal.aborted) {
        history.messages.push({ role: "user", content: agent.finalizer, timestamp: 0 });
        finalizer = !!(await request(history));
      }
      if (options.mode !== "turn2" && !stop && !wall.signal.aborted && reservedRequests + attempts <= 8) {
        sample2 = !!(await request(structuredClone(initial)));
        if (sample2) sampleUsage = usage.at(-1);
      }
    }
  } finally {
    clearTimeout(wallTimer);
    wall.abort();
    options.signal?.removeEventListener("abort", abort);
    if (root) await rm(root, { recursive: true, force: true });
  }
  const runtime = rows[0];
  if (runtime) {
    runtime.method = "live";
    runtime.status = usage.length ? "observed" : "unknown";
    runtime.answer = `${usage.length ? "Request completed" : "Request attempted but failed"}; login/refresh and compiled loading unverified in this mode.`;
    runtime.evidence = { requests, completed: usage.length };
  }
  const instructions = rows[1];
  if (instructions) {
    instructions.method = "hook";
    instructions.evidence = hooks;
    instructions.status = hooks.length ? "observed" : "unknown";
  }
  const toolRow = rows[2];
  if (toolRow) {
    toolRow.method = "live";
    toolRow.evidence = { roundtrip, finalizer, toolFreeOfferedCalls, rawResponseEvents };
    toolRow.status = stop ? "STOP" : "unknown";
    toolRow.answer = stop
      ? "Unexpected backend tools: STOP; never executed."
      : `read result observed: ${roundtrip}; tool-free continuation/finalizer observed: ${finalizer}; backend-added hosted tools ${rawResponseEvents ? `checked in ${rawResponseEvents} raw SSE events before SDK normalization; no additions observed in this probe` : "unknown: no raw SSE events received"}.`;
    if (!stop && toolFreeOfferedCalls > 0)
      toolRow.answer += `; offered calls in tool-free turns: ${toolFreeOfferedCalls} (noted, not executed)`;
  }
  const schemaRow = rows[3];
  if (schemaRow) {
    schemaRow.method = "live";
    schemaRow.status = roundtrip ? "observed" : "unknown";
    schemaRow.answer = roundtrip
      ? "Backend returned valid read_file call with existing Revu optional JSON Schema."
      : "Schema acceptance unobserved.";
  }
  const usageRow = rows[4];
  if (usageRow) {
    usageRow.method = "live";
    usageRow.evidence = usage;
    usageRow.status = usage.some((entry) => entry.input !== null) ? "observed" : "unknown";
    usageRow.answer =
      "SDK fields shown only with nonzero totalTokens; initialized-zero usage remains unknown. cacheWrite is SDK hard-coded, not observed; reasoning tokens unknown; usageComplete=false.";
  }
  const cacheRow = rows[5];
  if (cacheRow) {
    cacheRow.method = "live";
    cacheRow.evidence = {
      prefixBytes,
      prefixEstimatedTokens,
      prefixEligible,
      usage: usage.map((entry) => ({ cacheRead: entry.cacheRead })),
    };
    cacheRow.status =
      prefixEligible &&
      ((stableTurn2 && turn2Usage?.cacheRead != null) || (sample2 && sampleUsage?.cacheRead != null))
        ? "observed"
        : "unknown";
    const turn2Cache = stableTurn2
      ? (turn2Usage?.cacheRead ?? "unknown")
      : finalizer
        ? "finalizer prefix changed; not a cache verdict"
        : "unobserved";
    const sampleCache = sample2
      ? (sampleUsage?.cacheRead ?? "unknown")
      : "unobserved (conservative hidden-retry reserve)";
    cacheRow.answer = `turn2 cache: ${turn2Cache}; sample2 ${sampleCache}; ${prefixEligible ? "large estimated prefix; actual tokenization/eligibility unknown" : "short prefix; cache verdict unknown"}; zeros/missing SDK usage do not prove no backend caching; no cache-hit guarantee.`;
  }
  const modelRow = rows[6];
  if (modelRow) {
    modelRow.method = "live";
    const reasoningSent = hooks.length ? hooks.every((hook) => hook.reasoningPresent) : null;
    modelRow.evidence = { acceptedResponse: usage.length > 0, reasoningRequested: "low", reasoningSent };
    modelRow.status = usage.length ? "observed" : "unknown";
    modelRow.answer = `${descriptor} descriptor: request ${usage.length ? "completed" : "attempted but failed"}; low effort requested, ${reasoningSent === true ? "reasoning present in payload hooks" : reasoningSent === false ? "not applied in at least one payload" : "payload effort unknown"}; backend effort enforcement/other efforts/owner plan ids unknown.`;
  }
  const limitRow = rows[7];
  if (limitRow) {
    const rejectionObserved = statuses.some(({ status }) => status < 200 || status >= 300);
    limitRow.method = rejectionObserved ? "hook" : "source";
    limitRow.status = rejectionObserved ? "observed" : "source-derived";
    limitRow.evidence = statuses;
    limitRow.answer += statuses.length
      ? " Hook status and bounded numeric retry/rate/limit/reset headers are observed; error bodies intentionally not consumed, so absent exhaustion classification stays unknown."
      : " No response status was observed; exhaustion classification stays unknown.";
  }
  return {
    piAiExpected: PINNED_PI_AI_VERSION,
    rows,
    notes,
    stop,
    requests,
    reservedRequests,
    toolEvidence: evidence.entries.map(({ name, status, input_bytes, input_sha256 }) => ({
      name,
      status,
      input_bytes,
      input_sha256,
    })),
    inventory: inventory(),
    evidencePolicy:
      "SDK hooks only; bounded numeric limit headers, no raw bodies, reasoning, errors or secret headers.",
  };
}
