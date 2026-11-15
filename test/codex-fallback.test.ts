import { expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { type CodexFailureCode, CodexTransportError } from "../src/runner/codex-raw-response.ts";
import { preflightCodexModels } from "../src/runner/codex-route.ts";
import { DirectRunner, type DirectRunnerOptions } from "../src/runner/direct.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { RunFailure } from "../src/runner/runner.ts";
import { SubscriptionCoordinator } from "../src/state/subscription.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import { codexOptions, nativeAnswer } from "./runner-contract/codex-fixture.ts";

function directConfig(config: ReturnType<typeof ConfigSchema.parse>) {
  const direct = config.engine.direct;
  if (!direct) throw new Error("missing fixture direct config");
  return direct;
}

async function fixture(overrides: Partial<DirectRunnerOptions> = {}) {
  const sub = await codexOptions(overrides.codexRequest ?? (async () => nativeAnswer()));
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: {
          ...sub.options.endpoints,
          paid: {
            transport: "openai-compatible",
            base_url: "http://127.0.0.1:1",
            model_map: { "openai/gpt": "native-paid" },
            prompt_cache_key: true,
            reasoning_effort: true,
          },
        },
        models: { "openai/gpt": "sub" },
        fallback: { sub: "paid" },
      },
    },
  });
  const direct = directConfig(config);
  let requests = 0;
  const runner = new DirectRunner({
    ...sub.options,
    endpoints: direct.endpoints,
    fallback: direct.fallback,
    registry: loadAgentRegistry(),
    policy: normalizeToolPolicy({ ignore: [] }),
    ...overrides,
    request: async (_endpoint, body) => {
      requests++;
      expect(body.model).toBe("native-paid");
      return { content: "[]", finish_reason: "stop", usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
  });
  return { config, runner, coordinator: new SubscriptionCoordinator(sub.store), requests: () => requests };
}

test("fallback is empty by default; strict endpoint mapping rejects unknown, self and API sources", async () => {
  const { config } = await fixture();
  const raw = directConfig(config);
  expect(
    ConfigSchema.parse({ engine: { direct: { endpoints: raw.endpoints } } }).engine.direct?.fallback,
  ).toEqual({});
  for (const fallback of [{ sub: "missing" }, { missing: "paid" }, { sub: "sub" }, { paid: "sub" }]) {
    expect(
      ConfigSchema.safeParse({
        engine: { direct: { endpoints: raw.endpoints, fallback } },
      }).success,
    ).toBe(false);
  }
});

test("cycles and chains are rejected with otherwise valid Codex sources and one-hop mappings", async () => {
  const { config } = await fixture();
  const raw = directConfig(config);
  const endpoints = { ...raw.endpoints, second: raw.endpoints.sub };
  const parse = (fallback: Record<string, string>) =>
    ConfigSchema.safeParse({ engine: { direct: { endpoints, fallback } } });
  for (const fallback of [{ sub: "second" }, { second: "sub" }, { second: "paid" }]) {
    expect(parse(fallback).success).toBe(true);
  }
  for (const fallback of [
    { sub: "second", second: "sub" },
    { sub: "second", second: "paid" },
  ]) {
    const result = parse(fallback);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: ["engine", "direct", "fallback", "sub"] }),
      );
    }
  }
});

test("known pre-existing exhaustion freezes and labels the native target before dispatch; expiry only affects fresh plans", async () => {
  const f = await fixture();
  await f.coordinator.observeExhaustion("known", Date.now() + 10000);
  const labels: string[] = [];
  await f.runner.freezeRoutes(["openai/gpt"], (message) => {
    expect(f.requests()).toBe(0);
    labels.push(message);
  });
  expect(labels).toHaveLength(1);
  expect(labels[0]).toContain("explicit fallback");
  expect(labels[0]).toContain("paid");
  const signature = await f.runner.signature("openai/gpt", "reviewer");
  const target = new DirectRunner({
    endpoints: directConfig(f.config).endpoints,
    models: [["openai/gpt", "paid"]],
    registry: loadAgentRegistry(),
    policy: normalizeToolPolicy({ ignore: [] }),
  });
  expect(signature).toBe(await target.signature("openai/gpt", "reviewer"));
  expect(
    await f.runner.run({ agent: "reviewer", model: "openai/gpt", prompt: "review", cwd: process.cwd() }),
  ).toMatchObject({ endpoint: "paid", backend: "direct", billing: "api", fallback_from: "sub" });
  expect(f.requests()).toBe(1);
  // A frozen route cannot be readmitted or silently changed.
  await f.runner.freezeRoutes(["openai/gpt"], () => {
    throw new Error("must not relabel");
  });
  expect(await f.runner.signature("openai/gpt", "reviewer")).toBe(signature);
});

test("active failures never switch to an explicitly configured paid endpoint", async () => {
  for (const code of [
    "exhausted",
    "quota_uncertain",
    "auth",
    "network",
    "rate_limit",
    "protocol",
    "policy",
    "abort",
    "size",
    "redirect",
    "http",
  ] satisfies CodexFailureCode[]) {
    let subscriptionCalls = 0;
    const f = await fixture({
      codexRequest: async () => {
        subscriptionCalls++;
        throw new CodexTransportError(code);
      },
      codexOAuth: async () => {
        throw new Error("offline refresh refused");
      },
      sleep: async () => {},
    });
    const labels: string[] = [];
    await f.runner.freezeRoutes(["openai/gpt"], (label) => labels.push(label));
    const signature = await f.runner.signature("openai/gpt", "reviewer");
    await expect(
      f.runner.run({ agent: "reviewer", model: "openai/gpt", prompt: "review", cwd: process.cwd() }),
    ).rejects.toBeInstanceOf(RunFailure);
    expect(subscriptionCalls).toBeGreaterThan(0);
    expect(f.requests()).toBe(0);
    expect(labels).toEqual([]);
    expect(await f.runner.signature("openai/gpt", "reviewer")).toBe(signature);
    expect(await f.runner.executionSignature("openai/gpt", "reviewer")).toBeNull();
  }
});

test("no late admission after signatures or dispatch, abort/cap failures never replay", async () => {
  const signed = await fixture();
  await signed.runner.signature("openai/gpt", "reviewer");
  await signed.coordinator.observeExhaustion("known", Date.now() + 10000);
  await expect(signed.runner.freezeRoutes(["openai/gpt"], () => {})).rejects.toThrow("before signatures");
  const aborted = await fixture();
  const controller = new AbortController();
  controller.abort();
  await expect(aborted.runner.freezeRoutes(["openai/gpt"], () => {}, controller.signal)).rejects.toThrow();
  expect(aborted.requests()).toBe(0);
  const capped = await fixture({
    codexRequest: async () =>
      nativeAnswer("", [{ id: "read|msg", name: "read_file", arguments: { path: "package.json" } }]),
  });
  await capped.runner.freezeRoutes(["openai/gpt"], () => {});
  await expect(
    capped.runner.run({
      agent: "reviewer",
      model: "openai/gpt",
      prompt: "review",
      cwd: process.cwd(),
      maxTurns: 1,
      finalizeOnLimit: false,
    }),
  ).rejects.toBeInstanceOf(RunFailure);
  expect(capped.requests()).toBe(0);
});

test("timeout and a live tool conversation never replay onto the target", async () => {
  const timed = await fixture({
    codexRequest: async (_input, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new CodexTransportError("abort")), {
          once: true,
        });
      }),
  });
  await timed.runner.freezeRoutes(["openai/gpt"], () => {});
  await expect(
    timed.runner.run({
      agent: "reviewer",
      model: "openai/gpt",
      prompt: "review",
      cwd: process.cwd(),
      timeoutMs: 20,
      finalizeOnLimit: false,
    }),
  ).rejects.toBeInstanceOf(RunFailure);
  expect(timed.requests()).toBe(0);
  let turns = 0;
  const live = await fixture({
    codexRequest: async () => {
      if (++turns === 1)
        return nativeAnswer("", [{ id: "read|msg", name: "read_file", arguments: { path: "package.json" } }]);
      throw new CodexTransportError("exhausted");
    },
  });
  await live.runner.freezeRoutes(["openai/gpt"], () => {});
  await expect(
    live.runner.run({ agent: "reviewer", model: "openai/gpt", prompt: "review", cwd: process.cwd() }),
  ).rejects.toBeInstanceOf(RunFailure);
  expect(turns).toBe(2);
  expect(live.requests()).toBe(0);
});

test("cooldown expiry changes only a fresh review plan", async () => {
  const now = Date.now();
  const f = await fixture({ now: () => now });
  await f.coordinator.observeExhaustion("known", now + 10000);
  await f.runner.freezeRoutes(["openai/gpt"], () => {});
  const targetSignature = await f.runner.signature("openai/gpt", "reviewer");
  const direct = directConfig(f.config);
  const fresh = new DirectRunner({
    endpoints: direct.endpoints,
    models: Object.entries(direct.models),
    fallback: direct.fallback,
    context: { kind: "owner-local" },
    registry: loadAgentRegistry(),
    policy: normalizeToolPolicy({ ignore: [] }),
    now: () => now + 10001,
  });
  await fresh.freezeRoutes(["openai/gpt"], () => {
    throw new Error("expiry must not fallback");
  });
  expect(await fresh.signature("openai/gpt", "reviewer")).not.toBe(targetSignature);
  expect(await f.runner.signature("openai/gpt", "reviewer")).toBe(targetSignature);
});

test("uncertain quota and absent explicit mapping defer; poll uses explicit target, never default model routing", async () => {
  const f = await fixture();
  await f.coordinator.observeExhaustion("uncertain", Date.now() + 10000);
  await expect(f.runner.freezeRoutes(["openai/gpt"], () => {})).rejects.toThrow("subscription limit");
  await expect(preflightCodexModels(f.config, ["openai/gpt"], { kind: "owner-local" })).rejects.toThrow(
    "subscription limit",
  );
  const known = await fixture();
  await known.coordinator.observeExhaustion("known", Date.now() + 10000);
  await preflightCodexModels(known.config, ["openai/gpt"], { kind: "owner-local" });
  const noFallback = ConfigSchema.parse({
    ...known.config,
    engine: { direct: { ...known.config.engine.direct, fallback: {} } },
  });
  await expect(preflightCodexModels(noFallback, ["openai/gpt"], { kind: "owner-local" })).rejects.toThrow(
    "subscription limit",
  );
});

test("subscription success and fatal partials retain billing, never SDK catalog cost", async () => {
  let turns = 0;
  const f = await fixture({
    codexRequest: async () => {
      const answer = nativeAnswer();
      (answer.message.usage.cost as { total: number }).total = 999;
      if (++turns === 3) throw new CodexTransportError("exhausted");
      if (turns === 2)
        return nativeAnswer("", [{ id: "read|msg", name: "read_file", arguments: { path: "package.json" } }]);
      return answer;
    },
  });
  const options = { agent: "reviewer", model: "openai/gpt", prompt: "review", cwd: process.cwd() };
  const success = await f.runner.run(options);
  expect(success).toMatchObject({ billing: "subscription", endpoint: "sub", usageComplete: false });
  expect(success.cost_reported).toBeUndefined();
  try {
    await f.runner.run(options);
    throw new Error("expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(RunFailure);
    expect((error as RunFailure).partial).toMatchObject({
      billing: "subscription",
      endpoint: "sub",
      usage: { input: 7, output: 2, reasoning: 1 },
      usageComplete: false,
    });
    expect((error as RunFailure).partial.cost_reported).toBeUndefined();
  }
});
