import { expect, test } from "bun:test";
import { DirectEndpointSchema } from "../src/config.ts";
import { realSpendCost } from "../src/cost.ts";
import { estimatedMeteredReviewCost } from "../src/cost-guard.ts";
import { isDirectBaseUrl, validateEndpoint } from "../src/runner/transport.ts";

test("metered planning keeps only effective API routes and leaves quota estimates untouched", () => {
  const calls: unknown[] = [];
  const state = {
    estimatedReviewCost: (input: unknown) => {
      calls.push(input);
      return 7;
    },
  };
  const reviewers = [
    { reviewer: "correctness" as const, model: "subscription", instances: 2 },
    { reviewer: "verifier" as const, model: "fallback-api", instances: 1 },
  ];
  expect(
    estimatedMeteredReviewCost(
      state,
      { billingForModel: (model) => (model === "subscription" ? "subscription" : "api") },
      { reviewers, prices: {} },
    ),
  ).toBe(7);
  expect(calls).toEqual([{ reviewers: [reviewers[1]], prices: {} }]);
  expect(reviewers).toHaveLength(2);
});

test("gateway schema and runtime share strict URL policy", () => {
  for (const base_url of [
    "http://localhost:20128/v1",
    "http://127.0.0.1:12/v1",
    "http://[::1]:12/v1",
    "https://example.com/v1",
  ]) {
    expect(isDirectBaseUrl(base_url)).toBe(true);
    const endpoint = DirectEndpointSchema.parse({
      transport: "openai-compatible",
      base_url,
      api_key_env: "GATEWAY_KEY",
    });
    expect(endpoint.transport !== "openai-codex" && endpoint.billing).toBe("metered");
    expect(DirectEndpointSchema.parse({ ...endpoint, billing: "subscription" })).toMatchObject({
      billing: "subscription",
    });
  }
  for (const base_url of [
    "http://localhost.evil",
    "http://localhost.",
    "http://LOCALHOST",
    "http://127.1",
    "http://2130706433",
    "http://0177.0.0.1",
    "http://127.0.0.256",
    "ftp://127.0.0.1",
    "http://user@localhost",
    "http://localhost/?key=x",
    "http://localhost/#x",
    "http://localhost\\@evil",
    " http://localhost",
  ]) {
    expect(isDirectBaseUrl(base_url)).toBe(false);
    expect(DirectEndpointSchema.safeParse({ transport: "openai-compatible", base_url }).success).toBe(false);
    expect(() => validateEndpoint(base_url)).toThrow();
  }
});

test("loopback proxy bypass requires an exact NO_PROXY host", () => {
  const keys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ];
  const saved = keys.map((key) => process.env[key]);
  try {
    for (const key of keys) delete process.env[key];
    process.env.HTTP_PROXY = "http://proxy.invalid";
    for (const entry of ["*", ".localhost", "localhost.evil", "localhost:999", "127.0.0.0/8"]) {
      process.env.NO_PROXY = entry;
      expect(() => validateEndpoint("http://localhost:20128/v1")).toThrow();
    }
    for (const key of ["NO_PROXY", "no_proxy"]) {
      Reflect.deleteProperty(process.env, "NO_PROXY");
      process.env[key] = "other.invalid, localhost:20128";
      expect(validateEndpoint("http://localhost:20128/v1").hostname).toBe("localhost");
      delete process.env[key];
    }
    process.env.NO_PROXY = "localhost";
    expect(validateEndpoint("http://localhost:20128/v1").hostname).toBe("localhost");
  } finally {
    keys.forEach((key, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

test("real spend excludes notional subscriptions without hiding API uncertainty", () => {
  expect(
    realSpendCost({
      cost_usd: 12,
      cost_complete: false,
      cost_components: { subscription: { cost_usd: 12, cost_complete: false } },
    }),
  ).toEqual({ cost_usd: 0, cost_complete: true });
  expect(
    realSpendCost({
      cost_usd: 15,
      cost_complete: false,
      cost_components: {
        subscription: { cost_usd: 12, cost_complete: false },
        api: { cost_usd: 3, cost_complete: false },
      },
    }),
  ).toEqual({ cost_usd: 3, cost_complete: false });
  expect(realSpendCost({ cost_usd: 3, cost_complete: false })).toEqual({ cost_usd: 3, cost_complete: false });
});
