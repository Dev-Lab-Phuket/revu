import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { type DoctorCheck, checkEndpointModels } from "../src/cli/doctor.ts";
import { ConfigSchema } from "../src/config.ts";

const config = () =>
  ConfigSchema.parse({
    models: { correctness: "gateway/review", verifier: "gateway/verify" },
    engine: {
      direct: {
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: "http://localhost:20128/v1/",
            model_map: { "gateway/review": "openai/gpt-5", "gateway/verify": "mycodex" },
          },
        },
        models: { "gateway/**": "local" },
      },
    },
  });

function fake(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return handler as unknown as typeof fetch;
}

const proxyKeys = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
];
const savedEnv = new Map(proxyKeys.map((key) => [key, process.env[key]]));
beforeEach(() => {
  for (const key of proxyKeys) Reflect.deleteProperty(process.env, key);
});
afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

test("doctor discovers exact effective targets without inference", async () => {
  const checks: DoctorCheck[] = [];
  await checkEndpointModels(
    checks,
    config(),
    fake(async (url, init) => {
      expect(url).toBe("http://localhost:20128/v1/models");
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      expect(init?.body).toBeUndefined();
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ data: [{ id: "openai/gpt-5" }, { id: "mycodex" }] });
    }),
  );
  expect(checks[0]?.status).toBe("pass");
  expect(checks[0]?.detail).toContain("2 effective model targets checked; 0 absent");
});

test("absent model targets and unsupported discovery warn without disclosing bodies", async () => {
  for (const response of [
    Response.json({ data: [] }),
    new Response("SECRET_CANARY", { status: 404 }),
    Response.json({ invalid: "SECRET_CANARY" }),
    new Response("SECRET_CANARY".repeat(30000)),
  ]) {
    const checks: DoctorCheck[] = [];
    await checkEndpointModels(
      checks,
      config(),
      fake(async () => response),
    );
    expect(checks[0]?.status).toBe("warn");
    expect(JSON.stringify(checks)).not.toContain("SECRET_CANARY");
  }
});

test("discovery redacts thrown errors and never dispatches non-compatible endpoints", async () => {
  const checks: DoctorCheck[] = [];
  await checkEndpointModels(
    checks,
    config(),
    fake(async () => {
      throw new Error("SECRET_CANARY");
    }),
  );
  expect(checks[0]?.status).toBe("warn");
  expect(JSON.stringify(checks)).not.toContain("SECRET_CANARY");
  await checkEndpointModels(
    [],
    ConfigSchema.parse({}),
    fake(async () => {
      throw new Error("no call");
    }),
  );
});

test("missing configured key skips discovery without displaying variable contents", async () => {
  const value = config();
  const endpoint = value.engine.direct?.endpoints.local;
  if (endpoint?.transport !== "openai-compatible") throw new Error("fixture");
  endpoint.api_key_env = "REVU_TEST_UNSET_DISCOVERY_KEY";
  const checks: DoctorCheck[] = [];
  await checkEndpointModels(
    checks,
    value,
    fake(async () => {
      throw new Error("unexpected call");
    }),
  );
  expect(checks[0]?.detail).toContain("skipped");
});

test("discovery aborts a stalled response body within its deadline", async () => {
  const checks: DoctorCheck[] = [];
  const started = Date.now();
  await checkEndpointModels(
    checks,
    config(),
    fake(
      async (_url, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.error(new Error("timeout")), {
                once: true,
              });
            },
          }),
        ),
    ),
  );
  expect(checks[0]?.status).toBe("warn");
  expect(Date.now() - started).toBeLessThan(4500);
});

test("discovery enforces runtime URL, HTTPS auth and loopback proxy policy before dispatch", async () => {
  for (const scenario of [
    "remote-http",
    "https-no-key",
    "https-unset-key",
    "proxy-no-bypass",
    "proxy-wildcard",
    "proxy-exact",
  ]) {
    const value = config();
    const endpoint = value.engine.direct?.endpoints.local;
    if (endpoint?.transport !== "openai-compatible") throw new Error("fixture");
    if (scenario === "remote-http") endpoint.base_url = "http://remote.invalid/v1";
    if (scenario.startsWith("https")) endpoint.base_url = "https://remote.invalid/v1";
    if (scenario === "https-unset-key") endpoint.api_key_env = "REVU_TEST_UNSET_DISCOVERY_KEY";
    if (scenario.startsWith("proxy")) process.env.HTTP_PROXY = "http://proxy.invalid";
    if (scenario === "proxy-wildcard") process.env.NO_PROXY = "*";
    if (scenario === "proxy-exact") process.env.NO_PROXY = "localhost";
    let calls = 0;
    const checks: DoctorCheck[] = [];
    await checkEndpointModels(
      checks,
      value,
      fake(async () => {
        calls++;
        return Response.json({ data: [] });
      }),
    );
    expect(calls).toBe(scenario === "proxy-exact" ? 1 : 0);
    expect(checks[0]?.status).toBe("warn");
    for (const key of proxyKeys) Reflect.deleteProperty(process.env, key);
  }
});

test("discovery includes routed exact map keys without claiming arbitrary overrides", async () => {
  const value = config();
  const endpoint = value.engine.direct?.endpoints.local;
  if (endpoint?.transport !== "openai-compatible") throw new Error("fixture");
  endpoint.model_map = {
    ...endpoint.model_map,
    "gateway/profile-only": "profile-target",
    "unrouted/model": "ignored",
  };
  const checks: DoctorCheck[] = [];
  await checkEndpointModels(
    checks,
    value,
    fake(async () =>
      Response.json({
        data: [{ id: "openai/gpt-5" }, { id: "mycodex" }],
      }),
    ),
  );
  expect(checks[0]?.detail).toContain("3 effective model targets checked; 1 absent");
});

test("setup docs distinguish model discovery from the rest of doctor", async () => {
  const docs = await readFile(new URL("../docs/9router-setup.md", import.meta.url), "utf8");
  expect(docs).toContain("doctor also performs its existing");
  expect(docs).toContain("does not expand arbitrary profile/CLI overrides");
  expect(docs).not.toContain("Normal `revu doctor` makes GET");
});
