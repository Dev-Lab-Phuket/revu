import { describe, expect, test } from "bun:test";
import { completeAnthropic } from "../src/runner/anthropic.ts";
import {
  OpenAICompatibleAbortError,
  OpenAICompatibleHttpError,
  OpenAICompatibleNetworkError,
  OpenAICompatibleProtocolError,
  OpenAICompatibleRedirectError,
} from "../src/runner/openai-compatible.ts";
import { fakeServer } from "./runner-contract/fake-server.ts";

const body = { model: "claude-test", max_tokens: 100, messages: [{ role: "user", content: "hello" }] };
const message = (extra: Record<string, unknown> = {}) =>
  Response.json({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 2, output_tokens: 4 },
    ...extra,
  });
function restore(name: string, value: string | undefined) {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

describe("Anthropic Messages transport", () => {
  test("posts Messages path, headers/body, rereads key, permits unauthenticated loopback", async () => {
    const seen: Array<{ path: string; key: string | null; version: string | null; body: unknown }> = [];
    const server = fakeServer(async (request) => {
      seen.push({
        path: new URL(request.url).pathname,
        key: request.headers.get("x-api-key"),
        version: request.headers.get("anthropic-version"),
        body: await request.json(),
      });
      return message();
    });
    const previous = process.env.REVU_ANTHROPIC_KEY;
    try {
      process.env.REVU_ANTHROPIC_KEY = "first";
      await completeAnthropic({ baseUrl: server.baseUrl, apiKeyEnv: "REVU_ANTHROPIC_KEY" }, body);
      process.env.REVU_ANTHROPIC_KEY = "second";
      await completeAnthropic(
        { baseUrl: `${server.baseUrl}/ignored`, apiKeyEnv: "REVU_ANTHROPIC_KEY" },
        body,
      );
      await completeAnthropic({ baseUrl: server.baseUrl }, body);
      expect(seen).toEqual([
        { path: "/v1/messages", key: "first", version: "2023-06-01", body },
        { path: "/ignored/v1/messages", key: "second", version: "2023-06-01", body },
        { path: "/v1/messages", key: null, version: "2023-06-01", body },
      ]);
    } finally {
      restore("REVU_ANTHROPIC_KEY", previous);
      server.stop();
    }
  });
  test("joins root, terminal v1, and proxy prefixes without duplicate versions", async () => {
    const paths: string[] = [];
    const server = fakeServer((request) => {
      paths.push(new URL(request.url).pathname);
      return message();
    });
    try {
      for (const { baseUrl, path } of [
        { baseUrl: server.baseUrl, path: "/v1/messages" },
        { baseUrl: `${server.baseUrl}/v1`, path: "/v1/messages" },
        { baseUrl: `${server.baseUrl}/v1/`, path: "/v1/messages" },
        { baseUrl: `${server.baseUrl}/anthropic`, path: "/anthropic/v1/messages" },
      ]) {
        await completeAnthropic({ baseUrl }, body);
        expect(paths.at(-1)).toBe(path);
      }
    } finally {
      server.stop();
    }
  });
  test("rejects insecure and missing HTTPS credentials without network", async () => {
    await expect(completeAnthropic({ baseUrl: "https://example.invalid" }, body)).rejects.toThrow(
      "API key is required",
    );
    const previous = process.env.MISSING_ANTHROPIC_KEY;
    Reflect.deleteProperty(process.env, "MISSING_ANTHROPIC_KEY");
    try {
      await expect(
        completeAnthropic({ baseUrl: "https://example.invalid", apiKeyEnv: "MISSING_ANTHROPIC_KEY" }, body),
      ).rejects.toThrow("API key is required");
    } finally {
      restore("MISSING_ANTHROPIC_KEY", previous);
    }
    await expect(completeAnthropic({ baseUrl: "http://example.invalid" }, body)).rejects.toThrow(
      "endpoint must use HTTPS or loopback HTTP",
    );
  });
  test("refuses redirects, oversized responses, and malformed messages", async () => {
    let redirect: ReturnType<typeof fakeServer>;
    redirect = fakeServer(() => new Response(null, { status: 302, headers: { location: redirect.baseUrl } }));
    const oversized = fakeServer(() => new Response("x".repeat(8 * 1024 * 1024 + 1)));
    try {
      await expect(completeAnthropic({ baseUrl: redirect.baseUrl }, body)).rejects.toBeInstanceOf(
        OpenAICompatibleRedirectError,
      );
      await expect(completeAnthropic({ baseUrl: oversized.baseUrl }, body)).rejects.toThrow(
        "response body exceeds 8 MiB",
      );
      for (const extra of [
        { type: "wrong" },
        { content: [{ type: "unknown" }] },
        { content: [{ type: "text" }] },
        { stop_reason: "pause_turn" },
        { content: [{ type: "tool_use", id: "t", name: "tool", input: {} }], stop_reason: "max_tokens" },
        { stop_reason: "model_context_window_exceeded" },
      ]) {
        const server = fakeServer(() => message(extra));
        try {
          await expect(completeAnthropic({ baseUrl: server.baseUrl }, body)).rejects.toBeInstanceOf(
            OpenAICompatibleProtocolError,
          );
        } finally {
          server.stop();
        }
      }
      const malformed = fakeServer(() => new Response("{"));
      try {
        await expect(completeAnthropic({ baseUrl: malformed.baseUrl }, body)).rejects.toBeInstanceOf(
          OpenAICompatibleProtocolError,
        );
      } finally {
        malformed.stop();
      }
    } finally {
      redirect.stop();
      oversized.stop();
    }
  });

  test("rejects text-only max_tokens responses as incomplete", async () => {
    const server = fakeServer(() => message({ stop_reason: "max_tokens" }));
    try {
      const error = await completeAnthropic({ baseUrl: server.baseUrl }, body).then(
        () => new Error("expected failure"),
        (value: unknown) => value,
      );
      expect(error).toBeInstanceOf(OpenAICompatibleProtocolError);
      expect((error as Error).message).toBe("incomplete Anthropic message response");
    } finally {
      server.stop();
    }
  });
  test("parses native errors, redacts secrets, and exposes retries", async () => {
    const key = 'sentinel/"\\\n';
    const forms = [
      key,
      encodeURIComponent(key),
      JSON.stringify(key).slice(1, -1),
      "Bearer [REDACTED:Bearer token]",
    ];
    const previous = process.env.REVU_ANTHROPIC_KEY;
    process.env.REVU_ANTHROPIC_KEY = key;
    try {
      for (const [status, retryAfter, retryable] of [
        [429, "17", true],
        [529, undefined, true],
        [503, undefined, true],
        [400, undefined, false],
      ] as const) {
        const server = fakeServer(() =>
          Response.json(
            { type: "error", error: { type: "invalid_request_error", message: forms.join(" ") } },
            { status, headers: retryAfter ? { "retry-after": retryAfter } : {} },
          ),
        );
        try {
          const error = await completeAnthropic(
            { baseUrl: server.baseUrl, apiKeyEnv: "REVU_ANTHROPIC_KEY" },
            body,
          ).then(
            () => new Error("expected failure"),
            (value: unknown) => value,
          );
          expect(error).toBeInstanceOf(OpenAICompatibleHttpError);
          expect(error).toMatchObject({ kind: "http", status, retryable, retryAfter });
          const errorText = `${(error as Error).message} ${JSON.stringify(error)}`;
          for (const form of forms) expect(errorText).not.toContain(form);
        } finally {
          server.stop();
        }
      }
    } finally {
      restore("REVU_ANTHROPIC_KEY", previous);
    }
  });
  test("classifies aborts and network failures", async () => {
    const server = fakeServer(() => new Promise<Response>(() => {}));
    const controller = new AbortController();
    try {
      const request = completeAnthropic({ baseUrl: server.baseUrl }, body, controller.signal);
      controller.abort();
      await expect(request).rejects.toBeInstanceOf(OpenAICompatibleAbortError);
    } finally {
      server.stop();
    }
    const stopped = fakeServer(() => message());
    const baseUrl = stopped.baseUrl;
    stopped.stop();
    await expect(completeAnthropic({ baseUrl }, body)).rejects.toBeInstanceOf(OpenAICompatibleNetworkError);
  });
  test("preserves raw block order and maps complete/incomplete usage", async () => {
    const blocks = [
      { type: "thinking", thinking: "reason" },
      { type: "text", text: "one" },
      { type: "tool_use", id: "call_1", name: "lookup", input: "not-an-object", extra: true },
      { type: "redacted_thinking", data: "ciphertext" },
      { type: "text", text: "two" },
    ];
    const server = fakeServer(() => message({ content: blocks }));
    try {
      await expect(completeAnthropic({ baseUrl: server.baseUrl }, body)).resolves.toEqual({
        text: "onetwo",
        tool_calls: [{ id: "call_1", name: "lookup", input: "not-an-object" }],
        content: blocks,
        stop_reason: "end_turn",
        usage: { input: 3, cache_read: 1, cache_write: 2, output: 4, reasoning: 0 },
        usageComplete: true,
        provider: "anthropic",
      });
    } finally {
      server.stop();
    }
    for (const usage of [
      undefined,
      { input_tokens: null, cache_read_input_tokens: 1, cache_creation_input_tokens: 2, output_tokens: 4 },
      { input_tokens: -1, cache_read_input_tokens: 1, cache_creation_input_tokens: 2, output_tokens: 4 },
      {
        input_tokens: Number.POSITIVE_INFINITY,
        cache_read_input_tokens: 1,
        cache_creation_input_tokens: 2,
        output_tokens: 4,
      },
    ]) {
      const incomplete = fakeServer(() => message({ usage }));
      try {
        expect((await completeAnthropic({ baseUrl: incomplete.baseUrl }, body)).usageComplete).toBeFalse();
      } finally {
        incomplete.stop();
      }
    }
  });
  test("fails closed before fetch for every loopback proxy variable", async () => {
    const requests: Array<{ key: string | null }> = [];
    const endpoint = fakeServer((request) => {
      requests.push({ key: request.headers.get("x-api-key") });
      return message();
    });
    const proxy = fakeServer((request) => {
      requests.push({ key: request.headers.get("x-api-key") });
      return message();
    });
    const key = "REVU_ANTHROPIC_KEY";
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
      process.env[key] = "anthropic-key-sentinel";
      for (const name of proxyNames) {
        process.env[name] = proxy.baseUrl.replace("http://", "http://anthropic-proxy-sentinel@");
        const error = await completeAnthropic({ baseUrl: endpoint.baseUrl, apiKeyEnv: key }, body).then(
          () => new Error("expected failure"),
          (value: unknown) => value,
        );
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("loopback HTTP is blocked");
        const errorText = `${(error as Error).message} ${JSON.stringify(error)}`;
        expect(errorText).not.toContain("anthropic-key-sentinel");
        expect(errorText).not.toContain("anthropic-proxy-sentinel");
        Reflect.deleteProperty(process.env, name);
      }
      expect(requests).toEqual([]);
    } finally {
      for (const [name, value] of Object.entries(previous)) restore(name, value);
      endpoint.stop();
      proxy.stop();
    }
  });
});
