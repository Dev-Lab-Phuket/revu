import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import { INPUT_PACK_STABLE_BOUNDARY } from "../src/input/pack.ts";
import { isolatedCodexInference } from "../src/runner/codex-isolation.ts";
import { DirectRunner, type DirectRunnerOptions } from "../src/runner/direct.ts";
import {
  type ChatCompletionResult,
  OpenAICompatibleAbortError,
  OpenAICompatibleHttpError,
  OpenAICompatibleNetworkError,
} from "../src/runner/openai-compatible.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { MAX_FIX_FILE_BYTES, RunFailure, type WriteScope } from "../src/runner/runner.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import { codexOptions, nativeAnswer } from "./runner-contract/codex-fixture.ts";
import { fakeServer } from "./runner-contract/fake-server.ts";

const reply = (content = "ok") =>
  Response.json({
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 10,
      prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens: 2,
      completion_tokens_details: { reasoning_tokens: 1 },
    },
  });
const answer = (content = "ok", tool_calls?: ChatCompletionResult["tool_calls"]): ChatCompletionResult => ({
  content,
  finish_reason: "stop",
  usage: { prompt_tokens: 10, cached_tokens: 3, completion_tokens: 2, reasoning_tokens: 1 },
  ...(tool_calls ? { tool_calls } : {}),
});
const readCall = [
  { id: "read", function: { name: "read_file", arguments: JSON.stringify({ path: "package.json" }) } },
];

function runner(baseUrl: string) {
  return direct({
    endpoints: {
      local: {
        transport: "openai-compatible",
        base_url: baseUrl,
        request_timeout_ms: 1_000,
        prompt_cache_key: true,
        reasoning_effort: true,
        provider_routing: true,
        provider_pin: { "openai/gpt": ["one"] },
      },
    },
  });
}

function direct(overrides: Partial<DirectRunnerOptions> = {}) {
  return new DirectRunner({
    endpoints: {
      local: {
        transport: "openai-compatible",
        base_url: "http://127.0.0.1:1",
        request_timeout_ms: 1_000,
        prompt_cache_key: false,
        reasoning_effort: false,
        provider_routing: false,
      },
    },
    models: [["openai/gpt", "local"]],
    registry: loadAgentRegistry(),
    policy: normalizeToolPolicy({ ignore: [] }),
    ...overrides,
  });
}

test("gateway billing partitions cache signatures while default metered signatures stay compatible", async () => {
  for (const transport of ["openai-compatible", "anthropic"] as const) {
    const endpoint = ConfigSchema.parse({
      engine: {
        direct: {
          endpoints: {
            local: {
              transport,
              base_url: "http://127.0.0.1:1",
              ...(transport === "anthropic" ? { max_tokens: 4096 } : {}),
            },
          },
        },
      },
    }).engine.direct?.endpoints.local;
    if (!endpoint) throw new Error("missing fixture endpoint");
    const metered = await direct({ endpoints: { local: endpoint } }).signature("openai/gpt", "reviewer");
    const { billing: _billing, ...legacy } = endpoint as Exclude<
      typeof endpoint,
      { transport: "openai-codex" }
    >;
    const implicit = await direct({ endpoints: { local: legacy } }).signature("openai/gpt", "reviewer");
    const subscription = await direct({
      endpoints: { local: { ...legacy, billing: "subscription" } },
    }).signature("openai/gpt", "reviewer");
    expect(metered).not.toBeNull();
    expect(implicit).toBe(metered);
    expect(subscription).not.toBe(metered);
  }
});

test("gateway subscription billing preserves unknown usage and exact model mapping", async () => {
  const mapped: string[] = [];
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: {
          gateway: {
            transport: "openai-compatible",
            billing: "subscription",
            base_url: "http://localhost:20128/v1",
            model_map: { "openai/gpt": "gateway-model" },
          },
        },
        models: { "openai/gpt": "gateway" },
      },
    },
  });
  const run = new DirectRunner({
    endpoints: config.engine.direct?.endpoints ?? {},
    models: [["openai/gpt", "gateway"]],
    registry: loadAgentRegistry(),
    policy: normalizeToolPolicy({ ignore: [] }),
    request: async (_endpoint, body) => {
      mapped.push(body.model as string);
      return { content: "ok", finish_reason: "stop", cost_reported: 99 };
    },
  });
  const result = await run.run(options);
  expect(mapped).toEqual(["gateway-model"]);
  expect(result.billing).toBe("subscription");
  expect(result.usageComplete).toBe(false);
  expect(result.usage.input).toBe(0);
  expect(result.usage.turns).toBe(1);
  expect(result.cost_reported).toBe(99);
});

test("local transport refusals omit effective effort", async () => {
  for (const transport of ["openai-compatible", "anthropic"] as const) {
    for (const base_url of ["https://example.invalid", "http://example.invalid"]) {
      const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
      try {
        const failed = await failure(
          direct({
            endpoints: {
              local:
                transport === "anthropic"
                  ? {
                      transport,
                      base_url,
                      request_timeout_ms: 1000,
                      max_tokens: 4096,
                      thinking: true,
                      thinking_budgets: { low: 1024, medium: 2048, high: 3072 },
                    }
                  : {
                      transport,
                      base_url,
                      request_timeout_ms: 1000,
                      reasoning_effort: true,
                      prompt_cache_key: false,
                      provider_routing: false,
                    },
            },
          }).run({ ...options, variant: "high" }),
        );
        expect(fetch).not.toHaveBeenCalled();
        expect(failed.partial.effective_effort).toBeUndefined();
      } finally {
        fetch.mockRestore();
      }
    }
  }
});

test("real transport dispatch failures retain effort", async () => {
  for (const transport of ["openai-compatible", "anthropic"] as const) {
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response("refused", { status: 400 }));
    try {
      const failed = await failure(
        direct({
          endpoints: {
            local:
              transport === "anthropic"
                ? {
                    transport,
                    base_url: "http://127.0.0.1:1",
                    request_timeout_ms: 1000,
                    max_tokens: 4096,
                    thinking: true,
                    thinking_budgets: { low: 1024, medium: 2048, high: 3072 },
                  }
                : {
                    transport,
                    base_url: "http://127.0.0.1:1",
                    request_timeout_ms: 1000,
                    reasoning_effort: true,
                    prompt_cache_key: false,
                    provider_routing: false,
                  },
          },
        }).run({ ...options, variant: "high" }),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(failed.partial.effective_effort).toBe("high");
    } finally {
      fetch.mockRestore();
    }
  }
});

test("Codex effective effort matches the dispatched request", async () => {
  for (const enabled of [true, false]) {
    let effort: unknown;
    const fixture = await codexOptions(async (request, transport) => {
      transport?.onDispatch?.();
      effort = request.reasoningEffort;
      return nativeAnswer();
    });
    const endpoint = fixture.options.endpoints.sub;
    if (endpoint?.transport !== "openai-codex") throw new Error("fixture endpoint");
    endpoint.reasoning_effort = enabled;
    const result = await direct(fixture.options).run({ ...options, variant: "high" });
    expect(effort).toBe(enabled ? "high" : undefined);
    expect(result.effective_effort).toBe(enabled ? "high" : undefined);
    expect(result.variant_ignored === true).toBe(!enabled);
  }
});

test("Codex encoding refusal omits effective effort", async () => {
  let created = false;
  const fixture = await codexOptions(async (request, transport) =>
    isolatedCodexInference({ ...request, sessionId: "" }, transport, {
      createWorker() {
        created = true;
        throw new Error("unexpected worker");
      },
    }),
  );
  const failed = await failure(direct(fixture.options).run({ ...options, variant: "high" }));
  expect(created).toBe(false);
  expect(failed.partial.steps).toBe(0);
  expect(failed.partial.effective_effort).toBeUndefined();
});

test("Codex dispatch failure retains effort but admission refusal does not", async () => {
  let wire: unknown;
  const fixture = await codexOptions(async (request, transport) => {
    transport?.onDispatch?.();
    wire = request.reasoningEffort;
    throw new Error("injected protocol failure");
  });
  const failed = await failure(direct(fixture.options).run({ ...options, variant: "high" }));
  expect(wire).toBe("high");
  expect(failed.partial.steps).toBe(0);
  expect(failed.partial.effective_effort).toBe("high");
  wire = undefined;
  const refused = await failure(
    direct({ ...fixture.options, context: { kind: "hosted" } }).run({ ...options, variant: "high" }),
  );
  expect(wire).toBeUndefined();
  expect(refused.partial.effective_effort).toBeUndefined();
});

test("first dispatched request failure retains effort without completed steps", async () => {
  let wire: unknown;
  const runner = direct({
    endpoints: {
      local: {
        transport: "openai-compatible",
        base_url: "https://example.invalid",
        request_timeout_ms: 1000,
        prompt_cache_key: false,
        provider_routing: false,
        reasoning_effort: true,
      },
    },
    request: async (_endpoint, body, _signal, onDispatch) => {
      onDispatch?.();
      wire = body.reasoning_effort;
      throw new Error("injected protocol failure");
    },
  });
  const failed = await failure(runner.run({ ...options, variant: "high" }));
  expect(wire).toBe("high");
  expect(failed.partial.steps).toBe(0);
  expect(failed.partial.effective_effort).toBe("high");
  wire = undefined;
  const refused = await failure(runner.run({ ...options, agent: "missing", variant: "high" }));
  expect(wire).toBeUndefined();
  expect(refused.partial.effective_effort).toBeUndefined();
});

test("reports effective wire effort and ignored effort offline", async () => {
  for (const enabled of [true, false]) {
    let wire: unknown;
    const result = await direct({
      endpoints: {
        local: {
          transport: "openai-compatible",
          base_url: "https://example.invalid",
          request_timeout_ms: 1000,
          prompt_cache_key: false,
          provider_routing: false,
          reasoning_effort: enabled,
        },
      },
      request: async (_endpoint, body, _signal, onDispatch) => {
        onDispatch?.();
        wire = body.reasoning_effort;
        return answer("[]");
      },
    }).run({ ...options, variant: "high" });
    expect(wire).toBe(enabled ? "high" : undefined);
    expect(result.effective_effort).toBe(enabled ? "high" : undefined);
    expect(result.variant_ignored === true).toBe(!enabled);
  }
});

const options = { agent: "reviewer", model: "openai/gpt", prompt: "review", cwd: process.cwd() } as const;

async function failure(promise: Promise<unknown>): Promise<RunFailure> {
  try {
    await promise;
    throw new Error("expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(RunFailure);
    return error as RunFailure;
  }
}

function bodyDigest(body: unknown) {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

describe("DirectRunner", () => {
  // Reviewer import/manifest guidance intentionally changes registry/request digests, not tools or transport framing.
  test("locks API signatures for the equivalence-aware registry", async () => {
    expect(await direct().signature("openai/gpt", "reviewer")).toBe(
      "f02dff0d53a28e029ff1486024cb1a63743bd066d6fae7e58f62fd28a96bd4c5",
    );
    expect(
      await direct({
        endpoints: {
          local: {
            transport: "anthropic",
            base_url: "http://127.0.0.1:1",
            request_timeout_ms: 1000,
            max_tokens: 4096,
            thinking: false,
            thinking_budgets: { low: 1024, medium: 2048, high: 3072 },
          },
        },
      }).signature("openai/gpt", "reviewer"),
    ).toBe("ddf33ed368e5128a224e7ed417664dcc2754e1f0988254a57cadd35cb0dc5942");
  });
  test("Codex resolution/check/signature branch before API assumptions without credential access", async () => {
    const endpoint = {
      transport: "openai-codex" as const,
      auth_file: "/private/fake/a.json",
      request_timeout_ms: 300000,
      max_concurrency: 2,
      reasoning_effort: false,
      model_map: { "openai/gpt": "gpt-5.1-codex-max" },
    };
    const make = (extra = {}) =>
      direct({ endpoints: { local: { ...endpoint, ...extra } }, context: { kind: "owner-local" } });
    expect((await make().check()).ok).toBe(true);
    const signature = await make().signature("openai/gpt", "reviewer");
    expect(signature).toBeString();
    expect(signature).not.toBe(await direct().signature("openai/gpt", "reviewer"));
    expect(signature).toBe(
      await make({
        auth_file: "/private/fake/b.json",
        max_concurrency: 32,
        request_timeout_ms: 1000,
      }).signature("openai/gpt", "reviewer"),
    );
    expect(signature).not.toBe(await make({ reasoning_effort: true }).signature("openai/gpt", "reviewer"));
    expect(signature).not.toBe(
      await make({ model_map: { "openai/gpt": "gpt-5.2-codex" } }).signature("openai/gpt", "reviewer"),
    );
    expect((await make({ model_map: { "openai/gpt": "unknown" } }).check()).detail).toContain(
      "pinned catalog",
    );
    const hosted = direct({ endpoints: { local: endpoint }, context: { kind: "hosted" } });
    expect((await hosted.check()).ok).toBe(false);
    expect(await hosted.signature("openai/gpt", "reviewer")).toBeNull();
    expect((await failure(hosted.run(options))).message).toContain("owner-local");
    expect((await failure(make({ model_map: { "openai/gpt": "unknown" } }).run(options))).message).toContain(
      "pinned catalog",
    );
    let apiCalls = 0;
    const fixture = await codexOptions(async () => nativeAnswer());
    await fixture.store.logout();
    const sub = fixture.options.endpoints.sub;
    if (sub?.transport !== "openai-codex") throw new Error("expected Codex fixture endpoint");
    const unavailable = direct({
      ...fixture.options,
      endpoints: { sub: { ...sub, reasoning_effort: false } },
      request: async () => {
        apiCalls++;
        return answer();
      },
    });
    expect((await failure(unavailable.run({ ...options, variant: "high" }))).partial.variant_ignored).toBe(
      true,
    );
    expect(apiCalls).toBe(0);
  });
  test("schema default is accepted but production routes refuse the unlocked checker store", async () => {
    const config = ConfigSchema.parse({
      engine: { direct: { endpoints: { local: { transport: "openai-codex" } } } },
    });
    const endpoints = config.engine.direct?.endpoints;
    const local = endpoints?.local;
    if (local?.transport !== "openai-codex") throw new Error("expected Codex endpoint");
    expect(local.auth_file).toBe("~/.config/revu/auth/openai-codex.json");
    let apiCalls = 0;
    const make = (auth_file?: string) =>
      direct({
        endpoints: { local: auth_file ? { ...local, auth_file } : local },
        models: [["openai/**", "local"]],
        requiredModels: ["openai/gpt-5.2-codex"],
        context: { kind: "owner-local" },
        request: async () => {
          apiCalls++;
          return answer();
        },
      });
    for (const authFile of [undefined, "~/.config/revu/AUTH/../auth/openai-codex.json", "relative.json"]) {
      const check = await make(authFile).check();
      expect(check.ok).toBe(false);
      expect(check.detail).toContain("auth_file");
      expect(await make(authFile).signature("openai/gpt-5.2-codex", "reviewer")).toBeNull();
      const failed = await failure(make(authFile).run({ ...options, model: "openai/gpt-5.2-codex" }));
      expect(failed.message).toContain("auth_file");
      expect(failed.partial.steps).toBe(0);
    }
    expect((await make().check()).detail).toContain("auth-owner/openai-codex.json");
    expect((await make("~/.config/revu/auth-owner/openai-codex.json").check()).ok).toBe(true);
    expect(apiCalls).toBe(0);
  });
  test("uses registry prompt, stable tool surface, capability fields, and truthful usage", async () => {
    let request: Record<string, unknown> | undefined;
    const server = fakeServer(async (value) => {
      request = (await value.json()) as Record<string, unknown>;
      return reply();
    });
    try {
      const result = await runner(server.baseUrl).run({ ...options, cacheKey: "cache", variant: "medium" });
      expect(result).toMatchObject({
        text: "ok",
        steps: 1,
        usageComplete: true,
        usage: { input: 7, cache_read: 3, output: 1, reasoning: 1, turns: 1 },
        backend: "direct",
        endpoint: "local",
        cached_input_tokens: 3,
      });
      expect(request).toMatchObject({
        model: "openai/gpt",
        prompt_cache_key: "cache",
        reasoning_effort: "medium",
        provider: { order: ["one"], allow_fallbacks: false },
      });
      const messages = request?.messages as Array<{ role: string; content: string }>;
      expect(messages[0]?.content).toBe(loadAgentRegistry().reviewer.prompt);
      expect(request).toBeDefined();
      if (!request) throw new Error("missing captured request");
      expect(
        (request.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name),
      ).toEqual(["read_file", "read_signatures", "grep", "glob", "list", "git"]);
    } finally {
      server.stop();
    }
  });

  test("retries typed 429 exactly once and preserves a deterministic signature", async () => {
    let calls = 0;
    const retries: string[] = [];
    const server = fakeServer(() => {
      calls++;
      return calls === 1
        ? Response.json({ error: { message: "busy" } }, { status: 429, headers: { "retry-after": "0" } })
        : reply("after retry");
    });
    try {
      const output = await runner(server.baseUrl).run({
        ...options,
        agent: "verifier",
        telemetry: { onRetry: (event) => retries.push(event.reason) },
      });
      expect(output.text).toBe("after retry");
      expect(calls).toBe(2);
      expect(retries).toEqual(["http 429"]);
      expect(await runner(server.baseUrl).signature("openai/gpt", "verifier")).toBe(
        await runner(server.baseUrl).signature("openai/gpt", "verifier"),
      );
    } finally {
      server.stop();
    }
  });

  test("uses the endpoint host, not its base URL path, in signatures", async () => {
    const signature = (base_url: string) =>
      direct({
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url,
            request_timeout_ms: 1_000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
          },
        },
      }).signature("openai/gpt", "reviewer");

    expect(await signature("https://same.example/v1")).toBe(await signature("https://same.example/other"));
    expect(await signature("https://first.example/v1")).not.toBe(
      await signature("https://second.example/v1"),
    );
  });

  test("emits initial turn once after the first successful response", async () => {
    const events: unknown[] = [];
    let calls = 0;
    const result = await direct({
      request: async () => (++calls === 1 ? answer("", readCall) : answer("done")),
    }).run({
      ...options,
      telemetry: {
        onInitialTurn: (event) => {
          events.push(event);
          throw new Error("observer failed");
        },
      },
    });
    expect(result.text).toBe("done");
    expect(events).toEqual([{ agent: "reviewer", attempt: 1, turns: 1 }]);
  });

  test("emits heartbeat on request cadence and clears it after completion", async () => {
    let heartbeat: (() => void) | undefined;
    let now = 0;
    let start!: () => void;
    let finish!: (response: ChatCompletionResult) => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const events: unknown[] = [];
    const interval = spyOn(globalThis, "setInterval").mockImplementation(((
      callback: () => void,
      ms: number,
    ) => {
      expect(ms).toBe(15_000);
      heartbeat = callback;
      return { unref() {} } as ReturnType<typeof setInterval>;
    }) as typeof setInterval);
    const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => {
      heartbeat = undefined;
    });
    try {
      const run = direct({
        now: () => now,
        request: async () => {
          start();
          return await new Promise<ChatCompletionResult>((resolve) => {
            finish = resolve;
          });
        },
      }).run({
        ...options,
        telemetry: {
          onHeartbeat: (event) => {
            events.push(event);
            throw new Error("observer failed");
          },
        },
      });
      await started;
      now = 15_000;
      heartbeat?.();
      now = 30_000;
      heartbeat?.();
      finish(answer());
      await expect(run).resolves.toMatchObject({ text: "ok" });
      expect(events).toEqual([
        { agent: "reviewer", attempt: 1, elapsed_ms: 15_000 },
        { agent: "reviewer", attempt: 1, elapsed_ms: 30_000 },
      ]);
      expect(clear).toHaveBeenCalledTimes(1);
      expect(heartbeat).toBeUndefined();
    } finally {
      interval.mockRestore();
      clear.mockRestore();
    }
  });

  test("stops heartbeat during retry backoff and starts a new request cadence", async () => {
    const callbacks = new Map<ReturnType<typeof setInterval>, () => void>();
    const events: unknown[] = [];
    let intervals = 0;
    let clears = 0;
    let now = 0;
    let secondStarted!: () => void;
    let finish!: (response: ChatCompletionResult) => void;
    const startedSecond = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
      intervals++;
      const timer = {} as ReturnType<typeof setInterval>;
      callbacks.set(timer, callback);
      return timer;
    }) as typeof setInterval);
    const clear = spyOn(globalThis, "clearInterval").mockImplementation((timer) => {
      clears++;
      callbacks.clear();
    });
    try {
      let calls = 0;
      const retried = direct({
        now: () => now,
        request: async () => {
          if (++calls === 1) throw new OpenAICompatibleHttpError(429, "busy");
          secondStarted();
          return await new Promise<ChatCompletionResult>((resolve) => {
            finish = resolve;
          });
        },
        random: () => 0.5,
        sleep: async () => {
          now = 15_000;
          for (const callback of callbacks.values()) callback();
          expect(events).toEqual([]);
        },
      }).run({
        ...options,
        telemetry: {
          onHeartbeat: (event) => events.push(event),
          onRetry: () => {
            throw new Error("observer failed");
          },
        },
      });
      await startedSecond;
      now = 30_000;
      for (const callback of callbacks.values()) callback();
      finish(answer("done"));
      await expect(retried).resolves.toMatchObject({ text: "done" });
      expect(events).toEqual([{ agent: "reviewer", attempt: 1, elapsed_ms: 15_000 }]);
      await failure(
        direct({
          request: async () => {
            throw new OpenAICompatibleHttpError(400, "bad");
          },
        }).run(options),
      );
      expect({ intervals, clears }).toEqual({ intervals: 3, clears: 3 });
    } finally {
      interval.mockRestore();
      clear.mockRestore();
    }
  });

  test("finalizes budget exhaustion after turn two with tool selection disabled", async () => {
    const bodies: Record<string, unknown>[] = [];
    let calls = 0;
    const result = await direct({
      request: async (_endpoint, body) => {
        bodies.push(body);
        return ++calls === 1 ? answer("", readCall) : answer("final");
      },
    }).run({ ...options, toolBudget: 0 });
    expect(result).toMatchObject({ text: "final", steps: 2, finalized_after_cap: true });
    expect(bodies[1]).toMatchObject({ tool_choice: "none" });
    expect(bodies[1]?.tools).toEqual(bodies[0]?.tools);
  });

  test("natural text at cap succeeds while a tool call at cap finalizes", async () => {
    const natural = await direct({ request: async () => answer("done") }).run({ ...options, maxTurns: 1 });
    let calls = 0;
    const capped = await direct({
      request: async () => (++calls === 1 ? answer("", readCall) : answer("final")),
    }).run({ ...options, maxTurns: 1, toolBudget: 0 });
    expect(natural).toMatchObject({ text: "done", steps: 1 });
    expect(natural.finalized_after_cap).toBeUndefined();
    expect(capped).toMatchObject({ text: "final", steps: 2, finalized_after_cap: true });
  });

  test.each([
    [10_000, 100_000, false],
    [10_000, 300_001, true],
    [290_000, 340_000, false],
  ])("cap at %i ms with finalizer reply at %i ms", async (capAt, replyAt, timesOut) => {
    let now = 0;
    let finalizing = false;
    const schedule = globalThis.setTimeout;
    // Advance the injected clock when the finalizer's actual deadline timer fires.
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (finalizing && typeof ms === "number" && ms <= replyAt - capAt) {
        return schedule(() => {
          now = capAt + ms;
          (callback as (...args: unknown[]) => void)(...args);
        }, 1);
      }
      return schedule(callback, ms, ...args);
    }) as typeof setTimeout);
    const server = fakeServer(async () => {
      if (!finalizing) {
        now = capAt;
        finalizing = true;
        return Response.json({
          choices: [{ message: { content: "", tool_calls: readCall }, finish_reason: "tool_calls" }],
          usage: {
            prompt_tokens: 10,
            prompt_tokens_details: { cached_tokens: 0 },
            completion_tokens: 2,
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        });
      }
      await new Promise((resolve) => schedule(resolve, 20));
      now = replyAt;
      return reply("final");
    });
    try {
      const pending = direct({
        now: () => now,
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: server.baseUrl,
            request_timeout_ms: 300_000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
          },
        },
      }).run({ ...options, timeoutMs: 300_000, maxTurns: 1 });
      if (timesOut) {
        const error = await failure(pending);
        expect(error.message).toBe("direct runner timed out");
        expect(error.partial).toMatchObject({
          finalized_after_cap: true,
          timed_out: true,
          usageComplete: false,
        });
      } else {
        const result = await pending;
        expect(result).toMatchObject({ text: "final", finalized_after_cap: true, usageComplete: true });
        expect(result.timed_out).toBeUndefined();
      }
    } finally {
      timer.mockRestore();
      server.stop();
    }
  });

  test("deadline-aborted main request marks usage incomplete", async () => {
    let now = 0;
    const error = await failure(
      direct({
        now: () => now,
        request: async (_endpoint, _body, signal) => {
          now = 300_000;
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new OpenAICompatibleNetworkError()), {
              once: true,
            });
          });
          return answer();
        },
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: "http://127.0.0.1:1",
            request_timeout_ms: 1,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
          },
        },
      }).run({ ...options, timeoutMs: 300_000, finalizeOnLimit: false }),
    );
    expect(error.partial).toMatchObject({ timed_out: true, usageComplete: false });
  });

  test("timeout starts a fresh finalizer deadline", async () => {
    let now = 0;
    let calls = 0;
    const result = await direct({
      now: () => now,
      request: async (_endpoint, body) => {
        calls++;
        if (calls === 1) {
          now = 300_000;
          return answer("", readCall);
        }
        expect(body).toMatchObject({ tool_choice: "none" });
        return answer("final");
      },
    }).run({ ...options, timeoutMs: 300_000, toolBudget: 100 });
    expect(result).toMatchObject({ text: "final", timed_out: true, steps: 2 });
    expect(result.finalized_after_cap).toBeUndefined();
  });

  test("preserves initial cap and timeout flags when the finalizer times out", async () => {
    let now = 0;
    let calls = 0;
    const error = await failure(
      direct({
        now: () => now,
        random: () => 0,
        request: async () => {
          if (++calls === 1) return answer("", readCall);
          now = 300_000;
          throw new OpenAICompatibleNetworkError();
        },
      }).run({ ...options, maxTurns: 1 }),
    );
    expect(error.partial).toMatchObject({ finalized_after_cap: true, timed_out: true });
  });

  test("preserves initial timeout without a cap when the finalizer times out", async () => {
    let now = 0;
    let calls = 0;
    const error = await failure(
      direct({
        now: () => now,
        random: () => 0,
        request: async () => {
          if (++calls === 1) {
            now = 1;
            return answer("", readCall);
          }
          now = 60_001;
          throw new OpenAICompatibleNetworkError();
        },
      }).run({ ...options, timeoutMs: 1 }),
    );
    expect(error.partial).toMatchObject({ timed_out: true });
    expect(error.partial.finalized_after_cap).toBeUndefined();
  });

  test("finalizeOnLimit false reports truthful cap and timeout partials", async () => {
    const cap = await failure(
      direct({ request: async () => answer("", readCall) }).run({
        ...options,
        maxTurns: 1,
        toolBudget: 0,
        finalizeOnLimit: false,
      }),
    );
    const timeout = await failure(
      direct({ now: () => 1, request: async () => answer() }).run({
        ...options,
        timeoutMs: 0,
        finalizeOnLimit: false,
      }),
    );
    expect(cap.partial.finalized_after_cap).toBeUndefined();
    expect(cap.partial.timed_out).toBeUndefined();
    expect(timeout.partial).toMatchObject({ timed_out: true });
    expect(timeout.partial.finalized_after_cap).toBeUndefined();
  });

  test("rejects an empty finalizer response", async () => {
    let calls = 0;
    const error = await failure(
      direct({ request: async () => (++calls === 1 ? answer("", readCall) : answer("")) }).run({
        ...options,
        toolBudget: 0,
      }),
    );
    expect(error.message).toBe("direct runner failed");
    expect(error.partial).toMatchObject({ finalized_after_cap: true });
  });

  test("never finalizes intentional request or backoff aborts", async () => {
    const requestAbort = new AbortController();
    let requested = 0;
    const first = await failure(
      direct({
        request: async () => {
          requested++;
          requestAbort.abort();
          throw new Error("aborted");
        },
      }).run({ ...options, signal: requestAbort.signal }),
    );
    const backoffAbort = new AbortController();
    let calls = 0;
    const second = await failure(
      direct({
        request: async () => {
          calls++;
          throw new OpenAICompatibleHttpError(429, "busy");
        },
        sleep: async () => {
          backoffAbort.abort();
          throw new Error("aborted");
        },
      }).run({ ...options, signal: backoffAbort.signal }),
    );
    expect(requested).toBe(1);
    expect(first.partial.timed_out).toBeUndefined();
    expect(second.partial.timed_out).toBeUndefined();
    expect(calls).toBe(1);
  });

  for (const transport of ["openai-compatible", "anthropic"] as const) {
    for (const scenario of ["network", "request timeout", 503, 429, 400] as const) {
      test(`${transport} disabled retries retain truthful usage for ${scenario}`, async () => {
        const cause =
          scenario === "network"
            ? new OpenAICompatibleNetworkError()
            : scenario === "request timeout"
              ? new OpenAICompatibleAbortError()
              : new OpenAICompatibleHttpError(scenario, "request failed");
        let requests = 0;
        let dispatches = 0;
        let requestSignalExpired = false;
        const retries: unknown[] = [];
        const sleeps: number[] = [];
        const request = async (
          ...[_endpoint, _body, signal, onDispatch]: Parameters<NonNullable<DirectRunnerOptions["request"]>>
        ): Promise<never> => {
          requests++;
          onDispatch?.();
          dispatches++;
          if (scenario === "request timeout") {
            if (!signal) throw new Error("missing request signal");
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", () => resolve(), { once: true });
            });
            requestSignalExpired = signal.aborted;
          }
          throw cause;
        };
        const failed = await failure(
          direct({
            endpoints: {
              local:
                transport === "anthropic"
                  ? {
                      transport,
                      base_url: "http://127.0.0.1:1",
                      request_timeout_ms: 10,
                      max_tokens: 8_000,
                      thinking: false,
                      thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
                    }
                  : {
                      transport,
                      base_url: "http://127.0.0.1:1",
                      request_timeout_ms: 10,
                      prompt_cache_key: false,
                      reasoning_effort: false,
                      provider_routing: false,
                    },
            },
            now: () => 0,
            request,
            anthropicRequest: request,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          }).run({
            ...options,
            timeoutMs: 60_000,
            transportRetries: false,
            telemetry: { onRetry: (event) => retries.push(event) },
          }),
        );
        expect(failed.cause).toBe(cause);
        expect(requests).toBe(1);
        expect(dispatches).toBe(1);
        expect(retries).toEqual([]);
        expect(sleeps).toEqual([]);
        expect(requestSignalExpired).toBe(scenario === "request timeout");
        expect(failed.partial.steps).toBe(0);
        expect(failed.partial.usage).toEqual({
          input: 0,
          cache_read: 0,
          cache_write: 0,
          output: 0,
          reasoning: 0,
          turns: 0,
        });
        expect(failed.partial.timed_out).toBeUndefined();
        expect(failed.partial.finalized_after_cap).toBeUndefined();
        expect(failed.partial.usageComplete).toBe(scenario === 429 || scenario === 400);
      });
    }
  }

  test("exhausts 5xx retries, does not retry 400, and never sleeps past Retry-After deadline", async () => {
    let fiveHundreds = 0;
    const exhausted = await failure(
      direct({
        request: async () => {
          fiveHundreds++;
          throw new OpenAICompatibleHttpError(500, "down");
        },
        random: () => 0,
      }).run(options),
    );
    let badRequests = 0;
    const badRequest = await failure(
      direct({
        request: async () => {
          badRequests++;
          throw new OpenAICompatibleHttpError(400, "bad");
        },
      }).run(options),
    );
    let slept = false;
    let retryCalls = 0;
    const retryAfter = await failure(
      direct({
        now: () => 0,
        request: async () =>
          ++retryCalls === 1
            ? Promise.reject(new OpenAICompatibleHttpError(429, "busy", "2"))
            : answer("final"),
        sleep: async () => {
          slept = true;
        },
      }).run({ ...options, timeoutMs: 1_000 }),
    );
    expect(fiveHundreds).toBe(4);
    expect(exhausted.partial.usageComplete).toBe(false);
    expect(badRequests).toBe(1);
    expect(badRequest.partial.usageComplete).toBe(true);
    expect(slept).toBe(false);
    expect(retryAfter.cause).toBeInstanceOf(OpenAICompatibleHttpError);
    expect(retryAfter.partial.timed_out).toBeUndefined();
  });

  test("uses injected jitter, latches non-429 retry usage, and retries do not consume turns", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await direct({
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      request: async () => {
        calls++;
        if (calls === 1) throw new OpenAICompatibleNetworkError();
        return answer("done");
      },
    }).run(options);
    expect(sleeps).toEqual([500]);
    expect(result).toMatchObject({ steps: 1, usageComplete: false });
  });

  test("rejects legacy maxSteps with maxTurns guidance", async () => {
    await expect(direct().run({ ...options, maxSteps: 1 })).rejects.toThrow(
      "maxSteps is not supported; use maxTurns instead",
    );
  });

  test("resolves ordered model and provider globs with exact model maps", async () => {
    const bodies: Record<string, unknown>[] = [];
    const output = await direct({
      endpoints: {
        first: {
          transport: "openai-compatible",
          base_url: "http://127.0.0.1:1/a",
          request_timeout_ms: 1_000,
          prompt_cache_key: false,
          reasoning_effort: false,
          provider_routing: true,
          model_map: { "openai/gpt-5": "mapped" },
          provider_pin: { "openai/*": ["first"], "openai/gpt-*": ["second"] },
        },
        second: {
          transport: "openai-compatible",
          base_url: "http://127.0.0.1:2",
          request_timeout_ms: 1_000,
          prompt_cache_key: false,
          reasoning_effort: false,
          provider_routing: false,
        },
      },
      models: [
        ["openai/*", "first"],
        ["*", "second"],
      ],
      request: async (_endpoint, body) => {
        bodies.push(body);
        return answer();
      },
    }).run({ ...options, model: "openai/gpt-5" });
    expect(output.endpoint).toBe("first");
    expect(bodies[0]).toMatchObject({
      model: "mapped",
      provider: { order: ["first"], allow_fallbacks: false },
    });
  });

  test("maps complete and incomplete usage and preserves result metadata", async () => {
    const complete = await direct({
      request: async () => ({
        content: "ok",
        finish_reason: "stop",
        provider: "reported",
        cost_reported: 1.25,
        usage: { prompt_tokens: 12, cached_tokens: 5, completion_tokens: 7, reasoning_tokens: 2 },
      }),
    }).run(options);
    const incomplete = await direct({
      request: async () => ({ content: "ok", finish_reason: "stop", usage: { prompt_tokens: 3 } }),
    }).run(options);
    expect(complete).toMatchObject({
      usage: { input: 7, cache_read: 5, output: 5, reasoning: 2, first_turn_cache_read: 5 },
      first_step_usage: { input: 7, cache_read: 5, output: 5, reasoning: 2, turns: 1 },
      cached_input_tokens: 5,
      provider: "reported",
      cost_reported: 1.25,
      endpoint: "local",
      application_prompt: { bytes: 6 },
    });
    expect(complete.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(incomplete).toMatchObject({
      usageComplete: false,
      usage: { input: 3, cache_read: 0, output: 0, reasoning: 0 },
    });
  });

  test("preserves provider across a tool continuation with blank provider", async () => {
    let turns = 0;
    const result = await direct({
      request: async () => {
        turns++;
        return turns === 1
          ? { ...answer("", readCall), provider: "earlier" }
          : { ...answer("done"), provider: "" };
      },
    }).run(options);
    expect(result.provider).toBe("earlier");
  });

  test("sums complete multi-turn reported costs and omits uncertain retry costs", async () => {
    let turns = 0;
    const summed = await direct({
      request: async () =>
        ++turns === 1
          ? { ...answer("", readCall), cost_reported: 0.25 }
          : { ...answer("done"), cost_reported: 0.75 },
    }).run(options);
    let retries = 0;
    const uncertain = await direct({
      request: async () => {
        if (++retries === 1) throw new OpenAICompatibleNetworkError();
        return { ...answer("done"), cost_reported: 1 };
      },
      random: () => 0,
    }).run(options);
    expect(summed.cost_reported).toBe(1);
    expect(uncertain.cost_reported).toBeUndefined();
  });

  test("gates cache keys and variants and preserves finalizer metadata", async () => {
    const bodies: Record<string, unknown>[] = [];
    let calls = 0;
    const result = await direct({
      endpoints: {
        local: {
          transport: "openai-compatible",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          prompt_cache_key: true,
          reasoning_effort: true,
          provider_routing: false,
        },
      },
      request: async (_endpoint, body) => {
        bodies.push(body);
        return ++calls === 1
          ? answer("", readCall)
          : { ...answer("final"), provider: "final-provider", cost_reported: 2 };
      },
    }).run({ ...options, cacheKey: "key", variant: "invalid", toolBudget: 0 });
    expect(bodies[0]?.prompt_cache_key).toBe("key");
    expect(bodies[0]?.reasoning_effort).toBeUndefined();
    expect(result).toMatchObject({
      finalized_after_cap: true,
      variant_ignored: true,
      provider: "final-provider",
      first_step_usage: { turns: 1 },
    });
    expect(result.cost_reported).toBeUndefined();
  });

  test("returns truthful unresolved partials, null signatures, and network-free key checks", async () => {
    const previous = process.env.DIRECT_TEST_MISSING;
    Reflect.deleteProperty(process.env, "DIRECT_TEST_MISSING");
    try {
      const unknown = await failure(direct().run({ ...options, model: "missing" }));
      const writes = await failure(direct().run({ ...options, agent: "fixer" }));
      const invalid = direct({ models: [["openai/*", "missing"]] });
      const missingKey = direct({
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: "https://example.test",
            request_timeout_ms: 1_000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
            api_key_env: "DIRECT_TEST_MISSING",
          },
        },
      });
      expect(unknown.partial).toMatchObject({
        backend: "direct",
        application_prompt: { bytes: 6 },
        sessionId: expect.any(String),
      });
      expect(writes.partial.backend).toBe("direct");
      expect(await invalid.signature("openai/gpt", "reviewer")).toBeNull();
      expect(await direct().signature("missing", "reviewer")).toBeNull();
      expect(await direct().signature("openai/gpt", "fixer")).toBeNull();
      expect(await missingKey.check()).toEqual({
        ok: false,
        detail: "missing direct API key environment variables: DIRECT_TEST_MISSING",
      });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "DIRECT_TEST_MISSING");
      else process.env.DIRECT_TEST_MISSING = previous;
    }
  });

  test("matches transport credential requirements for HTTPS and loopback HTTP", async () => {
    const previous = process.env.DIRECT_TEST_OPTIONAL;
    Reflect.deleteProperty(process.env, "DIRECT_TEST_OPTIONAL");
    try {
      const loopback = direct({
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: "http://127.0.0.1:1",
            request_timeout_ms: 1_000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
            api_key_env: "DIRECT_TEST_OPTIONAL",
          },
        },
      });
      const injected = direct({
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: "https://example.test",
            request_timeout_ms: 1_000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
          },
        },
      });
      expect(await loopback.check()).toEqual({ ok: true, detail: "direct configured" });
      expect(await injected.check()).toEqual({ ok: false, detail: "endpoint API key is required" });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "DIRECT_TEST_OPTIONAL");
      else process.env.DIRECT_TEST_OPTIONAL = previous;
    }
  });

  test("signature changes only with direct identity and excludes policy paths", async () => {
    const policy = normalizeToolPolicy({
      ignore: ["src/**"],
      gitnexus: { launcher: "/secret/launcher", cwd: "/secret/cwd", repo: "/secret/repo" },
    });
    const base = direct({ policy });
    const host = direct({
      endpoints: {
        local: {
          transport: "openai-compatible",
          base_url: "http://127.0.0.1:2/path?secret=yes",
          request_timeout_ms: 1_000,
          prompt_cache_key: false,
          reasoning_effort: false,
          provider_routing: false,
        },
      },
      policy,
    });
    const signature = await base.signature("openai/gpt", "reviewer");
    expect(signature).toBe(await base.signature("openai/gpt", "reviewer"));
    expect(signature).not.toBe(await host.signature("openai/gpt", "reviewer"));
    expect(signature).not.toContain("secret");
    expect(signature).not.toContain("/");
  });

  test("uses an effectively unlimited default tool budget", async () => {
    let calls = 0;
    const result = await direct({
      request: async () => (++calls === 1 ? answer("", readCall) : answer("done")),
    }).run(options);
    expect(result).toMatchObject({ text: "done", steps: 2 });
    expect(result.finalized_after_cap).toBeUndefined();
  });

  test("advertises exact tool contracts and runs two calls sequentially", async () => {
    const requests: Record<string, unknown>[] = [];
    let turn = 0;
    const output = await direct({
      request: async (_endpoint, body) => {
        requests.push(body);
        return ++turn === 1
          ? answer("", [
              {
                id: "one",
                function: { name: "read_file", arguments: JSON.stringify({ path: "package.json" }) },
              },
              {
                id: "two",
                function: { name: "read_signatures", arguments: JSON.stringify({ path: "package.json" }) },
              },
            ])
          : answer("exact text");
      },
    }).run(options);
    const tools = requests[0]?.tools as Array<{
      function: { name: string; description: string; parameters: Record<string, unknown> };
    }>;
    expect(tools.map((tool) => tool.function.name)).toEqual([
      "read_file",
      "read_signatures",
      "grep",
      "glob",
      "list",
      "git",
    ]);
    expect(tools[0]?.function).toMatchObject({
      description: "Read a repository file or line range.",
      parameters: { required: ["path"], additionalProperties: true },
    });
    const continuation = requests[1]?.messages as Array<{
      role: string;
      tool_call_id?: string;
      content?: string;
    }>;
    expect(
      continuation.filter((message) => message.role === "tool").map((message) => message.tool_call_id),
    ).toEqual(["one", "two"]);
    expect(output.text).toBe("exact text");
    expect(output.tool_evidence?.map((entry) => entry.status)).toEqual(["completed", "completed"]);
  });

  test("charges malformed and unknown calls, bounds excess calls, and redacts API keys", async () => {
    const sentinel = "direct-secret-sentinel";
    const previous = process.env.DIRECT_SENTINEL;
    process.env.DIRECT_SENTINEL = sentinel;
    try {
      const requests: Record<string, unknown>[] = [];
      let turn = 0;
      const calls = Array.from({ length: 33 }, (_, index) => ({
        id: String(index),
        function: {
          name: index === 0 ? "read_file" : "unknown",
          arguments: index === 0 ? "not-json" : JSON.stringify({ secret: sentinel }),
        },
      }));
      const result = await direct({
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: "http://127.0.0.1:1",
            request_timeout_ms: 1_000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
            api_key_env: "DIRECT_SENTINEL",
          },
        },
        request: async (_endpoint, body) => {
          requests.push(body);
          return ++turn === 1 ? answer("", calls) : answer("done");
        },
      }).run({ ...options, toolBudget: 40 });
      const continuation = JSON.stringify(requests[1]);
      expect(continuation).not.toContain(sentinel);
      expect(result.tool_evidence?.some((entry) => entry.name === "read" && entry.status === "error")).toBe(
        true,
      );
      expect(
        result.tool_evidence?.some((entry) => entry.name === "unknown" && entry.status === "error"),
      ).toBe(true);
      const messages = requests[1]?.messages as Array<{
        role: string;
        tool_call_id?: string;
        content?: string;
      }>;
      expect(messages.filter((message) => message.role === "tool")).toHaveLength(33);
      expect(continuation).toContain("tool call limit exceeded");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "DIRECT_SENTINEL");
      else process.env.DIRECT_SENTINEL = previous;
    }
  });

  test("expands GitNexus only for trusted policy and excludes write and gh tools", async () => {
    const withGitNexus: Record<string, unknown>[] = [];
    await direct({
      policy: normalizeToolPolicy({
        ignore: ["ignored/**"],
        gitnexus: { launcher: "/trusted/run.cjs", cwd: process.cwd(), repo: process.cwd() },
      }),
      request: async (_endpoint, body) => {
        withGitNexus.push(body);
        return answer();
      },
    }).run(options);
    expect(withGitNexus[0]).toBeDefined();
    if (!withGitNexus[0]) throw new Error("missing captured request");
    const names = (withGitNexus[0].tools as Array<{ function: { name: string } }>).map(
      (tool) => tool.function.name,
    );
    expect(names).toEqual([
      "read_file",
      "read_signatures",
      "grep",
      "glob",
      "list",
      "git",
      "gitnexus_impact",
      "gitnexus_context",
    ]);
    expect(names).not.toContain("write_file");
    expect(names).not.toContain("gh");
  });

  test("locks plain OpenAI-compatible request body bytes", async () => {
    const requests: Record<string, unknown>[] = [];
    await direct({
      request: async (_endpoint, body) => {
        requests.push(JSON.parse(JSON.stringify(body)) as Record<string, unknown>);
        return answer("done");
      },
    }).run({ ...options, prompt: "plain fixture" });
    const body = requests[0];
    expect(bodyDigest(body)).toBe("5fc20129144bd571d75be7bf1b5a4bfc507ebace4539f83398efad21a43ab4a4");
    expect(Object.keys(body ?? {})).toEqual(["model", "messages", "tools"]);
    expect(body).toMatchObject({
      model: "openai/gpt",
      messages: [
        { role: "system", content: loadAgentRegistry().reviewer.prompt },
        { role: "user", content: "plain fixture" },
      ],
    });
    expect(body).toBeDefined();
    if (!body) throw new Error("missing captured request");
    expect(
      (body.tools as Array<{ type: string; function: { name: string } }>).map((tool) => [
        tool.type,
        tool.function.name,
      ]),
    ).toEqual([
      ["function", "read_file"],
      ["function", "read_signatures"],
      ["function", "grep"],
      ["function", "glob"],
      ["function", "list"],
      ["function", "git"],
    ]);
  });

  test("locks continuation request body after two tool calls", async () => {
    const requests: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      request: async (_endpoint, body) => {
        requests.push(JSON.parse(JSON.stringify(body)) as Record<string, unknown>);
        return ++turn === 1
          ? answer("", [
              { id: "one", function: { name: "unknown", arguments: "{}" } },
              { id: "two", function: { name: "unknown", arguments: "{}" } },
            ])
          : answer("done");
      },
    }).run({ ...options, prompt: "continuation fixture" });
    const body = requests[1];
    expect(bodyDigest(body)).toBe("07f42f704a3fa802a80d7d354b4fb7c73a971614e14d033269c6744ab59848ee");
    expect(Object.keys(body ?? {})).toEqual(["model", "messages", "tools"]);
    expect(body?.messages).toEqual([
      { role: "system", content: loadAgentRegistry().reviewer.prompt },
      { role: "user", content: "continuation fixture" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "one", function: { name: "unknown", arguments: "{}" } },
          { id: "two", function: { name: "unknown", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "one", content: '{"ok":false,"error":"unknown tool"}' },
      { role: "tool", tool_call_id: "two", content: '{"ok":false,"error":"unknown tool"}' },
    ]);
  });

  test("locks finalizer request body and disables tools", async () => {
    const requests: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      request: async (_endpoint, body) => {
        requests.push(JSON.parse(JSON.stringify(body)) as Record<string, unknown>);
        return ++turn === 1
          ? answer("", [{ id: "limit", function: { name: "unknown", arguments: "{}" } }])
          : answer("final");
      },
    }).run({ ...options, prompt: "finalizer fixture", maxTurns: 1 });
    const body = requests[1];
    expect(bodyDigest(body)).toBe("9a05b28ee6bf8ada48cf58f22899dedd8f6c637a5d3d2d68188c4e945c974a12");
    expect(Object.keys(body ?? {})).toEqual(["model", "messages", "tools", "tool_choice"]);
    expect(body?.tool_choice).toBe("none");
    expect(body?.messages).toEqual([
      { role: "system", content: loadAgentRegistry().reviewer.prompt },
      { role: "user", content: "finalizer fixture" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "limit", function: { name: "unknown", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "limit", content: '{"ok":false,"error":"unknown tool"}' },
      { role: "user", content: loadAgentRegistry().reviewer.finalizer },
    ]);
  });

  test("locks capability request body fields together", async () => {
    let request: Record<string, unknown> | undefined;
    const server = fakeServer(async (value) => {
      request = (await value.json()) as Record<string, unknown>;
      return reply();
    });
    try {
      await runner(server.baseUrl).run({
        ...options,
        prompt: "capability fixture",
        cacheKey: "cache-key",
        variant: "high",
      });
    } finally {
      server.stop();
    }
    expect(bodyDigest(request)).toBe("cf45e9e0664c224fcdb69afd1c1370cc267237fc365c70ddc435cba1a8d0f28f");
    expect(Object.keys(request ?? {})).toEqual([
      "model",
      "messages",
      "tools",
      "prompt_cache_key",
      "reasoning_effort",
      "provider",
    ]);
    expect(request).toMatchObject({
      prompt_cache_key: "cache-key",
      reasoning_effort: "high",
      provider: { order: ["one"], allow_fallbacks: false },
    });
  });

  test("locks OpenAI-compatible DirectRunner signature bytes", async () => {
    expect(await direct().signature("openai/gpt", "reviewer")).toBe(
      "f02dff0d53a28e029ff1486024cb1a63743bd066d6fae7e58f62fd28a96bd4c5",
    );
  });

  test("renders native Anthropic cache, thinking, tool-result, and raw-thinking turns", async () => {
    const bodies: Record<string, unknown>[] = [];
    let turn = 0;
    const output = await direct({
      endpoints: {
        local: {
          transport: "anthropic",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          max_tokens: 8_000,
          thinking: true,
          thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
        },
      },
      models: [["anthropic/*", "local"]],
      anthropicRequest: async (_endpoint, body) => {
        bodies.push(body);
        return ++turn === 1
          ? {
              text: "",
              tool_calls: [
                { id: "one", name: "read_file", input: { path: "package.json" } },
                { id: "two", name: "unknown", input: {} },
              ],
              content: [
                { type: "thinking", thinking: "signed", signature: "sig" },
                { type: "redacted_thinking", data: "redacted" },
                { type: "tool_use", id: "one", name: "read_file", input: { path: "package.json" } },
                { type: "tool_use", id: "two", name: "unknown", input: {} },
              ],
              stop_reason: "tool_use",
              usage: { input: 10, cache_read: 3, cache_write: 2, output: 4, reasoning: 0 },
              usageComplete: true,
              provider: "anthropic",
            }
          : {
              text: "done",
              tool_calls: [],
              content: [{ type: "text", text: "done" }],
              stop_reason: "end_turn",
              usage: { input: 8, cache_read: 4, cache_write: 0, output: 2, reasoning: 0 },
              usageComplete: true,
              provider: "anthropic",
            };
      },
    }).run({
      ...options,
      model: "anthropic/claude",
      prompt: "stable<!-- revu:volatile -->volatile",
      variant: "medium",
    });
    const first = bodies[0];
    expect(first).toBeDefined();
    if (!first) throw new Error("missing Anthropic request");
    expect(first).toMatchObject({
      model: "claude",
      max_tokens: 8_000,
      thinking: { type: "enabled", budget_tokens: 2_048 },
    });
    expect((first.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({
      type: "ephemeral",
    });
    expect((first.messages as Array<Record<string, unknown>>)[0]?.content).toEqual([
      {
        type: "text",
        text: "stable<!-- revu:volatile -->",
        cache_control: { type: "ephemeral" },
      },
      { type: "text", text: "volatile" },
    ]);
    const continuation = bodies[1]?.messages as Array<Record<string, unknown>>;
    expect(continuation[2]?.content).toEqual([
      { type: "tool_result", tool_use_id: "one", content: expect.any(String) },
      { type: "tool_result", tool_use_id: "two", content: expect.any(String), is_error: true },
    ]);
    expect(continuation[1]?.content).toEqual([
      { type: "thinking", thinking: "signed", signature: "sig" },
      { type: "redacted_thinking", data: "redacted" },
      { type: "tool_use", id: "one", name: "read_file", input: { path: "package.json" } },
      { type: "tool_use", id: "two", name: "unknown", input: {} },
    ]);
    expect(output).toMatchObject({
      text: "done",
      provider: "anthropic",
      usage: { input: 18, cache_read: 7, cache_write: 2, output: 6, reasoning: 0 },
      first_step_usage: { cache_read: 3 },
    });
  });

  test("splits the first Anthropic stable boundary and preserves prompt bytes", async () => {
    const prompt = `first${INPUT_PACK_STABLE_BOUNDARY}middle${INPUT_PACK_STABLE_BOUNDARY}last`;
    let body: Record<string, unknown> | undefined;
    await direct({
      endpoints: {
        local: {
          transport: "anthropic",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          max_tokens: 8_000,
          thinking: false,
          thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
        },
      },
      models: [["anthropic/*", "local"]],
      now: () => 0,
      anthropicRequest: async (_endpoint, request) => {
        body = request;
        return {
          text: "done",
          tool_calls: [],
          content: [{ type: "text", text: "done" }],
          stop_reason: "end_turn",
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
          provider: "anthropic",
          usageComplete: true,
        };
      },
    }).run({ ...options, model: "anthropic/claude", prompt });
    expect(body).toBeDefined();
    if (!body) throw new Error("missing captured request");
    const blocks = (
      body.messages as Array<{
        content: Array<{ type: string; text: string; cache_control?: { type: string } }>;
      }>
    )[0]?.content;
    expect(blocks).toEqual([
      { type: "text", text: `first${INPUT_PACK_STABLE_BOUNDARY}`, cache_control: { type: "ephemeral" } },
      { type: "text", text: `middle${INPUT_PACK_STABLE_BOUNDARY}last` },
    ]);
    expect(blocks?.map((block) => block.text).join("")).toBe(prompt);
  });

  test("keeps missing and edge Anthropic boundaries as one uncached non-empty block", async () => {
    for (const prompt of [
      "missing",
      `${INPUT_PACK_STABLE_BOUNDARY}start`,
      `end${INPUT_PACK_STABLE_BOUNDARY}`,
    ]) {
      let body: Record<string, unknown> | undefined;
      await direct({
        endpoints: {
          local: {
            transport: "anthropic",
            base_url: "http://127.0.0.1:1",
            request_timeout_ms: 1_000,
            max_tokens: 8_000,
            thinking: false,
            thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
          },
        },
        models: [["anthropic/*", "local"]],
        now: () => 0,
        anthropicRequest: async (_endpoint, request) => {
          body = request;
          return {
            text: "done",
            tool_calls: [],
            content: [{ type: "text", text: "done" }],
            stop_reason: "end_turn",
            usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
            provider: "anthropic",
            usageComplete: true,
          };
        },
      }).run({ ...options, model: "anthropic/claude", prompt });
      expect(body).toBeDefined();
      if (!body) throw new Error("missing captured request");
      expect((body.messages as Array<{ content: unknown[] }>)[0]?.content).toEqual([
        { type: "text", text: prompt },
      ]);
    }
  });

  test("locks native Anthropic finalizer cache markers, omits tools, and preserves message layout", async () => {
    const bodies: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      endpoints: {
        local: {
          transport: "anthropic",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          max_tokens: 8_000,
          thinking: true,
          thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
        },
      },
      models: [["anthropic/*", "local"]],
      now: () => 0,
      anthropicRequest: async (_endpoint, body) => {
        bodies.push(body);
        return ++turn === 1
          ? {
              text: "",
              tool_calls: [{ id: "one", name: "unknown", input: {} }],
              content: [{ type: "tool_use", id: "one", name: "unknown", input: {} }],
              stop_reason: "tool_use",
              usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
              provider: "anthropic",
              usageComplete: true,
            }
          : {
              text: "final",
              tool_calls: [],
              content: [{ type: "text", text: "final" }],
              stop_reason: "end_turn",
              usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
              provider: "anthropic",
              usageComplete: true,
            };
      },
    }).run({
      ...options,
      model: "anthropic/claude",
      prompt: `stable${INPUT_PACK_STABLE_BOUNDARY}volatile`,
      variant: "medium",
      maxTurns: 1,
    });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(JSON.stringify(body).match(/"cache_control"/g) ?? []).toHaveLength(2);
      expect((body.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({
        type: "ephemeral",
      });
    }
    expect(bodies[1]?.max_tokens).toBe(8_000);
    expect(bodies[1]?.thinking).toEqual({ type: "enabled", budget_tokens: 2_048 });
    expect(bodies[1]?.thinking).toEqual(bodies[0]?.thinking);
    expect(bodies[1]?.system).toEqual(bodies[0]?.system);
    expect(bodies[0]?.tools).toEqual(bodies[1]?.tools);
    expect(bodies[1]?.tool_choice).toEqual({ type: "none" });
    const messages = bodies[1]?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const afterToolUse = messages.slice(1).filter((message) => message.role === "user");
    expect(afterToolUse).toHaveLength(1);
    expect(afterToolUse[0]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "one",
        content: '{"ok":false,"error":"unknown tool"}',
        is_error: true,
      },
      { type: "text", text: loadAgentRegistry().reviewer.finalizer },
    ]);
    expect(
      messages
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .every((block) => !("text" in block) || Boolean(block.text)),
    ).toBe(true);
  });

  test("signs native Anthropic identity and checks HTTPS credentials without a request", async () => {
    const endpoint = {
      transport: "anthropic" as const,
      base_url: "https://anthropic.example/v1",
      request_timeout_ms: 1_000,
      max_tokens: 8_000,
      thinking: true,
      thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
    };
    const native = (
      endpointOverrides: Record<string, unknown> = {},
      runnerOverrides: Partial<DirectRunnerOptions> = {},
    ) =>
      direct({
        endpoints: { local: { ...endpoint, ...endpointOverrides } },
        models: [["anthropic/*", "local"]],
        ...runnerOverrides,
      });
    const signature = await native().signature("anthropic/claude", "reviewer");
    expect(signature).toBe(await native().signature("anthropic/claude", "reviewer"));
    expect(signature).not.toBe(await native({ max_tokens: 8_001 }).signature("anthropic/claude", "reviewer"));
    expect(signature).not.toBe(await native({ thinking: false }).signature("anthropic/claude", "reviewer"));
    expect(signature).not.toBe(
      await native({ thinking_budgets: { ...endpoint.thinking_budgets, medium: 2_049 } }).signature(
        "anthropic/claude",
        "reviewer",
      ),
    );
    expect(signature).not.toBe(await native().signature("anthropic/other", "reviewer"));

    const previous = process.env.DIRECT_ANTHROPIC_MISSING;
    Reflect.deleteProperty(process.env, "DIRECT_ANTHROPIC_MISSING");
    try {
      let requests = 0;
      expect(await native().check()).toEqual({ ok: false, detail: "endpoint API key is required" });
      expect(
        await native(
          { api_key_env: "DIRECT_ANTHROPIC_MISSING" },
          {
            anthropicRequest: async () => {
              requests++;
              throw new Error("network");
            },
          },
        ).check(),
      ).toEqual({
        ok: false,
        detail: "missing direct API key environment variables: DIRECT_ANTHROPIC_MISSING",
      });
      expect(requests).toBe(0);
      expect(
        await native({ base_url: "http://127.0.0.1:1", api_key_env: "DIRECT_ANTHROPIC_MISSING" }).check(),
      ).toEqual({ ok: true, detail: "direct configured" });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "DIRECT_ANTHROPIC_MISSING");
      else process.env.DIRECT_ANTHROPIC_MISSING = previous;
    }
  });

  test("retries native 429 and 5xx failures but not 400 while retaining truthful usage", async () => {
    const endpoint = {
      transport: "anthropic" as const,
      base_url: "http://127.0.0.1:1",
      request_timeout_ms: 1_000,
      max_tokens: 8_000,
      thinking: false,
      thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
    };
    const response = () => ({
      text: "done",
      tool_calls: [],
      content: [{ type: "text" as const, text: "done" }],
      stop_reason: "end_turn" as const,
      usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 as const },
      usageComplete: true,
      provider: "anthropic" as const,
    });
    let busy = 0;
    const retried = await direct({
      endpoints: { local: endpoint },
      models: [["anthropic/*", "local"]],
      random: () => 0,
      anthropicRequest: async () =>
        ++busy === 1 ? Promise.reject(new OpenAICompatibleHttpError(429, "busy")) : response(),
    }).run({ ...options, model: "anthropic/claude" });
    expect({ busy, usageComplete: retried.usageComplete, steps: retried.steps }).toEqual({
      busy: 2,
      usageComplete: true,
      steps: 1,
    });

    let unavailable = 0;
    const exhausted = await failure(
      direct({
        endpoints: { local: endpoint },
        models: [["anthropic/*", "local"]],
        random: () => 0,
        anthropicRequest: async () => {
          unavailable++;
          throw new OpenAICompatibleHttpError(503, "down");
        },
      }).run({ ...options, model: "anthropic/claude" }),
    );
    let badRequest = 0;
    const rejected = await failure(
      direct({
        endpoints: { local: endpoint },
        models: [["anthropic/*", "local"]],
        anthropicRequest: async () => {
          badRequest++;
          throw new OpenAICompatibleHttpError(400, "bad");
        },
      }).run({ ...options, model: "anthropic/claude" }),
    );
    expect({
      unavailable,
      exhausted: exhausted.partial.usageComplete,
      badRequest,
      rejected: rejected.partial.usageComplete,
    }).toEqual({
      unavailable: 4,
      exhausted: false,
      badRequest: 1,
      rejected: true,
    });
  });

  test("propagates text-only Anthropic max_tokens without a second request", async () => {
    let requests = 0;
    const server = fakeServer(() => {
      requests++;
      return Response.json({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "partial" }],
        stop_reason: "max_tokens",
        usage: {
          input_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 1,
        },
      });
    });
    try {
      await failure(
        direct({
          endpoints: {
            local: {
              transport: "anthropic",
              base_url: server.baseUrl,
              request_timeout_ms: 1_000,
              max_tokens: 8_000,
              thinking: false,
              thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
            },
          },
          models: [["anthropic/*", "local"]],
        }).run({ ...options, model: "anthropic/claude" }),
      );
      expect(requests).toBe(1);
    } finally {
      server.stop();
    }
  });

  test("preserves native abort and request-timeout classifications", async () => {
    const endpoint = {
      transport: "anthropic" as const,
      base_url: "http://127.0.0.1:1",
      request_timeout_ms: 1,
      max_tokens: 8_000,
      thinking: false,
      thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
    };
    const controller = new AbortController();
    let abortedCalls = 0;
    const aborted = await failure(
      direct({
        endpoints: { local: endpoint },
        models: [["anthropic/*", "local"]],
        anthropicRequest: async () => {
          abortedCalls++;
          controller.abort();
          throw new Error("aborted");
        },
      }).run({ ...options, model: "anthropic/claude", signal: controller.signal }),
    );
    expect({ message: aborted.message, abortedCalls, timedOut: aborted.partial.timed_out }).toEqual({
      message: "direct runner aborted",
      abortedCalls: 1,
      timedOut: undefined,
    });

    let now = 0;
    let calls = 0;
    const timedOut = await direct({
      endpoints: { local: endpoint },
      models: [["anthropic/*", "local"]],
      now: () => now,
      anthropicRequest: async (_endpoint, _body, signal) => {
        if (++calls === 1) {
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          now = 10;
          throw new OpenAICompatibleNetworkError();
        }
        return {
          text: "final",
          tool_calls: [],
          content: [{ type: "text", text: "final" }],
          stop_reason: "end_turn",
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
          usageComplete: true,
          provider: "anthropic",
        };
      },
    }).run({ ...options, model: "anthropic/claude", timeoutMs: 10 });
    expect(timedOut).toMatchObject({ text: "final", timed_out: true, usage: { input: 1, turns: 1 } });
  });

  test("returns one ordered native error result per invalid, unknown, or unfundable call", async () => {
    const calls = [
      { id: "invalid", name: "list", input: [] },
      { id: "unknown", name: "unknown", input: {} },
      { id: "unfundable", name: "unknown", input: {} },
    ];
    const bodies: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      endpoints: {
        local: {
          transport: "anthropic",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          max_tokens: 8_000,
          thinking: false,
          thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
        },
      },
      models: [["anthropic/*", "local"]],
      anthropicRequest: async (_endpoint, body) => {
        bodies.push(body);
        return ++turn === 1
          ? {
              text: "",
              tool_calls: calls,
              content: [],
              stop_reason: "tool_use",
              usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
              usageComplete: true,
              provider: "anthropic",
            }
          : {
              text: "final",
              tool_calls: [],
              content: [{ type: "text", text: "final" }],
              stop_reason: "end_turn",
              usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
              usageComplete: true,
              provider: "anthropic",
            };
      },
    }).run({ ...options, model: "anthropic/claude", toolBudget: 2 });
    expect(bodies[1]).toBeDefined();
    if (!bodies[1]) throw new Error("missing captured request");
    const results = (
      (bodies[1].messages as Array<{ content: Array<Record<string, unknown>> }>)[2]?.content ?? []
    ).filter((block) => block.type === "tool_result");
    expect(results.map((block) => block.tool_use_id)).toEqual(calls.map((call) => call.id));
    expect(results.every((block) => block.is_error === true)).toBe(true);
    expect(JSON.stringify(results[0])).toContain("invalid input");
    expect(JSON.stringify(results[1])).toContain("unknown tool");
    expect(JSON.stringify(results[2])).toContain("budget exhausted");
  });

  test("caps native tool calls per turn while returning every result", async () => {
    const calls = Array.from({ length: 33 }, (_, index) => ({
      id: String(index),
      name: "unknown",
      input: {},
    }));
    const bodies: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      endpoints: {
        local: {
          transport: "anthropic",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          max_tokens: 8_000,
          thinking: false,
          thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
        },
      },
      models: [["anthropic/*", "local"]],
      anthropicRequest: async (_endpoint, body) => {
        bodies.push(body);
        return ++turn === 1
          ? {
              text: "",
              tool_calls: calls,
              content: [],
              stop_reason: "tool_use",
              usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
              usageComplete: true,
              provider: "anthropic",
            }
          : {
              text: "final",
              tool_calls: [],
              content: [{ type: "text", text: "final" }],
              stop_reason: "end_turn",
              usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
              usageComplete: true,
              provider: "anthropic",
            };
      },
    }).run({ ...options, model: "anthropic/claude", toolBudget: 100 });
    expect(bodies[1]).toBeDefined();
    if (!bodies[1]) throw new Error("missing captured request");
    const results = (
      (bodies[1].messages as Array<{ content: Array<Record<string, unknown>> }>)[2]?.content ?? []
    ).filter((block) => block.type === "tool_result");
    expect(results.map((block) => block.tool_use_id)).toEqual(calls.map((call) => call.id));
    expect(results.slice(0, 32).every((block) => JSON.stringify(block).includes("unknown tool"))).toBe(true);
    expect(results[32]).toMatchObject({
      content: '{"ok":false,"error":"tool call limit exceeded"}',
      is_error: true,
    });
  });

  test("caps OpenAI-compatible tool calls per turn while returning every result", async () => {
    const calls = Array.from({ length: 33 }, (_, index) => ({
      id: String(index),
      function: { name: "unknown", arguments: "{}" },
    }));
    const requests: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      request: async (_endpoint, body) => {
        requests.push(body);
        return ++turn === 1 ? answer("", calls) : answer("final");
      },
    }).run({ ...options, toolBudget: 100 });
    expect(requests[1]).toBeDefined();
    if (!requests[1]) throw new Error("missing captured request");
    const results = (requests[1].messages as Array<Record<string, unknown>>).filter(
      (message) => message.role === "tool",
    );
    expect(results.map((result) => result.tool_call_id)).toEqual(calls.map((call) => call.id));
    expect(
      results.slice(0, 32).every((result) => result.content === '{"ok":false,"error":"unknown tool"}'),
    ).toBe(true);
    expect(results[32]).toMatchObject({ content: '{"ok":false,"error":"tool call limit exceeded"}' });
  });

  test("executes 20 OpenAI-compatible calls in each of two turns", async () => {
    const toolCalls = (prefix: string) =>
      Array.from({ length: 20 }, (_, index) => ({
        id: `${prefix}-${index}`,
        function: { name: "read_file", arguments: '{"path":"package.json"}' },
      }));
    const requests: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      request: async (_endpoint, body) => {
        requests.push(body);
        return ++turn === 1
          ? answer("", toolCalls("one"))
          : turn === 2
            ? answer("", toolCalls("two"))
            : answer("done");
      },
    }).run(options);
    expect(requests[2]).toBeDefined();
    if (!requests[2]) throw new Error("missing captured request");
    const results = (requests[2].messages as Array<Record<string, unknown>>).filter(
      (message) => message.role === "tool",
    );
    expect(results).toHaveLength(40);
    expect(results.every((result) => typeof result.content === "string" && result.content.length > 0)).toBe(
      true,
    );
  });

  test("executes 20 native Anthropic calls in each of two turns", async () => {
    const toolCalls = (prefix: string) =>
      Array.from({ length: 20 }, (_, index) => ({
        id: `${prefix}-${index}`,
        name: "read_file",
        input: { path: "package.json" },
      }));
    const bodies: Record<string, unknown>[] = [];
    let turn = 0;
    await direct({
      endpoints: {
        local: {
          transport: "anthropic",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          max_tokens: 8_000,
          thinking: false,
          thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
        },
      },
      models: [["anthropic/*", "local"]],
      anthropicRequest: async (_endpoint, body) => {
        bodies.push(body);
        const calls = turn === 0 ? toolCalls("one") : turn === 1 ? toolCalls("two") : [];
        turn++;
        return {
          text: calls.length ? "" : "done",
          tool_calls: calls,
          content: calls.length ? [] : [{ type: "text", text: "done" }],
          stop_reason: calls.length ? "tool_use" : "end_turn",
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
          usageComplete: true,
          provider: "anthropic",
        };
      },
    }).run({ ...options, model: "anthropic/claude" });
    expect(bodies[2]).toBeDefined();
    if (!bodies[2]) throw new Error("missing captured request");
    const results = (bodies[2].messages as Array<{ content: Array<Record<string, unknown>> }>)
      .flatMap((message) => message.content)
      .filter((block) => block.type === "tool_result");
    expect(results).toHaveLength(40);
    expect(results.every((result) => typeof result.content === "string" && result.content.length > 0)).toBe(
      true,
    );
  });

  test("maps native thinking variants without temperature and marks unsupported variants ignored", async () => {
    const endpoint = {
      transport: "anthropic" as const,
      base_url: "http://127.0.0.1:1",
      request_timeout_ms: 1_000,
      max_tokens: 8_000,
      thinking: true,
      thinking_budgets: { low: 1_024, medium: 2_048, high: 4_096 },
    };
    for (const [variant, budget] of Object.entries(endpoint.thinking_budgets)) {
      let body: Record<string, unknown> | undefined;
      const result = await direct({
        endpoints: { local: endpoint },
        models: [["anthropic/*", "local"]],
        anthropicRequest: async (_endpoint, request) => {
          body = request;
          return {
            text: "done",
            tool_calls: [],
            content: [{ type: "text", text: "done" }],
            stop_reason: "end_turn",
            usage: { input: 2, cache_read: 1, cache_write: 0, output: 2, reasoning: 0 },
            usageComplete: true,
            provider: "anthropic",
          };
        },
      }).run({ ...options, model: "anthropic/claude", variant });
      expect(body).toMatchObject({ model: "claude", thinking: { type: "enabled", budget_tokens: budget } });
      expect(body?.temperature).toBeUndefined();
      expect(result).toMatchObject({
        provider: "anthropic",
        usage: { input: 2, cache_read: 1, cache_write: 0, output: 2, reasoning: 0, turns: 1 },
        first_step_usage: { cache_read: 1 },
      });
      expect(result.cost_reported).toBeUndefined();
    }
    for (const variant of ["medium", "invalid"]) {
      let body: Record<string, unknown> | undefined;
      const result = await direct({
        endpoints: { local: { ...endpoint, thinking: false } },
        models: [["anthropic/*", "local"]],
        anthropicRequest: async (_endpoint, request) => {
          body = request;
          return {
            text: "done",
            tool_calls: [],
            content: [{ type: "text", text: "done" }],
            stop_reason: "end_turn",
            usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
            usageComplete: true,
            provider: "anthropic",
          };
        },
      }).run({ ...options, model: "anthropic/claude", variant });
      expect(result.variant_ignored).toBe(true);
      expect(body?.thinking).toBeUndefined();
      expect(body?.temperature).toBeUndefined();
    }
  });
});

async function withWriteFixture(
  run: (value: { cwd: string; path: string; writeScope: WriteScope }) => Promise<void>,
) {
  const cwd = await mkdtemp(join(tmpdir(), "revu-direct-fix-"));
  const root = await realpath(cwd);
  const path = join(root, "file.txt");
  await writeFile(path, "before\n");
  await chmod(path, 0o664);
  const writeScope: WriteScope = Object.freeze({
    root,
    maxFileBytes: MAX_FIX_FILE_BYTES,
    files: Object.freeze([Object.freeze({ path: "file.txt", mode: "100644" as const, permissions: 0o664 })]),
  });
  try {
    await run({ cwd, path, writeScope });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const editArgs = { path: "file.txt", old_text: "before", new_text: "after" };
const editCall = [{ id: "edit", function: { name: "edit_file", arguments: JSON.stringify(editArgs) } }];

describe("Phase 7 Direct fixer", () => {
  test("preflight refuses absent/malformed/readonly/nonfixer/tool-less authority before requests", async () =>
    withWriteFixture(async (f) => {
      let requests = 0;
      const request = async () => {
        requests++;
        return answer();
      };
      await failure(direct({ request }).run({ ...options, agent: "fixer", cwd: f.cwd }));
      for (const agent of ["reviewer", "classifier", "unknown", "__proto__"])
        await failure(direct({ request }).run({ ...options, cwd: f.cwd, agent, writeScope: f.writeScope }));
      const invalid = [
        undefined,
        { ...f.writeScope },
        Object.freeze({ ...f.writeScope, root: tmpdir() }),
        Object.freeze({ ...f.writeScope, maxFileBytes: 1 }),
      ];
      for (const writeScope of invalid)
        await failure(
          direct({ request }).run({
            ...options,
            cwd: f.cwd,
            agent: "fixer",
            writeScope: writeScope as WriteScope,
          }),
        );
      const registry = loadAgentRegistry();
      registry.fixer.tools = ["read_file"];
      await failure(
        direct({ request, registry }).run({
          ...options,
          cwd: f.cwd,
          agent: "fixer",
          writeScope: f.writeScope,
        }),
      );
      registry.reviewer.writes = true;
      registry.reviewer.tools = ["edit_file"];
      await failure(direct({ request, registry }).run({ ...options, cwd: f.cwd, writeScope: f.writeScope }));
      expect(requests).toBe(0);
    }));

  test("offers only exact fixer edit schema, executes once across later request retry, and has null signature", async () =>
    withWriteFixture(async (f) => {
      let requests = 0;
      const bodies: Record<string, unknown>[] = [];
      const runner = direct({
        sleep: async () => {},
        request: async (_endpoint, body) => {
          bodies.push(JSON.parse(JSON.stringify(body)));
          requests++;
          if (requests === 1) {
            const tools = body.tools as Array<{ function: { name: string; parameters: unknown } }>;
            expect(tools.map((t) => t.function.name)).toEqual(["read_file", "edit_file"]);
            expect(tools[1]?.function.parameters).toMatchObject({
              required: ["path", "old_text", "new_text"],
              additionalProperties: false,
            });
            return answer("", editCall);
          }
          expect(await readFile(f.path, "utf8")).toBe("after\n");
          if (requests === 2) throw new OpenAICompatibleNetworkError();
          return answer("done");
        },
      });
      const result = await runner.run({ ...options, agent: "fixer", cwd: f.cwd, writeScope: f.writeScope });
      expect(result.text).toBe("done");
      expect(requests).toBe(3);
      expect(bodies[1]).toEqual(bodies[2]);
      expect(result.tool_evidence).toHaveLength(1);
      expect(result.tool_evidence?.[0]).toMatchObject({
        name: "edit",
        status: "completed",
        input: { path: "file.txt" },
      });
      expect(await runner.signature("openai/gpt", "fixer")).toBeNull();
      await failure(
        runner.run({
          ...options,
          agent: "fixer",
          model: "missing/model",
          cwd: f.cwd,
          writeScope: f.writeScope,
        }),
      );
      expect(requests).toBe(3);
    }));

  test("read-only agent cannot acquire edit by registry tool list", async () =>
    withWriteFixture(async (f) => {
      const registry = loadAgentRegistry();
      registry.reviewer.tools.push("edit_file");
      let calls = 0;
      const result = await direct({
        registry,
        request: async (_endpoint, body) => {
          expect(JSON.stringify(body.tools)).not.toContain("edit_file");
          return ++calls === 1 ? answer("", editCall) : answer("done");
        },
      }).run({ ...options, cwd: f.cwd });
      expect(result.tool_evidence?.[0]?.name).toBe("unknown");
      expect(await readFile(f.path, "utf8")).toBe("before\n");
    }));

  for (const transport of ["openai-compatible", "anthropic"] as const)
    test(`${transport} fixer finalizer disables tools and cannot execute returned calls`, async () =>
      withWriteFixture(async (f) => {
        let calls = 0;
        const respond = (body: Record<string, unknown>) => {
          const tools = body.tools as Array<{
            name?: string;
            function?: { name: string };
            input_schema?: unknown;
          }>;
          const names = tools.map((tool) => tool.name ?? tool.function?.name);
          expect(names).toContain("edit_file");
          if (++calls === 1 && transport === "anthropic")
            expect(tools.find((tool) => tool.name === "edit_file")?.input_schema).toMatchObject({
              additionalProperties: false,
              required: ["path", "old_text", "new_text"],
            });
          if (calls > 1)
            expect(body.tool_choice).toEqual(transport === "anthropic" ? { type: "none" } : "none");
        };
        const runner = direct({
          endpoints: {
            local:
              transport === "anthropic"
                ? {
                    transport,
                    base_url: "http://127.0.0.1:1",
                    request_timeout_ms: 1000,
                    max_tokens: 8000,
                    thinking: false,
                    thinking_budgets: { low: 1024, medium: 2048, high: 4096 },
                  }
                : {
                    transport,
                    base_url: "http://127.0.0.1:1",
                    request_timeout_ms: 1000,
                    prompt_cache_key: false,
                    reasoning_effort: false,
                    provider_routing: false,
                  },
          },
          request: async (_endpoint, body) => {
            respond(body);
            return answer(
              calls === 1 ? "" : "final",
              calls === 1
                ? editCall
                : [
                    {
                      id: "bad",
                      function: {
                        name: "edit_file",
                        arguments: JSON.stringify({ ...editArgs, old_text: "after", new_text: "BAD" }),
                      },
                    },
                  ],
            );
          },
          anthropicRequest: async (_endpoint, body) => {
            respond(body);
            const input = calls === 1 ? editArgs : { ...editArgs, old_text: "after", new_text: "BAD" };
            return {
              text: calls === 1 ? "" : "final",
              tool_calls: [{ id: String(calls), name: "edit_file", input }],
              content: [{ type: "tool_use", id: String(calls), name: "edit_file", input }],
              stop_reason: "tool_use",
              usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
              usageComplete: true,
              provider: "anthropic",
            };
          },
        });
        const result = await runner.run({
          ...options,
          agent: "fixer",
          cwd: f.cwd,
          writeScope: f.writeScope,
          maxTurns: 1,
        });
        expect(result.finalized_after_cap).toBe(true);
        expect(result.text).toBe("final");
        expect(await readFile(f.path, "utf8")).toBe("after\n");
        expect(result.tool_evidence).toHaveLength(1);
      }));
});
