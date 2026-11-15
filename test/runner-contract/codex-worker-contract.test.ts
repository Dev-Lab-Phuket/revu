import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { aggregateInstanceCosts } from "../../src/cost.ts";
import { isolatedCodexInference } from "../../src/runner/codex-isolation.ts";
import { DirectRunner } from "../../src/runner/direct.ts";
import type { CodexInferenceRequest } from "../../src/runner/openai-codex.ts";
import { loadAgentRegistry } from "../../src/runner/registry.ts";
import { RunFailure, fatalRunCode, safeRunFailure } from "../../src/runner/runner.ts";
import { normalizeToolPolicy } from "../../src/tools/policy.ts";
import { codexFixture } from "../helpers/codex-fixture.ts";
import { expectApplicationPrompt } from "./assertions.ts";
import { codexOptions } from "./codex-fixture.ts";

const WORKER_REQUEST_TIMEOUT_MS = 5_000;
const WORKER_TASK_TIMEOUT_MS = 5_000;

function workerEndpoints(fixture: Awaited<ReturnType<typeof codexOptions>>) {
  const endpoint = fixture.options.endpoints.sub;
  if (endpoint?.transport !== "openai-codex") throw new Error("invalid fixture");
  return { sub: { ...endpoint, request_timeout_ms: WORKER_REQUEST_TIMEOUT_MS } };
}

const root = join(import.meta.dir, "../..");
const sandbox = codexFixture("revu-codex-worker-contract-");
const output = join(sandbox, "worker.js");
let builds = 0;
let workers = 0;

// Share only the immutable bundle, never a worker or credential store. Rebuilding
// the pinned SDK for every case needlessly adds memory/compile pressure to the
// deadline-sensitive security assertions in the larger acceptance run.
beforeAll(async () => {
  const build = await Bun.build({
    root,
    entrypoints: [join(root, "src/runner/codex-transport-worker.ts")],
    outdir: sandbox,
    naming: "worker.js",
    target: "bun",
    plugins: [
      {
        name: "offline-direct-native",
        setup(builder) {
          builder.onResolve({ filter: /codex-sdk[.]ts$/ }, () => ({
            path: join(root, "test/fixtures/codex-direct-native.ts"),
          }));
        },
      },
    ],
  });
  builds++;
  expect(build.success).toBe(true);
});
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

for (const model of ["gpt-5.4", "gpt-5.6-luna"])
  for (const write of ["positive", "zero", "omitted"] as const)
    test(`shared Direct lifecycle crosses the real isolated worker and pinned SDK with offline native ${model === "gpt-5.6-luna" ? "headerless" : "explicit-SSE"} fetch: ${model}, W=${write}`, async () => {
      let requests = 0;
      const retries: string[] = [];
      let originalTools: CodexInferenceRequest["tools"] = [];
      const fixture = await codexOptions((request, options) => {
        requests++;
        if (requests === 1) originalTools = structuredClone(request.tools);
        else expect(request.tools).toEqual(originalTools);
        expect(request.model).toBe(model);
        expect(request.reasoningEffort).toBe("low");
        expect(request.toolChoice).toBe(requests === 1 ? "auto" : "none");
        if (requests === 2) {
          const snapshot = structuredClone(request);
          const assistant = snapshot.messages.find((message) => message.role === "assistant");
          expect(assistant).toMatchObject({
            model,
            content: expect.arrayContaining([
              expect.objectContaining({ type: "toolCall", id: "call_1|fc_1" }),
              expect.objectContaining({
                type: "thinking",
                thinkingSignature: expect.stringContaining("native-ciphertext"),
              }),
            ]),
          });
          expect(snapshot.messages.find((message) => message.role === "toolResult")).toMatchObject({
            toolCallId: "call_1|fc_1",
            toolName: "read_file",
            isError: false,
          });
        }
        return isolatedCodexInference(request, options, {
          createWorker: (data) => {
            workers++;
            return new Worker(output, { workerData: data, stdout: true, stderr: true });
          },
        });
      });
      await fixture.store.write({
        access: `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fake-worker-account" } })).toString("base64")}.signature`,
        refresh: "fake-worker-refresh",
        accountId: "fake-worker-account",
        expires: Date.now() + 3600000,
      });
      const canonical = `openai/${model}`;
      const endpoint = fixture.options.endpoints.sub;
      if (endpoint?.transport !== "openai-codex") throw new Error("invalid fixture");
      const runner = new DirectRunner({
        ...fixture.options,
        models: [
          [canonical, "sub"],
          ["openai/alias", "sub"],
        ],
        endpoints: {
          sub: {
            ...endpoint,
            request_timeout_ms: WORKER_REQUEST_TIMEOUT_MS,
            model_map: { [canonical]: model, "openai/alias": model },
          },
        },
        registry: loadAgentRegistry(),
        policy: normalizeToolPolicy({ ignore: [] }),
      });
      const signature = await runner.signature(canonical, "reviewer");
      expect(signature).not.toBeNull();
      expect(await runner.signature("openai/alias", "reviewer")).toBe(signature);
      await fixture.store.write({
        access: `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fake-worker-rotated" } })).toString("base64")}.signature`,
        refresh: "fake-rotated-refresh",
        accountId: "fake-worker-rotated",
        expires: Date.now() + 3600000,
      });
      expect(await runner.signature(canonical, "reviewer")).toBe(signature);
      const result = await runner.run({
        telemetry: { onRetry: (event) => retries.push(event.reason) },
        agent: "reviewer",
        model: canonical,
        variant: "low",
        cwd: root,
        prompt: "[]",
        maxTurns: 1,
        timeoutMs: WORKER_TASK_TIMEOUT_MS,
        cacheKey: `cache-write-${write}`,
      });
      expectApplicationPrompt(result, "[]");
      expect(retries).toEqual([]);
      expect(requests).toBe(2);
      expect(result.finalized_after_cap).toBe(true);
      expect(result.tool_evidence).toHaveLength(1);
      expect(result.tool_evidence?.[0]?.name).toBe("read");
      const written = write === "positive" ? 60 : 0;
      const ordinary = write === "omitted" ? 0 : 80 - written;
      const complete = write !== "omitted";
      expect(result.usage).toMatchObject({
        input: ordinary * 2,
        output: 40,
        cache_read: 40,
        cache_write: written * 2,
        reasoning: 20,
        turns: 2,
      });
      expect(result.usageComplete).toBe(complete);
      expect(result.cost_reported).toBeUndefined();
      expect(result.billing).toBe("subscription");
      const instance = {
        reviewer: "correctness" as const,
        chunk: 1,
        sample: 1,
        tokens_est: 0,
        model: canonical,
        usage: result.usage,
        usage_complete: result.usageComplete === true,
        ...(result.billing ? { billing: result.billing } : {}),
      };
      const priced = aggregateInstanceCosts(
        [instance],
        {},
        { [canonical]: { input: 2, cached_input: 1, cache_write: 3, output: 4 } },
      );
      const expectedCost = ((ordinary * 2 + 20 + written * 3 + 30 * 4) * 2) / 1_000_000;
      expect(priced.cost_usd).toBeCloseTo(expectedCost, 10);
      expect(priced.cost_complete).toBe(complete);
      expect(priced.cost_components?.subscription).toMatchObject({
        cost_usd: expectedCost,
        cost_complete: complete,
      });
      expect(aggregateInstanceCosts([instance], {}, {})).toMatchObject({
        cost_usd: 0,
        cost_complete: false,
        cost_components: { subscription: { cost_usd: 0, cost_complete: false } },
      });
      expect(JSON.stringify(result)).not.toContain("fake-worker-account");
      expect(JSON.stringify(result)).not.toContain("fake-worker-refresh");
    }, 15000);

test("overlay signatures distinguish backend and effort policy without credential identity", async () => {
  const fixture = await codexOptions(async () => {
    throw new Error("must not dispatch");
  });
  const endpoint = fixture.options.endpoints.sub;
  if (endpoint?.transport !== "openai-codex") throw new Error("invalid fixture");
  const signature = (id: string, reasoning_effort = true) =>
    new DirectRunner({
      ...fixture.options,
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
      endpoints: { sub: { ...endpoint, reasoning_effort, model_map: { "openai/gpt": id } } },
    }).signature("openai/gpt", "reviewer");
  const luna = await signature("gpt-5.6-luna");
  expect(luna).not.toBeNull();
  expect(await signature("gpt-5.6-luna")).toBe(luna);
  expect(await signature("gpt-5.6-sol")).not.toBe(luna);
  const sol = await signature("gpt-6.1-sol");
  expect(sol).not.toBeNull();
  expect(sol).not.toBe(luna);
  expect(await signature("gpt-6.1-sol")).toBe(sol);
  expect(await signature("gpt-6.1-sol", false)).not.toBe(sol);
  expect(await signature("gpt-5.6-luna", false)).not.toBe(luna);
  expect(await signature("gpt-5.4")).not.toBe(luna);
});

for (const finalizer of [false, true])
  for (const echo of ["access", "account", "derived"] as const)
    for (const splitBlocks of [false, true])
      for (const prefix of ["fenced", "unmatched-quote", "prose-quotes"] as const)
        test(`real Codex worker refuses Unicode-escaped ${echo} in ${splitBlocks ? "split" : "single"} ${prefix} before ${finalizer ? "finalizer" : "ordinary"} success IPC`, async () => {
          let requests = 0;
          const retries: string[] = [];
          let successIPC = 0;
          const fixture = await codexOptions((request, options) => {
            requests++;
            return isolatedCodexInference(request, options, {
              createWorker: (data) => {
                workers++;
                const worker = new Worker(output, {
                  workerData: data,
                  stdout: true,
                  stderr: true,
                });
                worker.on("message", (value: string) => {
                  if (JSON.parse(value).kind === "success") successIPC++;
                });
                return worker;
              },
            });
          });
          const account = "fake-worker-private-account";
          const derived = "fake-worker-private-derived-account";
          const access = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: derived } })).toString("base64url")}.signature`;
          await fixture.store.write({
            access,
            refresh: "fake-private-refresh",
            accountId: account,
            expires: Date.now() + 3600000,
          });
          let error: unknown;
          try {
            await new DirectRunner({
              ...fixture.options,
              endpoints: workerEndpoints(fixture),
              registry: loadAgentRegistry(),
              policy: normalizeToolPolicy({ ignore: [] }),
            }).run({
              telemetry: { onRetry: (event) => retries.push(event.reason) },
              agent: "reviewer",
              model: "openai/gpt",
              cwd: root,
              prompt: "[]",
              maxTurns: 1,
              timeoutMs: WORKER_TASK_TIMEOUT_MS,
              cacheKey: `echo-unicode-${echo}-${splitBlocks ? "split" : "single"}-${prefix}-${finalizer ? "finalizer" : "ordinary"}`,
            });
          } catch (caught) {
            error = caught;
          }
          expect(error).toBeInstanceOf(RunFailure);
          expect(fatalRunCode(error)).toBe("policy");
          expect(retries).toEqual([]);
          expect(requests).toBe(finalizer ? 2 : 1);
          expect(successIPC).toBe(finalizer ? 1 : 0);
          const partial = (error as RunFailure).partial;
          const turns = finalizer ? 2 : 1;
          expect(partial.usage).toMatchObject({
            input: 0,
            cache_write: 0,
            cache_read: 20 * turns,
            output: 20 * turns,
            reasoning: 10 * turns,
            turns,
          });
          expect(partial.usageComplete).toBe(false);
          expect(Object.hasOwn(partial, "text")).toBe(false);
          expect(partial.tool_evidence).toHaveLength(finalizer ? 1 : 0);
          const outward = JSON.stringify(error) + String(error) + String((error as Error).cause);
          for (const secret of [account, derived, access, "fake-private-refresh", fixture.store.path]) {
            expect(outward).not.toContain(secret);
            expect(outward).not.toContain(
              Array.from(
                secret,
                (char) => `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
              ).join(""),
            );
          }
        }, 15000);

test("real Codex worker retries finalizer startup exceeding the legacy 1 s request timeout", async () => {
  let requests = 0;
  let successIPC = 0;
  const retries: string[] = [];
  const delayedWorker = join(sandbox, "delayed-worker.ts");
  // Delay inside the worker so isolation and request cancellation are already active.
  await Bun.write(delayedWorker, `await Bun.sleep(1_200); await import(${JSON.stringify(output)});`);
  const fixture = await codexOptions((request, options) => {
    requests++;
    return isolatedCodexInference(request, options, {
      createWorker: (data) => {
        workers++;
        const worker = new Worker(requests === 2 ? delayedWorker : output, {
          workerData: data,
          stdout: true,
          stderr: true,
        });
        worker.on("message", (value: string) => {
          if (JSON.parse(value).kind === "success") successIPC++;
        });
        return worker;
      },
    });
  });
  const derived = "fake-worker-private-derived-account";
  await fixture.store.write({
    access: `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: derived } })).toString("base64url")}.signature`,
    refresh: "fake-private-refresh",
    accountId: "fake-worker-private-account",
    expires: Date.now() + 3600000,
  });
  expect(fixture.options.endpoints.sub?.request_timeout_ms).toBe(1_000);
  let error: unknown;
  try {
    await new DirectRunner({
      ...fixture.options,
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
    }).run({
      telemetry: { onRetry: (event) => retries.push(event.reason) },
      agent: "reviewer",
      model: "openai/gpt",
      cwd: root,
      prompt: "[]",
      maxTurns: 1,
      timeoutMs: WORKER_TASK_TIMEOUT_MS,
      cacheKey: "echo-unicode-access-single-fenced-finalizer",
    });
  } catch (caught) {
    error = caught;
  }
  expect(retries).toEqual(["request timeout"]);
  expect(requests).toBe(3);
  expect(error).toBeInstanceOf(RunFailure);
  expect(fatalRunCode(error)).toBe("policy");
  expect(successIPC).toBe(1);
  expect((error as RunFailure).partial.usage?.turns).toBe(2);
}, 15000);

test("synthetic gate native seam explicitly rejects OAuth and real egress", async () => {
  const { nativeCodexFetch } = await import("../fixtures/codex-gate-native.ts");
  for (const url of [
    "https://auth.openai.com/oauth/token",
    "https://auth.openai.com/authorize",
    "https://api.openai.com/v1/responses",
    "https://example.com/responses",
  ]) {
    await expect(nativeCodexFetch(url, { method: "POST" })).rejects.toThrow("real egress/OAuth forbidden");
  }
});

for (const variant of [
  "complete",
  "omitted-cache-write",
  "truncated",
  "provider-error",
  "metadata",
  "unknown-event",
] as const)
  test(`synthetic gate production worker + pinned SDK ${variant}`, async () => {
    const truncated = variant === "truncated";
    const measuredCacheWrite = variant === "complete";
    const providerError = variant === "provider-error";
    const poison = "SECRET provider code /private/account";
    const ipc: string[] = [];
    const built = await Bun.build({
      root,
      entrypoints: [join(root, "src/runner/codex-transport-worker.ts")],
      outdir: sandbox,
      naming: `gate-${truncated}.js`,
      target: "bun",
      plugins: [
        {
          name: "offline-gate-native",
          setup(builder) {
            builder.onResolve({ filter: /codex-sdk[.]ts$/ }, () => ({
              path: join(root, "test/fixtures/codex-gate-native.ts"),
            }));
          },
        },
      ],
    });
    expect(built.success).toBe(true);
    let dispatches = 0;
    const retries: string[] = [];
    let oauthAttempts = 0;
    const fixture = await codexOptions((request, options) => {
      dispatches++;
      expect(request.model).toBe("gpt-5.6-luna");
      expect(request.tools).toEqual([]);
      expect(request.reasoningEffort).toBeUndefined();
      expect(request.toolChoice).toBe("auto");
      expect(request.instructions).toContain(loadAgentRegistry().gate.prompt);
      return isolatedCodexInference(request, options, {
        createWorker: (data) => {
          const worker = new Worker(join(sandbox, `gate-${truncated}.js`), {
            workerData: {
              ...data,
              truncated,
              measuredCacheWrite,
              providerError,
              metadata: variant === "metadata",
              unknownEvent: variant === "unknown-event",
            },
            stdout: true,
            stderr: true,
          });
          worker.on("message", (value: string) => ipc.push(value));
          return worker;
        },
      });
    });
    await fixture.store.write({
      access: `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-gate-account" } })).toString("base64url")}.signature`,
      refresh: "synthetic-gate-refresh",
      accountId: "synthetic-gate-account",
      expires: Date.now() + 3600000,
    });
    const endpoint = fixture.options.endpoints.sub;
    if (endpoint?.transport !== "openai-codex") throw new Error("invalid fixture");
    const runner = new DirectRunner({
      ...fixture.options,
      codexOAuth: async () => {
        oauthAttempts++;
        throw new Error("OAuth forbidden in synthetic gate control");
      },
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
      models: [["openai/gpt-5.6-luna", "sub"]],
      endpoints: {
        sub: {
          ...workerEndpoints(fixture).sub,
          model_map: { "openai/gpt-5.6-luna": "gpt-5.6-luna" },
        },
      },
    });
    let result: Awaited<ReturnType<DirectRunner["run"]>> | undefined;
    let failure: unknown;
    try {
      result = await runner.run({
        telemetry: { onRetry: (event) => retries.push(event.reason) },
        agent: "gate",
        model: "openai/gpt-5.6-luna",
        cwd: root,
        prompt: "synthetic gate input",
        maxTurns: 1,
        timeoutMs: WORKER_TASK_TIMEOUT_MS,
      });
    } catch (error) {
      failure = error;
    }
    expect(retries).toEqual([]);
    expect(dispatches).toBe(1);
    expect(oauthAttempts).toBe(0);
    expect(ipc.join("")).not.toContain(poison);
    if (truncated || providerError || variant === "unknown-event") {
      expect(result).toBeUndefined();
      expect(fatalRunCode(failure)).toBe("policy");
      expect(safeRunFailure(failure)).toEqual({
        fatal_code: "policy",
        transport_code: "protocol",
        protocol_origin:
          variant === "unknown-event"
            ? "sse-event-type"
            : providerError
              ? "sse-provider-error"
              : "sse-framing",
        ...(variant === "unknown-event" ? { protocol_event: "other" } : {}),
      });
      expect(failure).toBeInstanceOf(RunFailure);
      const partial = (failure as RunFailure).partial;
      expect(Object.hasOwn(partial, "text")).toBe(false);
      expect(partial.usage).toMatchObject({ input: 0, cache_read: 0, output: 0, reasoning: 0, turns: 0 });
      expect(partial.usageComplete).toBe(false);
    } else {
      expect(failure).toBeUndefined();
      expect(JSON.parse(result?.text ?? "null")).toEqual([
        { path: "src/example.ts", treatment: "full", reason: "inspect logic" },
      ]);
      expect(result?.tool_evidence).toEqual([]);
      expect(result?.finalized_after_cap).not.toBe(true);
      expect(result?.usage).toMatchObject({
        input: measuredCacheWrite ? 80 : 0,
        cache_read: 20,
        cache_write: 0,
        output: 20,
        reasoning: 10,
        turns: 1,
      });
      expect(result?.usageComplete).toBe(measuredCacheWrite);
    }
  }, 15000);

test("production worker classifies bootstrap and poisoned SDK events without native dispatch", async () => {
  const built = await Bun.build({
    root,
    entrypoints: [join(root, "src/runner/codex-transport-worker.ts")],
    outdir: sandbox,
    naming: "origin-worker.js",
    target: "bun",
    plugins: [
      {
        name: "offline-sdk-event",
        setup(builder) {
          builder.onResolve({ filter: /codex-sdk[.]ts$/ }, () => ({
            path: "native",
            namespace: "origin-fixture",
          }));
          builder.onResolve({ filter: /^@mariozechner[/]pi-ai[/]openai-codex-responses$/ }, () => ({
            path: "sdk",
            namespace: "origin-fixture",
          }));
          builder.onLoad({ filter: /.*/, namespace: "origin-fixture" }, ({ path }) => ({
            loader: "ts",
            contents:
              path === "native"
                ? `export const nativeCodexFetch = () => { throw new Error("real egress/OAuth forbidden"); };`
                : `export async function* streamOpenAICodexResponses() { yield { type: "error", protocolOrigin: "usage-validation", error: { message: "SECRET BODY /private/account headers", stack: "SECRET STACK" } }; }`,
          }));
        },
      },
    ],
  });
  expect(built.success).toBe(true);
  const accessToken = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-event-account" } })).toString("base64url")}.signature`;
  for (const bootstrap of [true, false]) {
    let failure: unknown;
    try {
      await isolatedCodexInference(
        {
          model: "gpt-5.6-luna",
          instructions: "synthetic",
          messages: [],
          tools: [],
          accessToken,
          sessionId: "synthetic",
          toolChoice: "auto",
        },
        { timeoutMs: 2000 },
        {
          createWorker: (data) =>
            new Worker(join(sandbox, "origin-worker.js"), {
              workerData: bootstrap ? { ...data, request: "invalid" } : data,
              stdout: true,
              stderr: true,
            }),
        },
      );
    } catch (error) {
      failure = error;
    }
    expect(safeRunFailure(failure)).toEqual({
      transport_code: "protocol",
      protocol_origin: bootstrap ? "worker-bootstrap" : "sdk-event",
    });
    expect(JSON.stringify(failure) + String(failure)).not.toMatch(/SECRET|private|synthetic-event-account/);
  }
}, 10000);

test("offline contract fixture builds once but starts a fresh worker for every request", () => {
  expect(builds).toBe(1);
  expect(workers).toBe(69);
});
