import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { CODEX_REJECTED_EVENT_LABELS } from "../src/runner/codex-capabilities.ts";
import { isolatedCodexInference } from "../src/runner/codex-isolation.ts";
import {
  CODEX_PROTOCOL_ORIGINS,
  CodexRawResponse,
  CodexTransportError,
  classifyCodexError,
  codexProtocolFailure,
  codexUsage,
  emptyCodexUsage,
} from "../src/runner/codex-raw-response.ts";
import { CodexRetainedResponse } from "../src/runner/codex-retained-response.ts";
import { decodeInferenceMessage, encodeInferenceMessage } from "../src/runner/codex-worker-protocol.ts";
import { encodeCodexRequest, projectCodexMessage } from "../src/runner/openai-codex.ts";
import { safeRunFailure } from "../src/runner/runner.ts";

for (const [type, label] of [
  ["unrecognized", "other"],
  [undefined, "missing"],
  ["response.custom_tool_call_input.delta", "response.custom_tool_call_input.delta"],
  ["response.SECRETX.delta", "response.*.delta"],
  ["response.SECRETX", "response.*"],
  ["codex.SECRETX", "codex.*"],
] as const) {
  test(`rejected event label ${label}`, () => {
    let failure: unknown;
    try {
      new CodexRawResponse([]).validate({ type, poison });
    } catch (error) {
      failure = error;
    }
    expect(safeRunFailure(failure)).toEqual({
      transport_code: "protocol",
      protocol_origin: "sse-event-type",
      protocol_event: label,
    });
    expect(JSON.stringify(failure)).not.toMatch(/SECRETX|SECRET/);
  });
}
test("closed event IPC vocabulary round trips and rejects invalid combinations", async () => {
  for (const protocolEvent of CODEX_REJECTED_EVENT_LABELS) {
    const message = {
      kind: "failure" as const,
      code: "protocol" as const,
      usage: emptyCodexUsage(),
      protocolOrigin: "sse-event-type" as const,
      protocolEvent,
    };
    expect(decodeInferenceMessage(encodeInferenceMessage(message))).toEqual(message);
    for (const invalid of [
      { code: "policy" },
      { protocolOrigin: "sse-framing" },
      { protocolOrigin: undefined },
      { protocolEvent: poison },
    ])
      expect(() => decodeInferenceMessage(JSON.stringify({ ...message, ...invalid }))).toThrow();
    const error = new CodexTransportError(
      "protocol",
      undefined,
      undefined,
      undefined,
      undefined,
      "sse-event-type",
      protocolEvent,
    );
    expect(safeRunFailure(codexProtocolFailure(error, "sdk-event"))).toMatchObject({
      protocol_event: protocolEvent,
    });
  }
  const schema = await Bun.file(new URL("../docs/output-protocol.schema.json", import.meta.url)).json();
  expect(schema.definitions.gate_failure.properties.protocol_event.enum).toEqual(CODEX_REJECTED_EVENT_LABELS);
  try {
    new CodexRawResponse([]).validate({ type: "response.web_search_call.in_progress" });
    throw new Error("expected hosted-tool rejection");
  } catch (error) {
    expect(safeRunFailure(error)).toEqual({ transport_code: "policy" });
  }
});
const usage = emptyCodexUsage();
const request = {
  model: "gpt-5.6-luna",
  instructions: "synthetic",
  tools: [],
  messages: [],
  accessToken: "synthetic",
  sessionId: "synthetic",
  toolChoice: "auto" as const,
};
const poison = "SECRET /private/path account Authorization headers body stack";

test("strict origin IPC is optional, bounded and protocol-only", () => {
  const legacy = { kind: "failure" as const, code: "protocol" as const, usage };
  expect(decodeInferenceMessage(encodeInferenceMessage(legacy))).toEqual(legacy);
  for (const protocolOrigin of CODEX_PROTOCOL_ORIGINS) {
    const message = { ...legacy, protocolOrigin };
    expect(decodeInferenceMessage(encodeInferenceMessage(message))).toEqual(message);
  }
  for (const injected of [
    { protocolOrigin: poison },
    { protocolOrigin: "sse-framing", code: "auth" },
    { origin: "sse-framing" },
    { cause: poison },
    { message: poison },
    { stack: poison },
  ])
    expect(() => decodeInferenceMessage(JSON.stringify({ ...legacy, ...injected }))).toThrow();
});

test("provider transient failure crosses strict IPC and isolation as a fixed enum only", async () => {
  const message = { kind: "failure" as const, code: "provider_transient" as const, usage };
  expect(decodeInferenceMessage(encodeInferenceMessage(message))).toEqual(message);
  for (const injected of [
    { code: "server_error" },
    { message: poison },
    { type: poison },
    { cause: poison },
    { protocolOrigin: "sse-provider-error" },
    { status: 500 },
    { resetAt: 123 },
  ])
    expect(() => decodeInferenceMessage(JSON.stringify({ ...message, ...injected }))).toThrow();
  let terminated = 0;
  let failure: unknown;
  try {
    await isolatedCodexInference(
      request,
      { timeoutMs: 1000 },
      {
        createWorker() {
          const worker = new EventEmitter() as Worker;
          worker.terminate = async () => {
            terminated++;
            return 0;
          };
          queueMicrotask(() => worker.emit("message", encodeInferenceMessage(message)));
          return worker;
        },
      },
    );
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(CodexTransportError);
  expect(failure).toMatchObject({ code: "provider_transient", retryable: true, usage, status: undefined });
  expect(terminated).toBe(1);
  expect(JSON.stringify(failure) + String(failure)).not.toContain(poison);
});

test("typed inner origins survive normalization; provider lookalikes never confer authority", () => {
  const inner = new CodexTransportError(
    "protocol",
    usage,
    undefined,
    undefined,
    undefined,
    "usage-validation",
  );
  inner.message = poison;
  inner.stack = poison;
  inner.cause = inner;
  const rebound = codexProtocolFailure(inner, "sse-framing", { ...usage, input: 7 });
  expect(safeRunFailure(rebound)).toEqual({
    transport_code: "protocol",
    protocol_origin: "usage-validation",
  });
  expect(rebound.usage.input).toBe(7);
  expect(JSON.stringify(rebound) + String(rebound)).not.toContain(poison);
  const lookalike = Object.assign(new Error(poison), {
    code: "protocol",
    protocolOrigin: "usage-validation",
  });
  lookalike.cause = lookalike;
  expect(safeRunFailure(lookalike)).toEqual({});
  expect(codexProtocolFailure(lookalike, "sdk-event").protocolOrigin).toBe("sdk-event");
  expect(
    safeRunFailure(
      new CodexTransportError("protocol", usage, undefined, undefined, undefined, poison as "sdk-event"),
    ),
  ).toEqual({ transport_code: "protocol" });
  for (const code of ["auth", "policy", "network", "abort", "size"] as const) {
    const error = new CodexTransportError(code, usage, 401, 123, 456, "sdk-event");
    const normalized = codexProtocolFailure(error, "sse-framing");
    expect(normalized).toMatchObject({ code, usage, status: 401, retryAfterMs: 123, resetAt: 456 });
    expect(normalized.protocolOrigin).toBeUndefined();
  }
});

test("specific validation boundaries stamp fixed origins without consuming provider origins", async () => {
  const origin = (operation: () => unknown) => {
    try {
      operation();
      throw new Error("expected failure");
    } catch (error) {
      return safeRunFailure(error);
    }
  };
  expect(origin(() => codexUsage({ input_tokens: -1, protocolOrigin: poison }))).toEqual({
    transport_code: "protocol",
    protocol_origin: "usage-validation",
  });
  expect(
    origin(() => projectCodexMessage({ content: [{ type: "text", text: 7 }], protocolOrigin: poison }, [])),
  ).toEqual({ transport_code: "protocol", protocol_origin: "sdk-message" });
  expect(
    origin(() => encodeCodexRequest({ ...request, messages: null } as unknown as typeof request)),
  ).toEqual({ transport_code: "protocol", protocol_origin: "request-conversion" });
  expect(
    origin(() => new CodexRetainedResponse().validate({ type: "text_start", partial: {} }, usage)),
  ).toEqual({ transport_code: "protocol", protocol_origin: "sdk-event" });
  for (const [data, expected] of [
    ["data: {bad}\n\n", "sse-framing"],
    [`data: ${JSON.stringify({ type: "unrecognized", protocolOrigin: poison })}\n\n`, "sse-event-type"],
    [
      `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: -1 } } })}\n\n`,
      "usage-validation",
    ],
  ] as const) {
    let failure: CodexTransportError | undefined;
    const raw = new CodexRawResponse([], (error) => {
      failure = error;
    });
    await expect(raw.wrap(new Response(new TextEncoder().encode(data))).text()).rejects.toBeInstanceOf(
      CodexTransportError,
    );
    expect(failure?.protocolOrigin).toBe(expected);
    expect(JSON.stringify(failure)).not.toContain(poison);
  }
});

const frame = (value: unknown) => `data: ${JSON.stringify(value)}

`;

for (const [events, expected] of [
  [[7], "sse-event-shape"],
  [[{ type: "unrecognized", protocolOrigin: poison }], "sse-event-type"],
  [[{ type: "response.output_item.added", item: { type: "message", content: poison } }], "sse-item-shape"],
  [[{ type: "response.content_part.added", part: { type: "output_text", text: 7 } }], "sse-part-shape"],
  [[{ type: "response.created", response: { output: {} } }], "sse-response-shape"],
  [[{ type: "response.completed" }], "sse-terminal-envelope"],
  [[{ type: "response.completed", response: {} }, { type: "response.created" }], "sse-post-terminal"],
  [[{ type: "response.output_text.delta" }], "sse-delta"],
  [[{ type: "response.function_call_arguments.delta", item_id: "unknown", delta: "{}" }], "sse-call"],
  [[{ type: "error", code: poison, message: poison }], "sse-provider-error"],
  [[{ type: "response.failed", response: { error: { code: poison } } }], "sse-provider-error"],
] as const) {
  test(`raw SSE origin ${expected}`, async () => {
    let failure: CodexTransportError | undefined;
    const raw = new CodexRawResponse(["read_file"], (error) => {
      failure = error;
    });
    // A poison SSE comment covers primitive frames without changing their shape.
    const data = `: ${poison}\n${events.map(frame).join("")}`;
    await expect(raw.wrap(new Response(data)).text()).rejects.toBeInstanceOf(CodexTransportError);
    expect(safeRunFailure(failure)).toEqual({
      transport_code: "protocol",
      protocol_origin: expected,
      ...(expected === "sse-event-type" ? { protocol_event: "other" } : {}),
    });
    expect(JSON.stringify(failure) + String(failure)).not.toContain(poison);
  });
}

test("provider classification and HTTP status remain unchanged", async () => {
  for (const [code, expected] of [
    ["invalid_api_key", "auth"],
    ["usage_limit_reached", "exhausted"],
  ] as const) {
    let failure: CodexTransportError | undefined;
    const raw = new CodexRawResponse([], (error) => {
      failure = error;
    });
    await expect(
      raw.wrap(new Response(frame({ type: "response.failed", response: { error: { code } } }))).text(),
    ).rejects.toBeInstanceOf(CodexTransportError);
    expect(failure?.code).toBe(expected);
    expect(failure?.protocolOrigin).toBeUndefined();
  }
  const failure = classifyCodexError(500, { error: { code: poison } });
  expect(failure).toMatchObject({ code: "http", status: 500 });
  expect(failure.protocolOrigin).toBeUndefined();
});

test("output schema protocol origins match the code-owned order", async () => {
  const schema = await Bun.file(new URL("../docs/output-protocol.schema.json", import.meta.url)).json();
  expect(schema.definitions.gate_failure.properties.protocol_origin.enum).toEqual(CODEX_PROTOCOL_ORIGINS);
  expect(schema.definitions.gate_failure.properties.stage.enum).toEqual([
    "gate",
    "review",
    "documentation",
    "verify",
  ]);
});

test("supervisor stamps start and IPC errors, preserves valid remote origins and legacy absence", async () => {
  for (const scenario of ["start", "error", "exit", "invalid", "typed", "legacy"] as const) {
    let created = 0;
    let terminated = 0;
    let failure: unknown;
    try {
      await isolatedCodexInference(
        request,
        { timeoutMs: 1000 },
        {
          createWorker() {
            created++;
            if (scenario === "start") throw new Error(poison);
            const worker = new EventEmitter() as Worker;
            worker.terminate = async () => {
              terminated++;
              return 0;
            };
            queueMicrotask(() => {
              if (scenario === "error") worker.emit("error", new Error(poison));
              else if (scenario === "exit") worker.emit("exit", 1);
              else
                worker.emit(
                  "message",
                  scenario === "invalid"
                    ? JSON.stringify({ kind: "failure", code: "protocol", usage, protocolOrigin: poison })
                    : encodeInferenceMessage({
                        kind: "failure",
                        code: "protocol",
                        usage,
                        ...(scenario === "typed" ? { protocolOrigin: "usage-validation" } : {}),
                      }),
                );
            });
            return worker;
          },
        },
      );
    } catch (error) {
      failure = error;
    }
    expect(created).toBe(1);
    expect(terminated).toBe(scenario === "start" ? 0 : 1);
    expect(safeRunFailure(failure)).toEqual({
      transport_code: "protocol",
      ...(scenario === "legacy"
        ? {}
        : {
            protocol_origin:
              scenario === "start"
                ? "worker-start"
                : scenario === "typed"
                  ? "usage-validation"
                  : "worker-ipc",
          }),
    });
    expect(JSON.stringify(failure) + String(failure)).not.toContain(poison);
  }
});
