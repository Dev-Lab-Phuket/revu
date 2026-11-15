import { workerData } from "node:worker_threads";

let calls = 0;
let decoderAccumulatedResolve = () => {};
const accumulated = new Promise<void>((resolve) => {
  decoderAccumulatedResolve = resolve;
});
export function decoderAccumulated() {
  decoderAccumulatedResolve();
}
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
export const nativeCodexFetch = (async (_url: unknown, init?: RequestInit) => {
  if (++calls > 1) throw new Error("SECOND PHYSICAL DISPATCH secret");
  const request = JSON.parse(workerData.request);
  const body = JSON.parse(String(init?.body));
  if (
    body.instructions !== request.instructions ||
    body.prompt_cache_key !== request.sessionId ||
    body.stream !== true ||
    body.tools[0].name !== "read_file" ||
    JSON.stringify(body.tools[0].parameters) !== JSON.stringify(request.tools[0].parameters)
  )
    throw new Error("fidelity");
  const mode = request.instructions;
  if (mode === "retry") return new Response('{"error":{"message":"fake-token-secret"}}', { status: 503 });
  if (mode === "hang")
    return new Response(
      new ReadableStream({
        start(c) {
          setInterval(() => {}, 10000);
          c.enqueue(
            new TextEncoder().encode(
              frame({
                type: "response.in_progress",
                response: {
                  usage: {
                    input_tokens: 100,
                    input_tokens_details: { cached_tokens: 20 },
                    output_tokens: 30,
                    output_tokens_details: { reasoning_tokens: 10 },
                  },
                },
              }),
            ),
          );
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  if (mode === "redirect") return new Response("fake-token-secret", { status: 307 });
  const reasoning = {
    type: "reasoning",
    id: "rs_1",
    summary: [{ type: "summary_text", text: "thinking" }],
    encrypted_content: mode.startsWith("account-signature")
      ? new Headers(init?.headers).get("chatgpt-account-id")
      : "opaque-encrypted",
  };
  const text = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    phase: "final_answer",
    content: [
      {
        type: "output_text",
        text:
          mode === "secret"
            ? request.accessToken
            : mode === "account-secret"
              ? new Headers(init?.headers).get("chatgpt-account-id")
              : "ok",
      },
    ],
  };
  const call = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "read_file",
    arguments: JSON.stringify({
      path: mode === "account-arguments" ? new Headers(init?.headers).get("chatgpt-account-id") : "README.md",
    }),
  };
  if (mode.startsWith("no-response-") || mode.startsWith("empty-")) {
    const item = {
      ...call,
      ...(mode === "empty-item-id" ? { id: "" } : {}),
      ...(mode === "empty-call-id" ? { call_id: "" } : {}),
    };
    let data = frame({ type: "response.output_item.added", item: { ...item, arguments: "" } });
    if (mode.startsWith("empty-")) {
      data +=
        frame({ type: "response.output_item.added", item: text }) +
        frame({ type: "response.output_item.done", item: text }) +
        frame({ type: "response.output_item.done", item }) +
        frame({ type: "response.completed", response: { status: "completed", output: [text, item] } });
    } else data += frame({ type: `response.${mode.slice("no-response-".length)}` });
    return new Response(data, { headers: { "content-type": "text/event-stream" } });
  }
  let data = frame({ type: "response.created", response: { id: "resp_1", tools: body.tools } });
  for (const item of [reasoning, text, call])
    data +=
      frame({ type: "response.output_item.added", item }) +
      frame({ type: "response.output_item.done", item });
  if (mode === "late-stream") {
    data += frame({
      type: "response.in_progress",
      response: { usage: { input_tokens: 100, output_tokens: 30 } },
    });
    let first = true;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          async pull(c) {
            if (first) {
              first = false;
              c.enqueue(new TextEncoder().encode(data));
              return;
            }
            await accumulated;
            c.enqueue(
              new TextEncoder().encode(
                frame({ type: "response.output_item.added", item: { type: "web_search_call" } }),
              ),
            );
            c.close();
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  if (mode === "late")
    data += frame({ type: "response.output_item.added", item: { type: "web_search_call" } });
  if (mode === "sse-auth")
    data += frame({ type: "error", code: "invalid_api_key", message: "fake-token-secret" });
  else
    data += frame({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [reasoning, text, call],
        ...(mode === "missing"
          ? {}
          : {
              usage: {
                input_tokens: 100,
                input_tokens_details: { cached_tokens: 20 },
                output_tokens: 30,
                output_tokens_details: { reasoning_tokens: 10 },
              },
            }),
      },
    });
  if (mode === "trailing") data += "data: {";
  // Verify the SDK replayed opaque state and composite tool-result IDs.
  if (request.messages.length > 0) {
    if (
      !body.input.some((i: { encrypted_content?: string }) => i.encrypted_content === "opaque-encrypted") ||
      !body.input.some(
        (i: { type: string; call_id?: string }) =>
          i.type === "function_call_output" && i.call_id === "call_1",
      )
    )
      throw new Error("continuation");
  }
  return new Response(data, { headers: { "content-type": "text/event-stream" } });
}) as unknown as typeof fetch;
