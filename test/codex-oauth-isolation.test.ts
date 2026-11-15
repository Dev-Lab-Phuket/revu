import { expect, spyOn, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import { Worker } from "node:worker_threads";
import {
  assertCodexAuthorizationUrl,
  assertCodexCallbackHost,
  createOAuthFetch,
} from "../src/runner/codex-capabilities.ts";
import { type CodexOAuthOptions, isolatedCodexOAuth } from "../src/runner/codex-isolation.ts";
import { decodeWorkerMessage, encodeWorkerMessage } from "../src/runner/codex-worker-protocol.ts";
import { CANARY } from "./fixtures/codex-sdk.ts";

const diagnosticUI = {
  interactive: true as const,
  authorize() {},
  async readCode() {
    return "ok";
  },
};
for (const reason of [
  "failed",
  "callback-host",
  "sdk-initialization",
  "authorization-handoff",
  "oauth-completion",
] as const) {
  test(`login diagnostic accepts only fixed IPC reason: ${reason}`, async () => {
    expect(decodeWorkerMessage(JSON.stringify({ kind: "error", reason }))).toEqual({ kind: "error", reason });
    expect(() => decodeWorkerMessage(JSON.stringify({ kind: "error", reason, cause: CANARY }))).toThrow();
    await expect(
      isolatedCodexOAuth(
        { operation: "login", ui: diagnosticUI },
        {
          createWorker: (data) => fakeWorker(data, `diagnostic-frame:${reason}`),
        },
      ),
    ).rejects.toMatchObject({ category: reason === "failed" ? "protocol" : reason });
  });
}
for (const [mode, category] of [
  ["diagnostic-loader", "sdk-initialization"],
  ["diagnostic-before-auth", "sdk-initialization"],
  ["diagnostic-after-auth", "oauth-completion"],
  ["bad-origin", "authorization-handoff"],
  ["diagnostic-swallow-input", "authorization-handoff"],
  ["diagnostic-crash", "protocol"],
  ["ipc-invalid", "protocol"],
  [`diagnostic-frame:${CANARY}`, "protocol"],
  ["diagnostic-order", "protocol"],
  ["diagnostic-extra", "protocol"],
  ["diagnostic-result-order", "protocol"],
  ["diagnostic-no-auth", "sdk-initialization"],
  ["diagnostic-duplicate-auth", "authorization-handoff"],
  ["diagnostic-auth-payload", "authorization-handoff"],
] as const)
  test(`login diagnostic stage: ${mode}`, async () => {
    const error = await isolatedCodexOAuth(
      { operation: "login", ui: diagnosticUI },
      {
        createWorker: (data) => fakeWorker(data, mode),
      },
    ).catch((error) => error);
    expect(error).toMatchObject({ category });
    expect(String(error)).not.toContain(CANARY);
    expect(error.cause).toBeUndefined();
  });
test("login diagnostic local worker, browser, input and timeout boundaries", async () => {
  await expect(
    isolatedCodexOAuth(
      { operation: "login", ui: diagnosticUI },
      {
        createWorker() {
          throw new Error(CANARY);
        },
      },
    ),
  ).rejects.toMatchObject({ category: "worker-start" });
  for (const [hook, category] of [
    ["authorize", "browser-handoff"],
    ["readCode", "owner-input"],
  ] as const) {
    await expect(
      isolatedCodexOAuth(
        {
          operation: "login",
          ui: {
            ...diagnosticUI,
            [hook]: async () => {
              throw new Error(CANARY);
            },
          },
        },
        { createWorker: fakeWorker },
      ),
    ).rejects.toMatchObject({ category });
  }
  await expect(
    isolatedCodexOAuth(
      { operation: "login", ui: diagnosticUI, deadline: Date.now() - 1 },
      {
        createWorker() {
          throw new Error("must not start");
        },
      },
    ),
  ).rejects.toMatchObject({ category: "timeout" });
});
test("login diagnostic callback-host preflight never creates worker", async () => {
  const previous = process.env.PI_OAUTH_CALLBACK_HOST;
  process.env.PI_OAUTH_CALLBACK_HOST = CANARY;
  try {
    await expect(
      isolatedCodexOAuth(
        { operation: "login", ui: diagnosticUI },
        {
          createWorker() {
            throw new Error("must not start");
          },
        },
      ),
    ).rejects.toMatchObject({ category: "callback-host" });
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "PI_OAUTH_CALLBACK_HOST");
    else process.env.PI_OAUTH_CALLBACK_HOST = previous;
  }
});
test("login diagnostic first failure survives drain and cancellation overrides queued success", async () => {
  for (const outcome of ["error", "success", "timeout", "drain-error"] as const) {
    const controller = new AbortController();
    const worker = new EventEmitter() as Worker;
    worker.terminate = async () => {
      if (outcome === "success") controller.abort();
      if (outcome === "error" || outcome === "drain-error") throw new Error(CANARY);
      return 0;
    };
    const pending = isolatedCodexOAuth(
      {
        operation: "login",
        ui: diagnosticUI,
        signal: controller.signal,
        ...(outcome === "timeout" ? { timeoutMs: 1 } : {}),
      },
      {
        createWorker() {
          queueMicrotask(() => {
            if (outcome === "timeout") {
              const until = Date.now() + 5;
              while (Date.now() < until) {}
            }
            if (outcome === "error")
              worker.emit("message", encodeWorkerMessage({ kind: "error", reason: "sdk-initialization" }));
            else {
              worker.emit(
                "message",
                encodeWorkerMessage({ kind: "auth", url: "https://auth.openai.com/oauth/authorize" }),
              );
              worker.emit(
                "message",
                encodeWorkerMessage({
                  kind: "result",
                  credentials: { access: "fake", refresh: "fake", expires: 0 },
                }),
              );
            }
          });
          return worker;
        },
      },
    );
    if (outcome === "success") await expect(pending).rejects.toMatchObject({ name: "CodexOAuthCancelled" });
    else
      await expect(pending).rejects.toMatchObject({
        category: outcome === "timeout" ? "timeout" : outcome === "error" ? "sdk-initialization" : "protocol",
      });
    expect(worker.listenerCount("message")).toBe(0);
  }
});
test("login diagnostic leaves refresh worker errors on the legacy contract", async () => {
  let reason: string | undefined;
  const error = await isolatedCodexOAuth(
    { operation: "refresh", credentials: { access: "fake", refresh: "throw", expires: 0 } },
    {
      createWorker(data) {
        const worker = fakeWorker(data);
        worker.on("message", (raw) => {
          const frame = decodeWorkerMessage(raw);
          if (frame.kind === "error") reason = frame.reason;
        });
        return worker;
      },
    },
  ).catch((error) => error);
  expect(reason).toBe("failed");
  expect(error.message).toBe("Codex OAuth failed");
  expect(error.category).toBeUndefined();
  expect(String(error)).not.toContain(CANARY);
});
function fakeWorker(data: unknown, fixtureMode?: string) {
  return new Worker(new URL("./fixtures/codex-oauth-worker.ts", import.meta.url), {
    workerData: { ...(data as object), entry: "fixture", fixtureMode },
    stdout: true,
    stderr: true,
  });
}
function refresh(mode = "ok", options: Partial<CodexOAuthOptions> = {}) {
  return isolatedCodexOAuth(
    { operation: "refresh", credentials: { access: CANARY, refresh: mode, expires: 0 }, ...options },
    { createWorker: fakeWorker },
  );
}
test("fake login and refresh use a worker without changing parent fetch", async () => {
  const original = globalThis.fetch;
  const result = await refresh();
  expect(result.refresh).toBe("fake-rotated");
  let authorized = false;
  const login = await isolatedCodexOAuth(
    {
      operation: "login",
      ui: {
        interactive: true,
        authorize(url) {
          authorized = url.startsWith("https://auth.openai.com/oauth/authorize");
        },
        async readCode({ hidden }) {
          expect(hidden).toBe(true);
          return "ok";
        },
      },
    },
    { createWorker: fakeWorker },
  );
  expect(authorized).toBe(true);
  expect(login.access).toBe("fake-access");
  expect(globalThis.fetch).toBe(original);
});
for (const mode of [
  "egress",
  "http",
  "method",
  "redirect301",
  "redirect302",
  "redirect303",
  "redirect307",
  "redirect308",
  "oversize",
  "oversize-error",
  "throw",
  "error",
  "twice",
  "swallow",
])
  test(`safe worker refusal: ${mode}`, async () => {
    try {
      await refresh(mode);
      throw new Error("expected failure");
    } catch (error) {
      expect(String(error)).not.toContain(CANARY);
      expect(String(error)).toContain("Codex OAuth");
    }
  });
test("callback overrides are refused before worker creation/import", async () => {
  expect(() => assertCodexCallbackHost("0.0.0.0")).toThrow("callback");
  expect(() => assertCodexCallbackHost("localhost")).toThrow("callback");
  const previous = process.env.PI_OAUTH_CALLBACK_HOST;
  process.env.PI_OAUTH_CALLBACK_HOST = "evil.invalid";
  try {
    await expect(refresh()).rejects.toThrow("callback");
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "PI_OAUTH_CALLBACK_HOST");
    else process.env.PI_OAUTH_CALLBACK_HOST = previous;
  }
});
test("login requires explicit interactive UI", async () => {
  await expect(isolatedCodexOAuth({ operation: "login" }, { createWorker: fakeWorker })).rejects.toThrow(
    "interactive",
  );
});
test("hang timeout and caller cancellation terminate worker and remove signal handlers", async () => {
  const counts = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  await expect(refresh("hang", { timeoutMs: 100 })).rejects.toThrow("timed out");
  const controller = new AbortController();
  const pending = refresh("hang", { signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await expect(pending).rejects.toThrow("cancelled");
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(counts);
});
test("SIGINT cancels hanging OAuth, deadline caps refresh", async () => {
  const pending = refresh("hang");
  setTimeout(() => process.emit("SIGINT"), 100);
  await expect(pending).rejects.toThrow("cancelled");
  await expect(refresh("hang", { deadline: Date.now() + 100 })).rejects.toThrow("timed out");
});
test("IPC rejects invalid and secret-bearing messages", () => {
  expect(() => decodeWorkerMessage({ error: CANARY })).toThrow();
  expect(() => decodeWorkerMessage(JSON.stringify({ kind: "error", reason: CANARY }))).toThrow();
  expect(() => decodeWorkerMessage("not JSON")).toThrow();
  expect(() => encodeWorkerMessage({ kind: "auth", url: "https://evil.invalid/" })).toThrow();
});
test("invalid authorization handoffs fail even if the SDK swallows callback errors", async () => {
  let handoffs = 0;
  await expect(
    isolatedCodexOAuth(
      {
        operation: "login",
        ui: {
          interactive: true,
          authorize() {
            handoffs++;
          },
          async readCode() {
            return "ok";
          },
        },
      },
      { createWorker: (data) => fakeWorker(data, "bad-origin") },
    ),
  ).rejects.toThrow("Codex OAuth");
  expect(handoffs).toBe(0);
});
test("worker startup and queued success cannot exceed the caller deadline", async () => {
  await expect(
    isolatedCodexOAuth(
      {
        operation: "refresh",
        credentials: { access: "fake", refresh: "ok", expires: 0 },
        deadline: Date.now() + 20,
      },
      {
        createWorker(data) {
          const worker = fakeWorker(data);
          const until = Date.now() + 70;
          while (Date.now() < until) {}
          return worker;
        },
      },
    ),
  ).rejects.toThrow("timed out");
});
test("IPC accepts exactly 32 KiB of valid JSON and refuses one excess byte", () => {
  const message = {
    kind: "result" as const,
    credentials: { access: "fake-access-é", refresh: "fake-refresh", expires: 0 },
  };
  const json = JSON.stringify(message);
  // Whitespace changes only the byte length, not JSON or schema validity.
  const boundary = json + " ".repeat(32768 - Buffer.byteLength(json));
  const oversized = `${boundary} `;
  expect(Buffer.byteLength(boundary)).toBe(32768);
  expect(Buffer.byteLength(oversized)).toBe(32769);
  expect(JSON.parse(boundary)).toEqual(message);
  expect(JSON.parse(oversized)).toEqual(message);
  expect(decodeWorkerMessage(boundary)).toEqual(message);
  expect(() => decodeWorkerMessage(oversized)).toThrow("Codex OAuth IPC refused");
});
test("parent accepts a schema-valid result at the 32 KiB IPC boundary", async () => {
  await expect(
    isolatedCodexOAuth(
      { operation: "refresh", credentials: { access: "fake", refresh: "ok", expires: 0 } },
      { createWorker: (data) => fakeWorker(data, "ipc-boundary") },
    ),
  ).resolves.toEqual({ access: "fake-access-é", refresh: "fake-refresh", expires: 0 });
});
test("parent refuses malformed and oversized actual worker IPC", async () => {
  for (const mode of ["ipc-oversize", "ipc-invalid"])
    await expect(
      isolatedCodexOAuth(
        { operation: "refresh", credentials: { access: "fake", refresh: "ok", expires: 0 } },
        { createWorker: (data) => fakeWorker(data, mode) },
      ),
    ).rejects.toThrow("Codex OAuth");
});
test("bounded bodies cancel excess success AND error readers and single-use dispatch", async () => {
  for (const status of [200, 400]) {
    let cancelled = false;
    let calls = 0;
    const fake = (async () => {
      calls++;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(65537));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status },
      );
    }) as unknown as typeof fetch;
    const bounded = createOAuthFetch(fake);
    await expect(bounded("https://auth.openai.com/oauth/token", { method: "POST" })).rejects.toThrow();
    expect(cancelled).toBe(true);
    await expect(bounded("https://auth.openai.com/oauth/token", { method: "POST" })).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

test("authorization URLs fail closed without exposing malformed input", () => {
  for (const url of [
    CANARY,
    "http://auth.openai.com/oauth/authorize",
    "https://auth.openai.com.evil.invalid/oauth/authorize",
    "https://user:pass@auth.openai.com/oauth/authorize",
    "https://auth.openai.com/oauth/authorize#fragment",
  ]) {
    try {
      assertCodexAuthorizationUrl(url);
      throw new Error("expected refusal");
    } catch (error) {
      expect(String(error)).toContain("Codex OAuth");
      expect(String(error)).not.toContain(CANARY);
    }
  }
});
test("login and refresh production timeouts cannot be extended", async () => {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, delay: number) => {
    delays.push(delay);
    return original(handler, 25);
  }) as typeof setTimeout);
  try {
    await expect(refresh("hang", { timeoutMs: 900000 })).rejects.toThrow("timed out");
    await expect(
      isolatedCodexOAuth(
        {
          operation: "login",
          timeoutMs: 900000,
          ui: {
            interactive: true,
            authorize() {},
            async readCode() {
              return "hang";
            },
          },
        },
        { createWorker: fakeWorker },
      ),
    ).rejects.toThrow("timed out");
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThan(59000);
    expect(delays[0]).toBeLessThanOrEqual(60000);
    expect(delays[1]).toBeGreaterThan(299000);
    expect(delays[1]).toBeLessThanOrEqual(300000);
  } finally {
    spy.mockRestore();
  }
});
for (const mode of ["manual", "manual-shared"])
  test(`manual input completes with a listening callback and no browser callback: ${mode}`, async () => {
    let prompts = 0;
    let port = 0;
    const result = await isolatedCodexOAuth(
      {
        operation: "login",
        timeoutMs: 10_000,
        ui: {
          interactive: true,
          authorize() {},
          async readCode({ hidden, signal }) {
            expect(hidden).toBe(true);
            expect(signal.aborted).toBe(false);
            prompts++;
            return "ok";
          },
        },
      },
      {
        createWorker(data) {
          const worker = fakeWorker(data, mode);
          worker.stdout?.on("data", (chunk: Buffer) => {
            const match = chunk.toString().match(/callback-port:(\d+)/);
            if (match) port = Number(match[1]);
          });
          return worker;
        },
      },
    );
    expect(result.refresh).toBe("fake-rotated");
    expect(prompts).toBe(1);
    expect(port).toBeGreaterThan(0);
    const server = createServer();
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
    } finally {
      server.close();
      await once(server, "close");
    }
  }, 15_000);

test("cancelled hidden input releases the owner UI and never accepts a late code", async () => {
  let released = false;
  let uiSignal: AbortSignal | undefined;
  const controller = new AbortController();
  await expect(
    isolatedCodexOAuth(
      {
        operation: "login",
        timeoutMs: 10_000,
        signal: controller.signal,
        ui: {
          interactive: true,
          authorize() {},
          readCode({ hidden, signal }) {
            expect(hidden).toBe(true);
            uiSignal = signal;
            return new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  released = true;
                  resolve(CANARY);
                },
                { once: true },
              );
              // Cancel only after hidden input owns its abort listener, not after a startup guess.
              controller.abort();
            });
          },
        },
      },
      { createWorker: (data) => fakeWorker(data, "manual-slow") },
    ),
  ).rejects.toThrow("cancelled");
  expect(released).toBe(true);
  expect(uiSignal?.aborted).toBe(true);
}, 15_000);
test("termination closes a hanging SDK callback server before caller completion", async () => {
  let port = 0;
  let worker: Worker | undefined;
  let exited = false;
  const controller = new AbortController();
  await expect(
    isolatedCodexOAuth(
      {
        operation: "refresh",
        credentials: { access: "fake", refresh: "hang", expires: 0 },
        timeoutMs: 10_000,
        signal: controller.signal,
      },
      {
        createWorker(data) {
          worker = fakeWorker(data, "slow");
          worker.once("exit", () => {
            exited = true;
          });
          worker.stdout?.on("data", (chunk: Buffer) => {
            const match = chunk.toString().match(/callback-port:(\d+)/);
            if (match) {
              port = Number(match[1]);
              controller.abort();
            }
          });
          return worker;
        },
      },
    ),
  ).rejects.toThrow("cancelled");
  expect(port).toBeGreaterThan(0);
  expect(exited).toBe(true);
  expect(worker?.listenerCount("message")).toBe(0);
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  server.close();
  await once(server, "close");
}, 15_000);
test("egress and method violations never reach native fetch, including a second dispatch", async () => {
  for (const [url, method] of [
    ["https://evil.invalid/oauth/token", "POST"],
    ["http://auth.openai.com/oauth/token", "POST"],
    ["https://auth.openai.com/oauth/token?secret=canary", "POST"],
    ["https://auth.openai.com/oauth/token", "GET"],
  ] as const) {
    let calls = 0;
    const fake = (async () => {
      calls++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const bounded = createOAuthFetch(fake);
    await expect(bounded(url, { method })).rejects.toThrow("Codex OAuth");
    await expect(bounded("https://auth.openai.com/oauth/token", { method: "POST" })).rejects.toThrow(
      "Codex OAuth",
    );
    expect(calls).toBe(0);
  }
});
test("every redirect status cancels the response and never forwards token bodies", async () => {
  for (const status of [300, 301, 302, 303, 304, 305, 306, 307, 308, 399]) {
    let calls = 0;
    let cancelled = false;
    const response =
      status === 304
        ? new Response(null, { status })
        : new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
            { status, headers: { location: "https://evil.invalid/" } },
          );
    const fake = (async (_request: unknown, init?: RequestInit) => {
      calls++;
      expect(init?.redirect).toBe("manual");
      return response;
    }) as typeof fetch;
    const bounded = createOAuthFetch(fake);
    await expect(
      bounded("https://auth.openai.com/oauth/token", { method: "POST", body: CANARY }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
    if (status !== 304) expect(cancelled).toBe(true);
  }
});
test("exactly 64 KiB success and error bodies are accepted", async () => {
  for (const status of [200, 400]) {
    const fake = (async () => new Response("x".repeat(65536), { status })) as unknown as typeof fetch;
    const response = await createOAuthFetch(fake)("https://auth.openai.com/oauth/token", { method: "POST" });
    expect(response.status).toBe(status);
    expect((await response.text()).length).toBe(65536);
  }
});
