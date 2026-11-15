import { expect, test } from "bun:test";
import {
  CodexRawResponse,
  classifyCodexError,
  codexUsage,
  readCodexError,
} from "../src/runner/codex-raw-response.ts";
import { MAX_RESPONSE_BYTES } from "../src/runner/transport.ts";

test("informational metadata is strictly shaped and removed before SDK forwarding", async () => {
  const item = {
    type: "message",
    id: "msg",
    role: "assistant",
    content: [{ type: "output_text", text: "ok" }],
  };
  const events = [
    { type: "response.created", response: {} },
    { type: "response.metadata", sequence_number: 0, headers: {}, metadata: {}, safety_buffering: {} },
    { type: "codex.response.metadata", metadata: {} },
    { type: "response.output_item.added", item },
    { type: "response.output_text.delta", delta: "ok" },
    { type: "response.output_text.done", text: "ok" },
    { type: "response.output_item.done", item },
    {
      type: "response.completed",
      response: {
        output: [item],
        usage: {
          input_tokens: 3,
          input_tokens_details: { cached_tokens: 1 },
          output_tokens: 2,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
  const raw = new CodexRawResponse([]);
  const body = await raw
    .wrap(new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")))
    .text();
  expect(raw.complete).toBe(true);
  expect(raw.usage).toEqual({
    input: 0,
    cache_read: 1,
    cache_write: 0,
    output: 2,
    reasoning: 0,
    complete: false,
  });
  expect(body).not.toContain("metadata");
});
for (const type of ["response.metadata", "codex.response.metadata"]) {
  for (const safety_buffering of [false, true, null, {}])
    test(`${type} official metadata shape is accepted and dropped: ${JSON.stringify(safety_buffering)}`, async () => {
      const metadata = { type, response_id: "resp-1", sequence_number: 1, metadata: {}, safety_buffering };
      const raw = new CodexRawResponse([]);
      expect(raw.validate(metadata)).toBe("informational");
      const body = await raw.wrap(new Response(frame(metadata) + frame(completed))).text();
      expect(raw.complete).toBe(true);
      expect(body).not.toContain("metadata");
      expect(body).not.toContain("safety_buffering");
    });
  test(`${type} informational frames count toward frame and byte limits`, async () => {
    const metadata = frame({ type });
    expect((await consume(metadata.repeat(16383) + frame(completed))).complete).toBe(true);
    await expect(consume(metadata.repeat(16384) + frame(completed))).rejects.toMatchObject({ code: "size" });
    const end = frame(completed);
    const base = frame({ type, metadata: { padding: "" } });
    const exact = frame({
      type,
      metadata: { padding: " ".repeat(MAX_RESPONSE_BYTES - base.length - end.length) },
    });
    expect((await consume(exact + end)).complete).toBe(true);
    await expect(consume(`${exact}${end} `)).rejects.toMatchObject({ code: "size" });
  });
  for (const key of ["item", "part", "response", "delta", "text", "error", "arguments", "output", "unknown"])
    test(`${type} forbids ${key}`, () => {
      try {
        new CodexRawResponse([]).validate({ type, [key]: {} });
        throw new Error("expected rejection");
      } catch (error) {
        expect(error).toMatchObject({ protocolOrigin: "sse-event-shape" });
      }
    });
  for (const invalid of [
    { response_id: null },
    { response_id: 1 },
    { safety_buffering: [] },
    { safety_buffering: 0 },
    { sequence_number: -1 },
    { sequence_number: 1.5 },
    { sequence_number: Number.MAX_SAFE_INTEGER + 1 },
    { sequence_number: "0" },
    { headers: [] },
    { metadata: null },
    { safety_buffering: "unsafe" },
  ])
    test(`${type} rejects malformed ${JSON.stringify(invalid)}`, () => {
      try {
        new CodexRawResponse([]).validate({ type, ...invalid });
        throw new Error("expected rejection");
      } catch (error) {
        expect(error).toMatchObject({ protocolOrigin: "sse-event-shape" });
      }
    });
  test(`${type} terminal and framing boundaries`, async () => {
    const raw = new CodexRawResponse([]);
    raw.validate({ type: "response.completed", response: {} });
    try {
      raw.validate({ type });
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toMatchObject({ protocolOrigin: "sse-post-terminal" });
    }
    await expect(
      new CodexRawResponse([])
        .wrap(new Response(`event: wrong\ndata: ${JSON.stringify({ type })}\n\n`))
        .text(),
    ).rejects.toMatchObject({ protocolOrigin: "sse-framing" });
  });
}
test("keepalive is removed before SDK forwarding without changing calls or usage", async () => {
  const item = { ...nativeCall, arguments: '{"path":"README.md"}' };
  const events = [
    { type: "response.created", response: { usage: nativeUsage } },
    { type: "response.output_item.added", item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, delta: item.arguments },
    { type: "response.function_call_arguments.done", item_id: item.id, arguments: item.arguments },
    { type: "response.output_item.done", item },
    { ...completed, response: { ...completed.response, output: [item], usage: nativeUsage } },
  ];
  const run = async (keepalive: boolean) => {
    let usageUpdates = 0;
    const raw = new CodexRawResponse(["read_file"], undefined, () => usageUpdates++);
    const text = events
      .map(
        (event, sequence_number) =>
          (keepalive ? frame({ type: "keepalive", sequence_number }) : "") + frame(event),
      )
      .join("");
    const body = await raw.wrap(new Response(text)).text();
    return { raw, body, usageUpdates };
  };
  const baseline = await run(false);
  const result = await run(true);
  expect(result.body).toBe(baseline.body);
  expect(result.body).not.toContain("keepalive");
  expect(result.raw.complete).toBe(true);
  expect(result.raw.usage).toEqual(baseline.raw.usage);
  expect(result.raw.usage).toEqual(codexUsage(nativeUsage));
  expect(result.usageUpdates).toBe(2);
  expect(result.usageUpdates).toBe(baseline.usageUpdates);
});
for (const sequence_number of [0, 1, Number.MAX_SAFE_INTEGER])
  test(`keepalive accepts safe nonnegative sequence ${sequence_number} as a no-op`, () => {
    let usageUpdates = 0;
    const raw = new CodexRawResponse([], undefined, () => usageUpdates++);
    const usage = raw.usage;
    expect(raw.validate({ type: "keepalive", sequence_number })).toBe("informational");
    expect(raw.usage).toBe(usage);
    expect(raw.complete).toBe(false);
    expect(usageUpdates).toBe(0);
  });
for (const sequence_number of [
  undefined,
  null,
  "1",
  false,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
  {},
  [],
])
  test(`keepalive rejects missing or malformed sequence ${String(sequence_number)}`, async () => {
    const event = { type: "keepalive", sequence_number };
    expect(() => new CodexRawResponse([]).validate(event)).toThrow();
    await expect(consume(frame(event) + frame(completed))).rejects.toMatchObject({
      code: "protocol",
      protocolOrigin: "sse-event-shape",
      retryable: false,
    });
  });
for (const key of [
  "item",
  "part",
  "response",
  "delta",
  "text",
  "error",
  "arguments",
  "output",
  "usage",
  "response_id",
  "headers",
  "metadata",
  "safety_buffering",
  "unknown",
])
  test(`keepalive forbids extra field ${key}`, async () => {
    await expect(
      consume(frame({ type: "keepalive", sequence_number: 1, [key]: {} }) + frame(completed)),
    ).rejects.toMatchObject({ code: "protocol", protocolOrigin: "sse-event-shape" });
  });
for (const type of ["response.completed", "response.done", "response.incomplete"])
  test(`keepalive after ${type} is rejected without accounting mutation`, async () => {
    let usageUpdates = 0;
    const raw = new CodexRawResponse([], undefined, () => usageUpdates++);
    await expect(
      raw
        .wrap(new Response(frame({ ...completed, type }) + frame({ type: "keepalive", sequence_number: 1 })))
        .text(),
    ).rejects.toMatchObject({ code: "protocol", protocolOrigin: "sse-post-terminal" });
    expect(raw.complete).toBe(false);
    expect(raw.usage).toEqual(codexUsage(completed.response.usage));
    expect(usageUpdates).toBe(1);
  });
test("keepalive cannot replace completion or bypass framing, frame or byte limits", async () => {
  const keepalive = frame({ type: "keepalive", sequence_number: 1 });
  await expect(consume(keepalive)).rejects.toMatchObject({ protocolOrigin: "sse-framing" });
  await expect(consume(`event: wrong\n${keepalive}`)).rejects.toMatchObject({
    protocolOrigin: "sse-framing",
  });
  expect((await consume(keepalive.repeat(16383) + frame(completed))).complete).toBe(true);
  await expect(consume(keepalive.repeat(16384) + frame(completed))).rejects.toMatchObject({ code: "size" });
  const body = keepalive + frame(completed);
  const exact = `:${" ".repeat(MAX_RESPONSE_BYTES - body.length - 3)}\n\n${body}`;
  expect((await consume(exact)).complete).toBe(true);
  await expect(consume(`${exact} `)).rejects.toMatchObject({ code: "size" });
});
test("HTTP error decompressed exact/+1 and reader release", async () => {
  const exact = JSON.stringify({ error: { message: " " } });
  const text = exact.replace(" ", " ".repeat(MAX_RESPONSE_BYTES - exact.length + 1));
  expect(await readCodexError(new Response(text))).toHaveProperty("error");
  const response = new Response(`${text} `);
  await expect(readCodexError(response)).rejects.toMatchObject({ code: "size" });
  expect(response.body?.locked).toBe(false);
});
test("error-body HTTP fallback preserves reader failures and cancellation", async () => {
  const failed = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("private upstream canary"));
      },
    }),
  );
  await expect(readCodexError(failed)).rejects.toMatchObject({ code: "network" });
  expect(failed.body?.locked).toBe(false);
  const abort = new AbortController();
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull() {},
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
  );
  const pending = readCodexError(response, abort.signal);
  abort.abort();
  await expect(pending).rejects.toMatchObject({ code: "abort" });
  expect(cancelled).toBe(true);
  expect(response.body?.locked).toBe(false);
});
test("malformed SSE stays fatal while bounded undecodable HTTP error bodies use status classification", async () => {
  await expect(
    consume(frame({ type: "response.in_progress" }).repeat(16385) + frame(completed)),
  ).rejects.toMatchObject({ code: "size" });
  const raw = new CodexRawResponse([]);
  await expect(
    raw
      .wrap(new Response(new Uint8Array([255]), { headers: { "content-type": "text/event-stream" } }))
      .text(),
  ).rejects.toMatchObject({ code: "protocol" });
  expect(await readCodexError(new Response("{oops"))).toEqual({});
  expect(await readCodexError(new Response(new Uint8Array([255])))).toEqual({});
});
test("presence-aware usage does not synthesize completeness or double-charge", () => {
  expect(codexUsage({})).toMatchObject({ input: 0, output: 0, reasoning: 0, complete: false });
  expect(codexUsage({ input_tokens: 100, output_tokens: 30 })).toMatchObject({
    input: 0,
    output: 30,
    reasoning: 0,
    complete: false,
  });
  expect(() => codexUsage({ input_tokens: -1 })).toThrow();
  expect(() => codexUsage({ input_tokens: 1, input_tokens_details: { cached_tokens: 2 } })).toThrow();
  expect(() => codexUsage({ output_tokens: 1, output_tokens_details: { reasoning_tokens: 2 } })).toThrow();
});
const nativeUsage = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 40, cache_write_tokens: 60 },
  output_tokens: 10,
  output_tokens_details: { reasoning_tokens: 5 },
};
test("native disjoint cache write measurements partition inclusive totals", () => {
  expect(codexUsage(nativeUsage)).toEqual({
    input: 0,
    cache_read: 40,
    cache_write: 60,
    output: 5,
    reasoning: 5,
    complete: true,
  });
  const mixed = codexUsage({ ...nativeUsage, input_tokens: 120 });
  expect(mixed).toEqual({
    input: 20,
    cache_read: 40,
    cache_write: 60,
    output: 5,
    reasoning: 5,
    complete: true,
  });
  expect(mixed.input + mixed.cache_read + mixed.cache_write + mixed.output + mixed.reasoning).toBe(130);
  expect(
    codexUsage({
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
    }),
  ).toEqual({ input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, complete: true });
});
for (const key of [
  "input_tokens",
  "cached_tokens",
  "cache_write_tokens",
  "output_tokens",
  "reasoning_tokens",
])
  test(`missing native measurement ${key}`, () => {
    const value: Record<string, unknown> = structuredClone(nativeUsage);
    const container =
      key === "cached_tokens" || key === "cache_write_tokens"
        ? (value.input_tokens_details as Record<string, unknown>)
        : key === "reasoning_tokens"
          ? (value.output_tokens_details as Record<string, unknown>)
          : value;
    delete container[key];
    const usage = codexUsage(value);
    expect(usage.complete).toBe(false);
    if (["input_tokens", "cached_tokens", "cache_write_tokens"].includes(key)) expect(usage.input).toBe(0);
    expect(usage.cache_read).toBe(key === "cached_tokens" ? 0 : 40);
    expect(usage.cache_write).toBe(key === "cache_write_tokens" ? 0 : 60);
  });
for (const key of [
  "input_tokens",
  "cached_tokens",
  "cache_write_tokens",
  "output_tokens",
  "reasoning_tokens",
])
  for (const invalid of [
    null,
    "0",
    false,
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    test(`invalid native measurement ${key}: ${invalid}`, () => {
      const value: Record<string, unknown> = structuredClone(nativeUsage);
      const container =
        key === "cached_tokens" || key === "cache_write_tokens"
          ? (value.input_tokens_details as Record<string, unknown>)
          : key === "reasoning_tokens"
            ? (value.output_tokens_details as Record<string, unknown>)
            : value;
      container[key] = invalid;
      expect(() => codexUsage(value)).toThrow();
    });
test("measured subsets survive absent inclusive totals without false contradictions", () => {
  expect(
    codexUsage({
      input_tokens_details: { cached_tokens: 40, cache_write_tokens: 60 },
      output_tokens_details: { reasoning_tokens: 5 },
    }),
  ).toEqual({ input: 0, cache_read: 40, cache_write: 60, output: 0, reasoning: 5, complete: false });
});
test("native measured contradictions reject even when other counters are absent", () => {
  for (const input_tokens_details of [
    { cached_tokens: 101 },
    { cache_write_tokens: 101 },
    { cached_tokens: 40, cache_write_tokens: 61 },
    { cached_tokens: Number.MAX_SAFE_INTEGER, cache_write_tokens: 1 },
  ])
    expect(() => codexUsage({ input_tokens: 100, input_tokens_details })).toThrow();
  expect(() => codexUsage({ output_tokens: 10, output_tokens_details: { reasoning_tokens: 11 } })).toThrow();
  for (const field of ["input_tokens_details", "output_tokens_details"])
    expect(() => codexUsage({ [field]: null })).toThrow();
});
test("split usage frames complete only after all native measurements arrive", async () => {
  const raw = await consume(
    frame({
      type: "response.in_progress",
      response: {
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 40 },
        },
      },
    }) +
      frame({
        ...completed,
        response: {
          ...completed.response,
          usage: {
            input_tokens_details: { cache_write_tokens: 60 },
            output_tokens: 10,
            output_tokens_details: { reasoning_tokens: 5 },
          },
        },
      }),
    1,
  );
  expect(raw.complete).toBe(true);
  expect(raw.usage).toEqual(codexUsage(nativeUsage));
});
test("complete measurements do not turn trailing EOF failure into stream success", async () => {
  const raw = new CodexRawResponse([]);
  const response = raw.wrap(
    new Response(
      `${frame({
        ...completed,
        response: {
          ...completed.response,
          usage: nativeUsage,
        },
      })}data: {`,
      { headers: { "content-type": "text/event-stream" } },
    ),
  );
  await expect(response.text()).rejects.toMatchObject({ code: "protocol", usage: { cache_write: 60 } });
  expect(raw.complete).toBe(false);
  expect(raw.usage).toEqual(codexUsage(nativeUsage));
});
test("known non-tool lifecycle events remain supported", async () => {
  const events = ["response.created", "response.queued", "response.in_progress"]
    .map((type) => frame({ type, response: { status: "in_progress", output: [] } }))
    .join("");
  expect((await consume(events + frame(completed))).complete).toBe(true);
});
test("hosted-tool events and malformed native arguments fail closed", async () => {
  await expect(consume(frame({ type: "response.web_search_call.in_progress" }))).rejects.toMatchObject({
    code: "policy",
  });
  await expect(
    consume(
      frame({
        type: "response.output_item.done",
        item: { type: "function_call", id: "fc", call_id: "call", name: "read_file", arguments: "{" },
      }),
    ),
  ).rejects.toMatchObject({ code: "protocol" });
});
test("aborting a blocked reader releases it", async () => {
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>(
    {
      pull() {},
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const abort = new AbortController();
  const raw = new CodexRawResponse([]);
  const body = raw.wrap(
    new Response(source, { headers: { "content-type": "text/event-stream" } }),
    abort.signal,
  ).body;
  if (!body) throw new Error("missing body");
  const reader = body.getReader();
  const pending = reader.read();
  abort.abort();
  await expect(pending).rejects.toMatchObject({ code: "abort" });
  await Promise.resolve();
  expect(cancelled).toBe(true);
  expect(source.locked).toBe(false);
});
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const completed = {
  type: "response.completed",
  response: {
    status: "completed",
    output: [],
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 30,
      output_tokens_details: { reasoning_tokens: 10 },
    },
  },
};
async function consume(
  text: string | Uint8Array,
  split = 16384,
  contentType: string | null = "text/event-stream",
) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  let offset = 0;
  const raw = new CodexRawResponse(["read_file"]);
  const source = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (offset === bytes.length) c.close();
        else {
          c.enqueue(bytes.slice(offset, offset + split));
          offset = Math.min(bytes.length, offset + split);
        }
      },
    },
    { highWaterMark: 0 },
  );
  const native = new Response(source, {
    headers: contentType === null ? {} : { "content-type": contentType },
  });
  expect(native.headers.get("content-type")).toBe(contentType);
  const response = raw.wrap(native);
  await response.text();
  return raw;
}
for (const contentType of [null, "text/event-stream", "Text/Event-Stream;charset=utf-8"]) {
  test(`HTTP 200 SSE validates with Content-Type ${contentType}`, async () => {
    const raw = await consume(frame(completed), 1, contentType);
    expect(raw.complete).toBe(true);
    expect(raw.usage).toMatchObject({
      input: 0,
      cache_read: 20,
      output: 20,
      reasoning: 10,
      complete: false,
    });
  });
}
test("absent-header exception excludes other statuses, null bodies and explicit non-SSE headers", () => {
  const bytes = new TextEncoder().encode(frame(completed));
  for (const status of [201, 202, 206, 301, 400, 500]) {
    const response = new Response(bytes, { status });
    expect(response.headers.get("content-type")).toBeNull();
    expect(() => new CodexRawResponse([]).wrap(response)).toThrow();
  }
  for (const contentType of [
    null,
    "text/event-stream",
    "application/json",
    "text/html",
    "",
    "   ",
    "text/event-stream ;charset=utf-8",
  ]) {
    const headers = contentType === null ? {} : { "content-type": contentType };
    expect(() => new CodexRawResponse([]).wrap(new Response(null, { headers }))).toThrow();
    if (contentType !== null && contentType !== "text/event-stream")
      expect(() => new CodexRawResponse([]).wrap(new Response(bytes, { headers }))).toThrow();
  }
});
for (const contentType of [null, "text/event-stream"])
  test(`exact decompressed bound and +1 with Content-Type ${contentType}`, async () => {
    const end = frame(completed);
    const padding = `:${" ".repeat(MAX_RESPONSE_BYTES - end.length - 3)}\n\n`;
    expect((await consume(padding + end, 16384, contentType)).complete).toBe(true);
    await expect(consume(`: ${padding.slice(1)}${end}`, 16384, contentType)).rejects.toMatchObject({
      code: "size",
    });
  });
test("split UTF-8 CRLF and multiline SSE", async () => {
  const message = {
    type: "response.output_item.done",
    item: { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text: "é雪" }] },
  };
  const data = JSON.stringify(message).replace(',"item"', ',\r\ndata: "item"');
  const raw = await consume(`data: ${data}\r\n\r\n${frame(completed).replaceAll("\n", "\r\n")}`, 1);
  expect(raw.usage).toEqual({
    input: 0,
    cache_read: 20,
    cache_write: 0,
    output: 20,
    reasoning: 10,
    complete: false,
  });
});
for (const contentType of [null, "text/event-stream"])
  for (const payload of [
    '{"ok":true}',
    "<html>not SSE</html>",
    new Uint8Array([255]),
    "",
    frame({ type: "response.in_progress" }),
    "data: {}",
    "event: response.completed\ninvalid: field\n\n",
    frame({ type: "unknown" }),
    frame(completed) + frame(completed),
    "data: {oops}\n\n",
    "data: {}\n\n",
    `${frame(completed)}data: {}`,
    frame(completed) + frame({ type: "unknown" }),
  ])
    test(`malformed or trailing data refused ${String(payload).slice(0, 20)} with Content-Type ${contentType}`, async () => {
      await expect(consume(payload, 16384, contentType)).rejects.toMatchObject({ code: "protocol" });
    });
for (const item of [
  { type: "web_search_call" },
  { type: "computer_call" },
  { type: "unknown" },
  { type: "function_call", name: "unoffered", arguments: "{}" },
]) {
  for (const event of [
    { type: "response.output_item.added", item },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { output: [item] } },
    { type: "response.created", response: { tools: [item] } },
  ])
    test(`hosted/unknown representations ${JSON.stringify(event)}`, async () => {
      await expect(consume(frame(event))).rejects.toMatchObject({ code: "policy" });
    });
}
test("late violation retains measured usage but not accumulated calls", async () => {
  await expect(
    consume(
      frame(completed) + frame({ type: "response.output_item.added", item: { type: "web_search_call" } }),
    ),
  ).rejects.toMatchObject({ code: "policy", usage: { input: 0 } });
});
for (const type of [
  "response.completed",
  "response.done",
  "response.incomplete",
  "response.in_progress",
  "response.failed",
])
  test(`post-terminal ${type} cannot overwrite measured usage`, async () => {
    const usage = { input: 0, cache_read: 20, cache_write: 0, output: 20, reasoning: 10, complete: false };
    const measurements: unknown[] = [];
    const failures: unknown[] = [];
    const raw = new CodexRawResponse(
      [],
      (error) => failures.push(error),
      (measured) => measurements.push(measured),
    );
    const late = {
      type,
      response: {
        status: "completed",
        output: [],
        usage: {
          input_tokens: 0,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    };
    const response = raw.wrap(
      new Response(frame(completed) + frame(late), {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    await expect(response.text()).rejects.toMatchObject({ code: "protocol", usage });
    expect(raw.usage).toEqual(usage);
    expect(raw.complete).toBe(false);
    expect(measurements).toEqual([usage]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ code: "protocol", usage });
  });
test("reader is backpressured and cancellation releases lock", async () => {
  let reads = 0;
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        reads++;
        c.enqueue(new TextEncoder().encode(": ping\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const raw = new CodexRawResponse([]);
  const result = raw.wrap(new Response(source, { headers: { "content-type": "text/event-stream" } }));
  expect(reads).toBe(0);
  const reader = result.body?.getReader();
  if (!reader) throw new Error("missing reader");
  await reader.read();
  expect(reads).toBe(1);
  await reader.cancel();
  expect(cancelled).toBe(true);
  expect(source.locked).toBe(false);
});
test("SSE rate limits retain bounded Retry-After headers", async () => {
  const raw = new CodexRawResponse([]);
  const response = raw.wrap(
    new Response(frame({ type: "error", code: "rate_limit_exceeded", message: "secret" }), {
      headers: { "content-type": "text/event-stream", "retry-after": "2" },
    }),
  );
  await expect(response.text()).rejects.toMatchObject({ code: "rate_limit", retryAfterMs: 2000 });
});
const nativeCall = { type: "function_call", id: "fc", call_id: "call", name: "read_file", arguments: "{}" };
for (const type of ["response.completed", "response.done", "response.incomplete"])
  test(`terminal ${type} requires a response even without calls`, async () => {
    for (const prefix of [
      "",
      frame({ type: "response.output_item.added", item: { ...nativeCall, arguments: "{" } }),
    ])
      await expect(consume(prefix + frame({ type }))).rejects.toMatchObject({ code: "protocol" });
  });
for (const field of ["id", "call_id"])
  test(`empty native ${field} is refused`, async () => {
    const item = { ...nativeCall, [field]: "" };
    await expect(
      consume(
        frame({ type: "response.output_item.added", item }) +
          frame({ type: "response.output_item.done", item }) +
          frame({ ...completed, response: { ...completed.response, output: [item] } }),
      ),
    ).rejects.toMatchObject({ code: "protocol" });
  });
test("unfinished native calls cannot complete successfully", async () => {
  await expect(
    consume(frame({ type: "response.output_item.added", item: nativeCall }) + frame(completed)),
  ).rejects.toMatchObject({ code: "protocol" });
});
for (const delta of ["{oops", '{"path":"other"}'])
  test("accumulated arguments must be strict and agree with completed arguments", async () => {
    await expect(
      consume(
        frame({ type: "response.output_item.added", item: { ...nativeCall, arguments: "" } }) +
          frame({ type: "response.function_call_arguments.delta", item_id: "fc", delta }) +
          frame({ type: "response.output_item.done", item: nativeCall }) +
          frame({ ...completed, response: { ...completed.response, output: [nativeCall] } }),
      ),
    ).rejects.toMatchObject({ code: "protocol" });
  });
test("terminal calls must reconcile with completed streamed calls", async () => {
  await expect(
    consume(
      frame({ type: "response.output_item.added", item: nativeCall }) +
        frame({ type: "response.output_item.done", item: nativeCall }) +
        frame({
          ...completed,
          response: { ...completed.response, output: [{ ...nativeCall, arguments: '{"path":"different"}' }] },
        }),
    ),
  ).rejects.toMatchObject({ code: "protocol" });
});
test("null lifecycle accounting is unavailable, not malformed", async () => {
  const raw = await consume(
    frame({ type: "response.created", response: { usage: null } }) + frame(completed),
  );
  expect(raw.usage).toMatchObject({ input: 0, output: 20 });
});
test("first terminal measurement survives hosted output rejection", async () => {
  await expect(
    consume(
      frame({ ...completed, response: { ...completed.response, output: [{ type: "web_search_call" }] } }),
    ),
  ).rejects.toMatchObject({
    code: "policy",
    usage: { input: 0, cache_read: 20, output: 20, reasoning: 10 },
  });
});
test("sparse failure usage retains previously measured counters", async () => {
  await expect(
    consume(
      frame({ type: "response.in_progress", response: { usage: completed.response.usage } }) +
        frame({ type: "response.failed", response: { usage: {}, error: { code: "invalid_api_key" } } }),
    ),
  ).rejects.toMatchObject({ code: "auth", usage: { input: 0, cache_read: 20, output: 20, reasoning: 10 } });
});
for (const retry of [
  "-1",
  "+1",
  "not a date",
  "2020-01-01",
  "January 1, 2020",
  "Wed, 01 Jan 2020 00:00:00 UTC",
])
  test(`malformed Retry-After ${retry} fails closed for HTTP and SSE`, async () => {
    expect(classifyCodexError(429, {}, retry)).toMatchObject({
      code: "quota_uncertain",
      retryable: false,
      retryAfterMs: undefined,
    });
    const raw = new CodexRawResponse([]);
    await expect(
      raw
        .wrap(
          new Response(frame({ type: "error", code: "rate_limit_exceeded" }), {
            headers: { "content-type": "text/event-stream", "retry-after": retry },
          }),
        )
        .text(),
    ).rejects.toMatchObject({ code: "quota_uncertain", retryable: false, retryAfterMs: undefined });
  });
test("elapsed HTTP-date Retry-After remains retryable with zero delay for HTTP and SSE", async () => {
  const retry = new Date(Date.now() - 5000).toUTCString();
  expect(classifyCodexError(429, {}, retry)).toMatchObject({
    code: "rate_limit",
    retryable: true,
    retryAfterMs: 0,
  });
  const raw = new CodexRawResponse([]);
  await expect(
    raw
      .wrap(
        new Response(frame({ type: "error", code: "rate_limit_exceeded" }), {
          headers: { "content-type": "text/event-stream", "retry-after": retry },
        }),
      )
      .text(),
  ).rejects.toMatchObject({ code: "rate_limit", retryable: true, retryAfterMs: 0 });
  expect(classifyCodexError(429, {}, "not a date").code).toBe("quota_uncertain");
});
for (const retry of [
  "Sun, 06 Nov 1994 08:49:37 GMT",
  "Sunday, 06-Nov-94 08:49:37 GMT",
  "Sun Nov  6 08:49:37 1994",
])
  test(`supported elapsed HTTP-date ${retry} clamps to zero`, () => {
    expect(classifyCodexError(429, {}, retry)).toMatchObject({
      code: "rate_limit",
      retryable: true,
      retryAfterMs: 0,
    });
  });
test("HTTP-date Retry-After enforces the inclusive 60-second bound for HTTP and SSE", async () => {
  const originalNow = Date.now;
  const now = 1700000000000;
  Date.now = () => now;
  try {
    for (const seconds of [60, 61]) {
      const retry = new Date(now + seconds * 1000).toUTCString();
      const expected =
        seconds === 60
          ? { code: "rate_limit", retryable: true, retryAfterMs: 60000 }
          : { code: "quota_uncertain", retryable: false, retryAfterMs: undefined };
      expect(classifyCodexError(429, {}, retry)).toMatchObject(expected);
      const raw = new CodexRawResponse([]);
      await expect(
        raw
          .wrap(
            new Response(frame({ type: "error", code: "rate_limit_exceeded" }), {
              headers: { "content-type": "text/event-stream", "retry-after": retry },
            }),
          )
          .text(),
      ).rejects.toMatchObject(expected);
    }
  } finally {
    Date.now = originalNow;
  }
});
test("short HTTP-date Retry-After supports HTTP and SSE rate limits", async () => {
  const retry = new Date(Date.now() + 5000).toUTCString();
  expect(classifyCodexError(429, {}, retry)).toMatchObject({ code: "rate_limit", retryable: true });
  const raw = new CodexRawResponse([]);
  await expect(
    raw
      .wrap(
        new Response(frame({ type: "error", code: "rate_limit_exceeded" }), {
          headers: { "content-type": "text/event-stream", "retry-after": retry },
        }),
      )
      .text(),
  ).rejects.toMatchObject({ code: "rate_limit" });
  expect(classifyCodexError(429, {}, new Date(Date.now() + 3600000).toUTCString()).code).toBe(
    "quota_uncertain",
  );
});
test("valid streamed object arguments reconcile across deltas and terminal output", async () => {
  const item = { ...nativeCall, arguments: '{"path":"README.md"}' };
  const raw = await consume(
    frame({ type: "response.output_item.added", item: { ...item, arguments: "" } }) +
      frame({ type: "response.function_call_arguments.delta", item_id: "fc", delta: '{"path":' }) +
      frame({ type: "response.function_call_arguments.delta", item_id: "fc", delta: '"README.md"}' }) +
      frame({ type: "response.function_call_arguments.done", item_id: "fc", arguments: item.arguments }) +
      frame({ type: "response.output_item.done", item }) +
      frame({ ...completed, response: { ...completed.response, output: [item] } }),
    1,
  );
  expect(raw.complete).toBe(true);
});
test("escaped streamed arguments accept semantically equivalent canonical terminal items", async () => {
  const escaped = `{"path":"${String.fromCharCode(92)}u0061"}`;
  const item = { ...nativeCall, arguments: '{"path":"a"}' };
  const raw = await consume(
    frame({ type: "response.output_item.added", item: { ...item, arguments: "" } }) +
      frame({ type: "response.function_call_arguments.delta", item_id: "fc", delta: escaped.slice(0, 12) }) +
      frame({ type: "response.function_call_arguments.delta", item_id: "fc", delta: escaped.slice(12) }) +
      frame({ type: "response.function_call_arguments.done", item_id: "fc", arguments: escaped }) +
      frame({ type: "response.output_item.done", item }) +
      frame({ ...completed, response: { ...completed.response, output: [item] } }),
    1,
  );
  expect(raw.complete).toBe(true);
});
test("null and sparse usage never erase earlier measurements and explicit updates remain inclusive", async () => {
  const raw = await consume(
    frame({ type: "response.in_progress", response: { usage: completed.response.usage } }) +
      frame({ type: "response.in_progress", response: { usage: null } }) +
      frame({
        ...completed,
        response: { ...completed.response, usage: { output_tokens: 40, input_tokens_details: {} } },
      }),
  );
  expect(raw.usage).toMatchObject({ input: 0, cache_read: 20, output: 30, reasoning: 10 });
  await expect(
    consume(frame({ type: "response.created", response: { usage: "bad" } }) + frame(completed)),
  ).rejects.toMatchObject({ code: "protocol" });
});
test("structured classifications ignore friendly strings and secrets", () => {
  expect(classifyCodexError(401, { error: { message: "secret" } }).code).toBe("auth");
  expect(classifyCodexError(429, { error: { code: "rate_limit_exceeded" } }, "2")).toMatchObject({
    code: "rate_limit",
    retryAfterMs: 2000,
  });
  expect(
    classifyCodexError(429, { error: { code: "usage_limit_reached", resets_at: Date.now() / 1000 + 60 } })
      .code,
  ).toBe("exhausted");
  expect(classifyCodexError(429, { error: { code: "insufficient_quota", message: "secret" } }).code).toBe(
    "quota_uncertain",
  );
  expect(classifyCodexError(429, { error: { message: "usage limit reached secret" } }).code).toBe(
    "quota_uncertain",
  );
});

for (const event of [
  { type: "error", code: "server_error", message: "private-provider-diagnostic" },
  { type: "error", error: { code: "server_error", message: "private-provider-diagnostic" } },
  {
    type: "response.failed",
    response: { status: "failed", error: { code: "server_error", message: "private-provider-diagnostic" } },
  },
]) {
  test(`status-less provider server_error SSE is retryable without inventing HTTP status: ${JSON.stringify(event)}`, async () => {
    let failure: unknown;
    const raw = new CodexRawResponse([], (error) => {
      failure = error;
    });
    await expect(raw.wrap(new Response(frame(event))).text()).rejects.toMatchObject({
      code: "provider_transient",
      retryable: true,
    });
    expect(failure).toMatchObject({
      code: "provider_transient",
      status: undefined,
      protocolOrigin: undefined,
    });
    expect(JSON.stringify(failure) + String(failure)).not.toContain("private-provider-diagnostic");
  });
}

for (const value of [
  { code: "unknown", message: "server_error" },
  { type: "server_error" },
  { code: "SERVER_ERROR" },
  { code: "server_error", type: "unknown" },
  { code: "server_error", type: "policy" },
  { code: "server_error", status: 500 },
  { code: "server_error", status_code: 500 },
  { code: "server_error", type: null },
  { code: "server_error", error: null },
  { code: "server_error", error: false },
  { code: "server_error", resets_at: 123 },
  { status: "completed", error: { code: "server_error" } },
  { type: "unknown", error: { code: "server_error" } },
  { code: "unknown", error: { code: "server_error" } },
]) {
  test(`unknown/conflicting provider classifications stay nonretryable: ${JSON.stringify(value)}`, () => {
    expect(classifyCodexError(undefined, value, "0")).toMatchObject({ code: "protocol", retryable: false });
  });
}
for (const [type, expected] of [
  ["authentication_error", "auth"],
  ["usage_limit_reached", "exhausted"],
  ["insufficient_quota", "quota_uncertain"],
] as const) {
  test(`auth/quota classification precedes provider server_error: ${type}`, () => {
    for (const value of [
      { code: "server_error", type },
      { type, error: { code: "server_error" } },
    ])
      expect(classifyCodexError(undefined, value)).toMatchObject({ code: expected, retryable: false });
  });
}

for (const value of [
  { code: "server_error", type: "rate_limit_exceeded" },
  { code: "rate_limit_exceeded", error: { code: "server_error" } },
]) {
  test(`rate-limit precedence survives mixed server errors: ${JSON.stringify(value)}`, () => {
    for (const retryAfter of [undefined, "invalid", "61"])
      expect(classifyCodexError(undefined, value, retryAfter)).toMatchObject({
        code: "quota_uncertain",
        retryable: false,
        retryAfterMs: undefined,
      });
    expect(classifyCodexError(undefined, value, "2")).toMatchObject({
      code: "rate_limit",
      retryable: true,
      retryAfterMs: 2000,
      status: undefined,
    });
  });
}

test("provider server_error never bypasses response tool policy", () => {
  expect(() =>
    new CodexRawResponse([]).validate({
      type: "response.failed",
      response: {
        error: { code: "server_error" },
        tools: [{ type: "function", name: "unoffered" }],
      },
    }),
  ).toThrow(expect.objectContaining({ code: "policy", retryable: false }));
});
