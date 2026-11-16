import { describe, expect, test } from "bun:test";
import {
  OpenAICompatibleAbortError,
  OpenAICompatibleHttpError,
  OpenAICompatibleNetworkError,
  OpenAICompatibleProtocolError,
  OpenAICompatibleRedirectError,
  complete,
} from "../src/runner/openai-compatible.ts";
import { fakeServer } from "./runner-contract/fake-server.ts";

const body = { model: "test", messages: [{ role: "user", content: "hello" }] };
const response = (extra: Record<string, unknown> = {}) =>
  Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], ...extra });

describe("openai-compatible transport", () => {
  test("posts to a base /v1 path and reads key per request", async () => {
    const seen: Array<{ path: string; auth: string | null; body: unknown }> = [];
    const server = fakeServer(async (request) => {
      seen.push({
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
        body: await request.json(),
      });
      return response({
        usage: {
          prompt_tokens: 3,
          completion_tokens: 2,
          prompt_cache_hit_tokens: 1,
          completion_tokens_details: { reasoning_tokens: 4 },
        },
        provider: "provider\nname",
        cost_reported: 0.25,
      });
    });
    const previous = process.env.REVU_TEST_KEY;
    try {
      process.env.REVU_TEST_KEY = "first";
      const first = await complete({ baseUrl: `${server.baseUrl}/v1`, apiKeyEnv: "REVU_TEST_KEY" }, body);
      process.env.REVU_TEST_KEY = "second";
      await complete({ baseUrl: `${server.baseUrl}/v1`, apiKeyEnv: "REVU_TEST_KEY" }, body);
      expect(first).toEqual({
        content: "ok",
        finish_reason: "stop",
        usage: { prompt_tokens: 3, completion_tokens: 2, cached_tokens: 1, reasoning_tokens: 4 },
        usage_fields: [
          "completion_tokens",
          "completion_tokens_details.reasoning_tokens",
          "prompt_cache_hit_tokens",
          "prompt_tokens",
        ],
        usage_fields_other: 0,
        provider: "provider?name",
        cost_reported: 0.25,
      });
      expect(seen).toEqual([
        { path: "/v1/chat/completions", auth: "Bearer first", body },
        { path: "/v1/chat/completions", auth: "Bearer second", body },
      ]);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "REVU_TEST_KEY");
      else process.env.REVU_TEST_KEY = previous;
      server.stop();
    }
  });

  test("requires configured HTTPS credentials before requesting", async () => {
    await expect(complete({ baseUrl: "https://example.invalid" }, body)).rejects.toThrow(
      "API key is required",
    );
  });

  test("refuses redirects without retaining Location", async () => {
    let server: ReturnType<typeof fakeServer>;
    server = fakeServer(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: `${server.baseUrl}/elsewhere?secret=sentinel` },
        }),
    );
    try {
      const error = await complete({ baseUrl: server.baseUrl }, body).then(
        () => new Error("expected failure"),
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(OpenAICompatibleRedirectError);
      expect(error).toMatchObject({ kind: "redirect", retryable: false });
      expect(JSON.stringify(error)).not.toContain("sentinel");
    } finally {
      server.stop();
    }
  });

  test("rejects malformed success and invalid provider cost", async () => {
    const server = fakeServer(() => Response.json({ choices: [] }));
    try {
      const error = await complete({ baseUrl: server.baseUrl }, body).then(
        () => new Error("expected failure"),
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(OpenAICompatibleProtocolError);
      expect(error).toMatchObject({ kind: "protocol", retryable: false });
    } finally {
      server.stop();
    }
    const malformedTool = fakeServer(() =>
      Response.json({
        choices: [{ message: { content: null, tool_calls: "bad" }, finish_reason: "tool_calls" }],
      }),
    );
    try {
      await expect(complete({ baseUrl: malformedTool.baseUrl }, body)).rejects.toThrow(
        "malformed chat completion response",
      );
    } finally {
      malformedTool.stop();
    }
    const invalid = fakeServer(() => response({ cost_reported: -1 }));
    try {
      await expect(complete({ baseUrl: invalid.baseUrl }, body)).rejects.toThrow(
        "malformed chat completion response",
      );
    } finally {
      invalid.stop();
    }
  });

  test("bounds oversized success bodies as protocol failures", async () => {
    const server = fakeServer(() => new Response("x".repeat(8 * 1024 * 1024 + 1)));
    try {
      const error = await complete({ baseUrl: server.baseUrl }, body).then(
        () => new Error("expected failure"),
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(OpenAICompatibleProtocolError);
      expect(error).toMatchObject({ kind: "protocol", retryable: false });
      expect((error as Error).message).toBe("response body exceeds 8 MiB");
    } finally {
      server.stop();
    }
  });

  test("bounds and redacts raw, encoded, and JSON-escaped provider keys", async () => {
    const key = 'sentinel/"\\\n';
    const encoded = encodeURIComponent(key);
    const escaped = JSON.stringify(key).slice(1, -1);
    const server = fakeServer(() =>
      Response.json(
        { error: { message: `${key} ${encoded} ${escaped} Bearer another-secret ${"x".repeat(1_000)}` } },
        { status: 429 },
      ),
    );
    const previous = process.env.REVU_TEST_KEY;
    try {
      process.env.REVU_TEST_KEY = key;
      const error = await complete({ baseUrl: server.baseUrl, apiKeyEnv: "REVU_TEST_KEY" }, body).then(
        () => new Error("expected failure"),
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(OpenAICompatibleHttpError);
      expect(error).toMatchObject({ kind: "http", status: 429, retryable: true });
      const message = (error as Error).message;
      const serialized = JSON.stringify(error);
      for (const form of [key, encoded, escaped, "another-secret"]) {
        expect(message).not.toContain(form);
        expect(serialized).not.toContain(form);
        for (const value of Object.values(error as object)) expect(String(value)).not.toContain(form);
      }
      expect(message).toMatch(/request failed \(429\):/);
      expect(message.length).toBeLessThanOrEqual(525);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "REVU_TEST_KEY");
      else process.env.REVU_TEST_KEY = previous;
      server.stop();
    }
  });

  test("exposes retry status and bounded Retry-After without retrying", async () => {
    const cases = [
      [429, "17", true],
      [503, "Wed, 21 Oct 2015 07:28:00 GMT", true],
      [400, undefined, false],
    ] as const;
    for (const [status, retryAfter, retryable] of cases) {
      const server = fakeServer(() =>
        Response.json(
          { error: { message: "provider failure" } },
          { status, headers: retryAfter ? { "retry-after": retryAfter } : {} },
        ),
      );
      try {
        const error = await complete({ baseUrl: server.baseUrl }, body).then(
          () => new Error("expected failure"),
          (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(OpenAICompatibleHttpError);
        expect(error).toMatchObject({ kind: "http", status, retryable, retryAfter });
      } finally {
        server.stop();
      }
    }
  });

  test("distinguishes intentional aborts from network failures", async () => {
    const server = fakeServer(() => new Promise<Response>(() => {}));
    const controller = new AbortController();
    try {
      const request = complete({ baseUrl: server.baseUrl }, body, controller.signal);
      controller.abort();
      await expect(request).rejects.toBeInstanceOf(OpenAICompatibleAbortError);
    } finally {
      server.stop();
    }
    const stopped = fakeServer(() => response());
    const baseUrl = stopped.baseUrl;
    stopped.stop();
    await expect(complete({ baseUrl }, body)).rejects.toBeInstanceOf(OpenAICompatibleNetworkError);
  });

  test("normalizes response stream failures after headers", async () => {
    const original = globalThis.fetch;
    const previous = process.env.REVU_TEST_KEY;
    const sentinel = "provider-stream-sentinel";
    process.env.REVU_TEST_KEY = "stream-test-key";
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode("{"));
            stream.error(new Error(sentinel));
          },
        }),
      )) as unknown as typeof fetch;
    try {
      const error = await complete(
        { baseUrl: "https://example.test", apiKeyEnv: "REVU_TEST_KEY" },
        body,
      ).then(
        () => new Error("expected failure"),
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(OpenAICompatibleNetworkError);
      expect((error as Error).message).not.toContain(sentinel);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "REVU_TEST_KEY");
      else process.env.REVU_TEST_KEY = previous;
      globalThis.fetch = original;
    }
  });

  test("normalizes aborted response stream failures as aborts", async () => {
    const original = globalThis.fetch;
    const previous = process.env.REVU_TEST_KEY;
    const controller = new AbortController();
    process.env.REVU_TEST_KEY = "stream-test-key";
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            controller.abort();
            stream.error(new Error("provider-stream-sentinel"));
          },
        }),
      )) as unknown as typeof fetch;
    try {
      await expect(
        complete({ baseUrl: "https://example.test", apiKeyEnv: "REVU_TEST_KEY" }, body, controller.signal),
      ).rejects.toBeInstanceOf(OpenAICompatibleAbortError);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "REVU_TEST_KEY");
      else process.env.REVU_TEST_KEY = previous;
      globalThis.fetch = original;
    }
  });

  test("loopback HTTP fails closed with every hostile proxy environment variable", async () => {
    const requests: Array<{ target: string; auth: string | null }> = [];
    const endpoint = fakeServer((request) => {
      requests.push({ target: "endpoint", auth: request.headers.get("authorization") });
      return response();
    });
    const proxy = fakeServer((request) => {
      requests.push({ target: "proxy", auth: request.headers.get("authorization") });
      return response();
    });
    const key = "REVU_TEST_KEY";
    const proxyNames = [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ] as const;
    const environmentNames = [...proxyNames, "NO_PROXY", "no_proxy", key];
    const previous = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
    try {
      // Inherited exact-host bypasses must not disable these hostile-proxy cases.
      for (const name of environmentNames) Reflect.deleteProperty(process.env, name);
      process.env[key] = "sentinel-key";
      for (const name of proxyNames) {
        process.env[name] = proxy.baseUrl;
        await expect(complete({ baseUrl: endpoint.baseUrl, apiKeyEnv: key }, body)).rejects.toThrow(
          "loopback HTTP is blocked",
        );
        Reflect.deleteProperty(process.env, name);
      }
      expect(requests).toEqual([]);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
      endpoint.stop();
      proxy.stop();
    }
  });

  test("accepts localhost from directly constructed transport endpoints", async () => {
    const requests: Array<{ auth: string | null }> = [];
    const server = fakeServer((request) => {
      requests.push({ auth: request.headers.get("authorization") });
      return response();
    });
    const previous = process.env.REVU_TEST_KEY;
    const proxyKeys = [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ];
    const proxyValues = proxyKeys.map((name) => process.env[name]);
    for (const name of proxyKeys) Reflect.deleteProperty(process.env, name);
    try {
      process.env.REVU_TEST_KEY = "sentinel-key";
      const { port } = new URL(server.baseUrl);
      await complete({ baseUrl: `http://localhost:${port}`, apiKeyEnv: "REVU_TEST_KEY" }, body);
      expect(requests).toEqual([{ auth: "Bearer sentinel-key" }]);
    } finally {
      proxyKeys.forEach((name, index) => {
        const value = proxyValues[index];
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
      if (previous === undefined) Reflect.deleteProperty(process.env, "REVU_TEST_KEY");
      else process.env.REVU_TEST_KEY = previous;
      server.stop();
    }
  });
});
