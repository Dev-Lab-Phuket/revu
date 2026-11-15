import { expect, test } from "bun:test";
import { CODEX_RESPONSES_URL } from "../src/runner/codex-capabilities.ts";
import { createCodexFetch, encodeCodexRequest, projectCodexMessage } from "../src/runner/openai-codex.ts";

const token = "fake-access-secret";
const request = {
  model: "gpt-5.4",
  instructions: "registry exact",
  messages: [],
  tools: [
    {
      name: "read_file",
      description: "read",
      parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
    },
  ],
  sessionId: "run-model-variant-key",
  accessToken: token,
  toolChoice: "auto" as const,
};
const wire = {
  model: request.model,
  instructions: request.instructions,
  tools: request.tools.map((t) => ({ ...t, type: "function", strict: null })),
  prompt_cache_key: request.sessionId,
  input: [],
  stream: true,
  store: false,
  tool_choice: "auto",
  parallel_tool_calls: true,
  include: ["reasoning.encrypted_content"],
  text: { verbosity: "low" },
};
for (const body of ["upstream failure", "<html>upstream failure</html>"])
  for (const [status, retry, code] of [
    [401, undefined, "auth"],
    [403, undefined, "auth"],
    [429, "2", "rate_limit"],
    [429, undefined, "quota_uncertain"],
    [502, undefined, "http"],
    [503, undefined, "http"],
  ] as const)
    test(`non-JSON HTTP ${status} preserves status classification ${retry}`, async () => {
      const guarded = createCodexFetch(
        request,
        (async () =>
          new Response(body, {
            status,
            headers: retry === undefined ? {} : { "retry-after": retry },
          })) as unknown as typeof fetch,
      );
      await expect(guarded.fetch(CODEX_RESPONSES_URL, init())).rejects.toMatchObject({
        code,
        status,
        retryAfterMs: retry === undefined ? undefined : 2000,
      });
    });
const init = () => ({
  method: "POST",
  headers: {
    authorization: `Bearer ${token}`,
    accept: "text/event-stream",
    "content-type": "application/json",
  },
  body: JSON.stringify(wire),
});
for (const model of ["gpt-5.4", "gpt-5.6-luna"])
  for (const mutate of [
    (body: Record<string, unknown>) => {
      body.instructions = "SDK harness prompt";
    },
    (body: Record<string, unknown>) => {
      body.tools = [{ type: "web_search" }];
    },
    (body: Record<string, unknown>) => {
      body.prompt_cache_key = "unscoped";
    },
    (body: Record<string, unknown>) => {
      body.provider = "override";
    },
    (body: Record<string, unknown>) => {
      body.model = "gpt-5.6-made-up";
    },
    (body: Record<string, unknown>) => {
      body.max_output_tokens = 1;
    },
  ])
    test("payload mutation is refused before native dispatch", async () => {
      let calls = 0;
      const guarded = createCodexFetch({ ...request, model }, (async () => {
        calls++;
        return new Response();
      }) as unknown as typeof fetch);
      const body: Record<string, unknown> = structuredClone({ ...wire, model });
      mutate(body);
      await expect(
        guarded.fetch(CODEX_RESPONSES_URL, { ...init(), body: JSON.stringify(body) }),
      ).rejects.toMatchObject({ code: "policy" });
      expect(calls).toBe(0);
    });
for (const change of [
  { url: "https://chatgpt.com/other" },
  { method: "GET" },
  {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "text/event-stream",
      "content-type": "application/json",
      "x-provider-override": "secret",
    },
  },
])
  test("fixed egress policy refuses URL/method/header overrides", async () => {
    let calls = 0;
    const guarded = createCodexFetch(request, (async () => {
      calls++;
      return new Response();
    }) as unknown as typeof fetch);
    await expect(
      guarded.fetch("url" in change ? (change.url ?? CODEX_RESPONSES_URL) : CODEX_RESPONSES_URL, {
        ...init(),
        ...change,
      }),
    ).rejects.toMatchObject({ code: "policy" });
    expect(calls).toBe(0);
  });
test("dispatch acknowledgement follows payload validation and precedes network failure", async () => {
  for (const valid of [false, true]) {
    let acknowledged = false;
    let calls = 0;
    const guarded = createCodexFetch(
      request,
      (async () => {
        calls++;
        expect(acknowledged).toBe(true);
        throw new Error("offline network failure");
      }) as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      () => {
        acknowledged = true;
      },
    );
    await expect(
      guarded.fetch(CODEX_RESPONSES_URL, {
        ...init(),
        body: JSON.stringify({ ...wire, instructions: valid ? request.instructions : "refused" }),
      }),
    ).rejects.toMatchObject({ code: valid ? "network" : "policy" });
    expect(acknowledged).toBe(valid);
    expect(calls).toBe(valid ? 1 : 0);
  }
});

test("encoder preserves registry, JSON schemas, SSE, auth and scoped identity", () => {
  const encoded = encodeCodexRequest(request);
  expect(encoded.context.systemPrompt).toBe(request.instructions);
  expect(encoded.context.tools).toEqual(request.tools);
  expect(encoded.options).toMatchObject({ apiKey: token, transport: "sse", sessionId: request.sessionId });
  expect(() => encodeCodexRequest({ ...request, accessToken: "" })).toThrow();
});
test("advertised Luna descriptor preserves exact identity with inert unknown limits", () => {
  const encoded = encodeCodexRequest({ ...request, model: "gpt-5.6-luna", reasoningEffort: "low" });
  expect(encoded.model).toEqual({
    id: "gpt-5.6-luna",
    name: "gpt-5.6-luna",
    reasoning: true,
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    input: ["text"],
    contextWindow: 0,
    maxTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  expect(encoded.options.reasoningEffort).toBe("low");
  expect(Object.hasOwn(encoded.options, "maxTokens")).toBe(false);
  expect(() => encodeCodexRequest({ ...request, model: "gpt-5.6-made-up" })).toThrow();
  expect(() => encodeCodexRequest({ ...request, model: "GPT-5.6-LUNA" })).toThrow();
});
test("single physical dispatch with fixed headers and manual redirects", async () => {
  let calls = 0;
  const native = (async (input: string | Request | URL, options?: RequestInit) => {
    calls++;
    expect(String(input)).toBe(CODEX_RESPONSES_URL);
    expect(options?.redirect).toBe("manual");
    expect(new Headers(options?.headers).get("originator")).toBe("revu");
    return new Response(
      'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as unknown as typeof fetch;
  const guarded = createCodexFetch(request, native);
  await (await guarded.fetch(CODEX_RESPONSES_URL, init())).text();
  await expect(guarded.fetch(CODEX_RESPONSES_URL, init())).rejects.toMatchObject({ code: "policy" });
  expect(calls).toBe(1);
});
for (const [status, code] of [
  [401, "auth"],
  [403, "auth"],
  [429, "quota_uncertain"],
  [503, "http"],
  [307, "redirect"],
  [308, "redirect"],
] as const)
  test(`HTTP safe failure ${status}`, async () => {
    const guarded = createCodexFetch(
      request,
      (async () => new Response(`{"error":{"message":"${token}"}}`, { status })) as unknown as typeof fetch,
    );
    try {
      await guarded.fetch(CODEX_RESPONSES_URL, init());
      throw new Error("expected failure");
    } catch (e) {
      expect(e).toMatchObject({ code });
      expect(JSON.stringify(e)).not.toContain(token);
    }
  });
for (const retry of ["-1", "+1"])
  for (const sse of [false, true])
    test(`signed Retry-After ${retry}${sse ? " SSE" : " HTTP"} fails closed`, async () => {
      let calls = 0;
      const guarded = createCodexFetch(request, (async () => {
        calls++;
        return new Response(sse ? 'data: {"type":"error","code":"rate_limit_exceeded"}\n\n' : "{}", {
          status: sse ? 200 : 429,
          headers: {
            "retry-after": retry,
            "content-type": sse ? "text/event-stream" : "application/json",
          },
        });
      }) as unknown as typeof fetch);
      await expect(
        (async () => {
          const response = await guarded.fetch(CODEX_RESPONSES_URL, init());
          await response.text();
        })(),
      ).rejects.toMatchObject({ code: "quota_uncertain", retryable: false, retryAfterMs: undefined });
      expect(calls).toBe(1);
    });
test("Retry-After expiry during HTTP error body consumption stays retryable", async () => {
  const originalNow = Date.now;
  let now = 1700000000000;
  Date.now = () => now;
  try {
    const retry = new Date(now + 1000).toUTCString();
    const guarded = createCodexFetch(
      request,
      (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              now += 2000;
              c.enqueue(new TextEncoder().encode('{"error":{"code":"rate_limit_exceeded"}}'));
              c.close();
            },
          }),
          { status: 429, headers: { "retry-after": retry } },
        )) as unknown as typeof fetch,
    );
    await expect(guarded.fetch(CODEX_RESPONSES_URL, init())).rejects.toMatchObject({
      code: "rate_limit",
      retryable: true,
      retryAfterMs: 0,
    });
  } finally {
    Date.now = originalNow;
  }
});
test("network and abort are typed without raw causes", async () => {
  const guarded = createCodexFetch(request, (async () => {
    throw new Error(token);
  }) as unknown as typeof fetch);
  await expect(guarded.fetch(CODEX_RESPONSES_URL, init())).rejects.toMatchObject({ code: "network" });
  const controller = new AbortController();
  controller.abort();
  const aborted = createCodexFetch(
    request,
    (async () => {
      throw new Error(token);
    }) as unknown as typeof fetch,
    controller.signal,
  );
  await expect(aborted.fetch(CODEX_RESPONSES_URL, init())).rejects.toMatchObject({ code: "abort" });
});
test("native continuation keeps signatures/IDs and strips SDK money/diagnostics", () => {
  const message = projectCodexMessage(
    {
      role: "assistant",
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: "gpt-5.4",
      timestamp: 1,
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "", thinkingSignature: '{"encrypted_content":"opaque"}' },
        { type: "text", text: "ok", textSignature: "signature" },
        { type: "toolCall", name: "read_file", id: "call|item", arguments: {} },
      ],
      usage: { cost: { total: 999 } },
      diagnostics: [{ message: token }],
      errorMessage: token,
    },
    ["read_file"],
  );
  expect(message.content[0]).toMatchObject({ thinkingSignature: '{"encrypted_content":"opaque"}' });
  expect(message.content[2]).toMatchObject({ id: "call|item" });
  expect(message.usage.cost.total).toBe(0);
  expect(JSON.stringify(message)).not.toContain(token);
});
