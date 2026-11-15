import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Model, getModels } from "@mariozechner/pi-ai";
import { streamOpenAICodexResponses } from "@mariozechner/pi-ai/openai-codex-responses";
import { atomicAuth, authPath } from "../scripts/check-openai-codex/auth.ts";
import { main } from "../scripts/check-openai-codex/cli.ts";
import { questionRows } from "../scripts/check-openai-codex/evidence.ts";
import { hasUnexpectedRawTools, observeRawResponses } from "../scripts/check-openai-codex/raw-response.ts";
import { runCheck } from "../scripts/check-openai-codex/run-check.ts";
import type { ProbeSdk } from "../scripts/check-openai-codex/runtime.ts";

const offered = new Set(["read_file"]);
const rawByteCap = 8 * 1024 * 1024;
const completedFrame = `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`;

/** Exercise the real pinned transport only behind an in-memory fetch replacement. */
async function expectPinnedStop(wire: string, cuts: number[], checkNormalization = false) {
  const registered = getModels("openai-codex")[0];
  if (!registered) throw new Error("pinned model registry unavailable");
  const model = { ...registered, baseUrl: "https://fixture.invalid" };
  const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.fixture`;
  const credentials = { access: token, refresh: "fixture-refresh", expires: Date.now() + 600_000 };
  const sdk = { getModels: () => [model], stream: streamOpenAICodexResponses };
  const home = await mkdtemp(join(tmpdir(), "revu-codex-raw-"));
  const original = globalThis.fetch;
  const bytes = new TextEncoder().encode(wire);
  let fetches = 0;
  const fake = (async () => {
    fetches++;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          let offset = 0;
          for (const end of [...cuts, bytes.length]) {
            controller.enqueue(bytes.subarray(offset, end));
            offset = end;
          }
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as unknown as typeof fetch;
  globalThis.fetch = fake;
  try {
    if (checkNormalization) {
      const normalized = await streamOpenAICodexResponses(
        model,
        { messages: [] },
        { apiKey: token, transport: "sse" },
      ).result();
      expect(normalized.stopReason).toBe("stop");
      expect(normalized.content).toEqual([]);
    }
    fetches = 0;
    const report = await runCheck(sdk, { model: model.id, mode: "samples", credentials });
    expect(report.stop).toBe(true);
    expect(report.rows[2]?.status).toBe("STOP");
    expect(report.toolEvidence).toEqual([]);
    expect(report.requests).toBe(1);
    expect(fetches).toBe(1);
    expect(globalThis.fetch).toBe(fake);

    // Invoke the CLI seam with sandbox-only fixture credentials and the fake fetch.
    // This never launches the live checker or loads its OAuth implementation.
    const path = authPath(home);
    await atomicAuth(path, credentials, home);
    const output: string[] = [];
    const listeners = process.listenerCount("SIGINT");
    fetches = 0;
    expect(
      await main(["--live", "--owner-confirm", "--auth-file", path, "--model", model.id, "--sample2"], {
        home,
        loadSdk: async () => sdk,
        output: (text) => output.push(text),
      }),
    ).toBe(3);
    const cliReport = JSON.parse(output.at(-1) ?? "{}");
    expect(cliReport.stop).toBe(true);
    expect(cliReport.rows[2].status).toBe("STOP");
    expect(cliReport.toolEvidence).toEqual([]);
    expect(cliReport.requests).toBe(1);
    expect(fetches).toBe(1);
    expect(globalThis.fetch).toBe(fake);
    expect(process.listenerCount("SIGINT")).toBe(listeners);
    for (const secret of [token, credentials.refresh]) {
      expect(output.join(" ")).not.toContain(secret);
      expect(JSON.stringify(report)).not.toContain(secret);
    }
  } finally {
    globalThis.fetch = original;
    await rm(home, { recursive: true, force: true });
  }
}

for (const type of [
  "response.code_interpreter_call_code.delta",
  "response.code_interpreter_call_code.done",
  "response.mcp_call_arguments.delta",
  "response.mcp_call_arguments.done",
]) {
  for (const split of [false, true]) {
    test(`pinned SDK standalone ${type} (${split ? "split frame" : "one chunk"}) sets STOP and CLI exit 3`, async () => {
      const frame = `data: ${JSON.stringify({ type, delta: "fixture", code: "fixture", arguments: "{}" })}\n\n`;
      await expectPinnedStop(frame + completedFrame, split ? [23] : [], true);
    });
  }
}

for (const split of [false, true]) {
  test(`pinned SDK over-cap ${split ? "split" : "combined"} delivery preserves prefix STOP and CLI exit 3`, async () => {
    const prefix = 'data: {"type":"response.created","response":{}}\n\n';
    const hosted = 'data: {"type":"response.web_search_call.completed"}\n\n';
    const wire = `${prefix}${hosted}:${"x".repeat(rawByteCap)}`;
    // Same bytes: one over-cap chunk versus a prior chunk and a split hosted frame.
    await expectPinnedStop(
      wire,
      split ? [prefix.length, prefix.length + 23, prefix.length + hosted.length] : [],
    );
  });
}

test("offline tool evidence describes raw inspection without claiming backend acceptance", () => {
  const tools = questionRows()[2];
  expect(tools?.status).toBe("source-derived");
  expect(tools?.answer).toContain("backend-added hosted tools remain unknown");
  expect(tools?.answer).toContain("manual checker inspects raw SSE before normalization");
});
// Use the installed pinned transport with fetch replaced before every invocation.
// No real credentials, OAuth, sockets, or provider requests are involved.
for (const [label, addition] of [
  ["response tool declaration", { type: "response.created", response: { tools: [{ type: "web_search" }] } }],
  [
    "hosted output item",
    { type: "response.output_item.added", item: { type: "web_search_call", id: "fixture" } },
  ],
  [
    "terminal output",
    { type: "response.completed", response: { status: "completed", output: [{ type: "computer_call" }] } },
  ],
  [
    "unoffered function declaration",
    { type: "response.created", response: { tools: [{ type: "function", name: "shell" }] } },
  ],
  [
    "completed hosted output item",
    { type: "response.output_item.done", item: { type: "file_search_call", id: "fixture" } },
  ],
  [
    "terminal hosted tool declaration",
    { type: "response.completed", response: { status: "completed", tools: [{ type: "mcp" }] } },
  ],
  ["hosted event", { type: "response.web_search_call.completed" }],
  ["future hosted event", { type: "response.future_hosted_call.in_progress" }],
  ["hosted MCP discovery", { type: "response.mcp_list_tools.completed" }],
] as const) {
  test(`pinned SDK drops ${label}; manual checker still reports STOP`, async () => {
    const registered = getModels("openai-codex")[0];
    if (!registered) throw new Error("pinned model registry unavailable");
    const model = { ...registered, baseUrl: "https://fixture.invalid" };
    const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.fixture`;
    const completed = {
      type: "response.completed",
      response: {
        status: "completed",
        output: [],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    };
    const wire = [addition, completed].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    const original = globalThis.fetch;
    let fetches = 0;
    const fake = (async () => {
      fetches++;
      return new Response(wire, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    globalThis.fetch = fake;
    try {
      // Reproduce the observability gap with the actual SDK normalizer first.
      const normalized = streamOpenAICodexResponses(
        model,
        { messages: [] },
        { apiKey: token, transport: "sse" },
      );
      const result = await normalized.result();
      expect(result.stopReason).toBe("stop");
      expect(result.content).toEqual([]);
      fetches = 0;
      const checked = await runCheck(
        { getModels: () => [model], stream: streamOpenAICodexResponses },
        {
          model: model.id,
          mode: "samples",
          credentials: { access: token, refresh: "fixture", expires: Date.now() + 600_000 },
        },
      );
      expect(checked.stop).toBe(true);
      expect(checked.rows[2]?.status).toBe("STOP");
      expect(checked.toolEvidence).toEqual([]);
      expect(fetches).toBe(1);
      expect(checked.requests).toBe(1);
      expect(globalThis.fetch).toBe(fake);
      expect(JSON.stringify(checked)).not.toContain(token);
    } finally {
      globalThis.fetch = original;
    }
  });
}

test("raw observer cleanup is idempotent across sequential probes", () => {
  const original = globalThis.fetch;
  const first = observeRawResponses(4096, () => {});
  first();
  const second = observeRawResponses(4096, () => {});
  const active = globalThis.fetch;
  try {
    first();
    expect(globalThis.fetch).toBe(active);
    expect(() => observeRawResponses(4096, () => {})).toThrow("concurrent");
  } finally {
    second();
    globalThis.fetch = original;
  }
});

test("raw response inspection accepts only offered functions and ordinary output", () => {
  for (const type of [
    "response.function_call.in_progress",
    "response.function_call_arguments.delta",
    "response.function_call_arguments.done",
  ]) {
    expect(hasUnexpectedRawTools({ type, delta: "web_search_call" }, offered)).toBe(false);
  }
  expect(
    hasUnexpectedRawTools(
      {
        response: {
          tools: [{ type: "function", name: "read_file" }],
          output: [{ type: "message" }, { type: "reasoning" }, { type: "function_call", name: "read_file" }],
        },
      },
      offered,
    ),
  ).toBe(false);
  expect(hasUnexpectedRawTools({ item: { type: "function_call", name: "shell" } }, offered)).toBe(true);
  expect(hasUnexpectedRawTools({ item: { type: "future_hosted_tool" } }, offered)).toBe(true);
  expect(
    hasUnexpectedRawTools({ type: "response.output_text.delta", delta: "web_search_call" }, offered),
  ).toBe(false);
});

for (const ending of ["\n", "\r\n", "\r"]) {
  test(`raw SSE observes split frames without altering bytes (${JSON.stringify(ending)})`, async () => {
    const original = globalThis.fetch;
    const wire = `: comment${ending}data: {"response":${ending}data: {"tools":[{"type":"web_search"}]}}${ending}${ending}data: [DONE]${ending}${ending}`;
    const bytes = new TextEncoder().encode(wire);
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
      )) as unknown as typeof fetch;
    const events: unknown[] = [];
    const restore = observeRawResponses(4096, (event) => events.push(event));
    try {
      expect(await (await fetch("https://fixture.invalid")).text()).toBe(wire);
      expect(events).toEqual([{ response: { tools: [{ type: "web_search" }] } }]);
      expect(() => observeRawResponses(4096, () => {})).toThrow("concurrent");
    } finally {
      restore();
      globalThis.fetch = original;
    }
  });
}

for (const split of [false, true]) {
  test(`raw observer inspects only permitted prefix before over-cap rejection (${split ? "split" : "combined"})`, async () => {
    const original = globalThis.fetch;
    const prefix = 'data: {"type":"response.created"}\n\n';
    const frame = 'data: {"type":"response.web_search_call.completed"}\n\n';
    const tail = 'data: {"type":"response.mcp_call.completed"}\n\n';
    const bytes = new TextEncoder().encode(prefix + frame + tail);
    const events: unknown[] = [];
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            if (split) {
              controller.enqueue(bytes.subarray(0, prefix.length));
              controller.enqueue(bytes.subarray(prefix.length));
            } else controller.enqueue(bytes);
            controller.close();
          },
        }),
      )) as unknown as typeof fetch;
    const restore = observeRawResponses(prefix.length + frame.length, (event) => events.push(event));
    try {
      await expect((await fetch("https://fixture.invalid")).text()).rejects.toThrow("raw response bound");
      expect(events).toEqual([{ type: "response.created" }, { type: "response.web_search_call.completed" }]);
    } finally {
      restore();
      globalThis.fetch = original;
    }
  });
}

for (const cut of [0, 1, 2]) {
  test(`raw observer byte cap excludes a partial UTF-8 suffix (${cut} bytes)`, async () => {
    const original = globalThis.fetch;
    const frame = 'data: {"type":"response.web_search_call.completed"}\n\n';
    const wire = `${frame}€\ndata: {"type":"response.mcp_call.completed"}\n\n`;
    const bytes = new TextEncoder().encode(wire);
    const maxBytes = new TextEncoder().encode(frame).byteLength + cut;
    const events: unknown[] = [];
    globalThis.fetch = (async () => new Response(bytes)) as unknown as typeof fetch;
    // Negative control: inspecting the full chunk must expose the forbidden event.
    const restoreControl = observeRawResponses(bytes.byteLength, (event) => events.push(event));
    try {
      expect(await (await fetch("https://fixture.invalid")).text()).toBe(wire);
      expect(events).toEqual([
        { type: "response.web_search_call.completed" },
        { type: "response.mcp_call.completed" },
      ]);
    } finally {
      restoreControl();
      globalThis.fetch = original;
    }
    events.length = 0;
    globalThis.fetch = (async () => new Response(bytes)) as unknown as typeof fetch;
    const decode = spyOn(TextDecoder.prototype, "decode");
    const restore = observeRawResponses(maxBytes, (event) => events.push(event));
    try {
      await expect((await fetch("https://fixture.invalid")).text()).rejects.toThrow("raw response bound");
      expect(events).toEqual([{ type: "response.web_search_call.completed" }]);
      expect(decode).toHaveBeenCalledTimes(1);
      const input = decode.mock.calls[0]?.[0];
      expect(input).toBeInstanceOf(Uint8Array);
      expect(input).toEqual(bytes.subarray(0, maxBytes));
      expect(input?.byteLength).toBe(maxBytes);
    } finally {
      restore();
      decode.mockRestore();
      globalThis.fetch = original;
    }
  });
}

test("raw observer accepts a complete frame exactly at the byte cap", async () => {
  const original = globalThis.fetch;
  const wire = 'data: {"type":"response.output_text.delta","delta":"€"}\n\n';
  const bytes = new TextEncoder().encode(wire);
  const events: unknown[] = [];
  globalThis.fetch = (async () => new Response(bytes)) as unknown as typeof fetch;
  const restore = observeRawResponses(bytes.byteLength, (event) => events.push(event));
  try {
    expect(await (await fetch("https://fixture.invalid")).text()).toBe(wire);
    expect(events).toEqual([{ type: "response.output_text.delta", delta: "€" }]);
  } finally {
    restore();
    globalThis.fetch = original;
  }
});

for (const wire of ["x".repeat(65), "data: invalid\n\n", "data: {}", "data: {}\n\ndata: {}\n\n"]) {
  test(`raw SSE bounds/protocol failure releases fetch (${wire.length})`, async () => {
    const original = globalThis.fetch;
    const fake = (async () => new Response(wire)) as unknown as typeof fetch;
    globalThis.fetch = fake;
    const restore = observeRawResponses(64, () => {
      throw new Error("STOP");
    });
    try {
      try {
        await expect((await fetch("https://fixture.invalid")).text()).rejects.toThrow(
          wire.length > 64
            ? "raw response bound"
            : wire === "data: {}"
              ? "incomplete raw response"
              : undefined,
        );
      } finally {
        restore();
      }
      expect(globalThis.fetch).toBe(fake);
    } finally {
      globalThis.fetch = original;
    }
  });
}

for (const hosted of [true, false]) {
  test(`injected SDK raw SSE observer (${hosted ? "hosted STOP" : "ordinary output"}) without network`, async () => {
    const model = {
      id: "stub",
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: "https://fixture.invalid",
    } as Model<"openai-codex-responses">;
    const sdk: ProbeSdk = {
      getModels: () => [model],
      stream: () =>
        (async function* () {
          await (await fetch("https://fixture.invalid")).text();
          yield {
            type: "done",
            reason: "stop",
            message: {
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              timestamp: 0,
              content: [],
              stopReason: "stop",
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            },
          };
        })(),
    };
    const original = globalThis.fetch;
    let fetches = 0;
    const event = hosted
      ? {
          type: "response.completed",
          response: { status: "completed", tools: [{ type: "web_search" }], output: [] },
        }
      : {
          type: "response.completed",
          response: {
            status: "completed",
            output: [],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        };
    const fake = (async () => {
      fetches++;
      return new Response(`data: ${JSON.stringify(event)}\n\n`);
    }) as unknown as typeof fetch;
    globalThis.fetch = fake;
    const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.fixture`;
    try {
      const result = await runCheck(sdk, {
        model: model.id,
        mode: "samples",
        credentials: { access: token, refresh: "fixture", expires: Date.now() + 600_000 },
      });
      expect(result.stop).toBe(hosted);
      expect(fetches).toBe(hosted ? 1 : 2);
      expect(result.toolEvidence).toHaveLength(0);
      expect(result.rows[2]?.evidence).toMatchObject({ rawResponseEvents: hosted ? 1 : 2 });
      expect(result.rows[2]?.answer).toContain(hosted ? "STOP" : "raw SSE events before SDK normalization");
      expect(globalThis.fetch).toBe(fake);
      expect(JSON.stringify(result)).not.toContain(token);
    } finally {
      globalThis.fetch = original;
    }
  });
}
