import { isDeepStrictEqual } from "node:util";
import { workerData } from "node:worker_threads";

let dispatched = false;
const frame = (value: unknown) => `data: ${JSON.stringify(value)}

`;
/** Synthetic native boundary: never delegates to network, including OAuth. */
export const nativeCodexFetch = (async (url: unknown, init?: RequestInit) => {
  if (String(url) !== "https://chatgpt.com/backend-api/codex/responses")
    throw new Error("real egress/OAuth forbidden");
  if (dispatched) throw new Error("duplicate dispatch refused");
  dispatched = true;
  const request = JSON.parse(workerData.request);
  const body = JSON.parse(String(init?.body));
  if (
    String(url) !== "https://chatgpt.com/backend-api/codex/responses" ||
    init?.method !== "POST" ||
    init.redirect !== "manual" ||
    body.model !== "gpt-5.6-luna" ||
    body.model !== request.model ||
    body.instructions !== request.instructions ||
    !body.instructions ||
    request.tools.length !== 0 ||
    !isDeepStrictEqual(body.tools ?? [], []) ||
    request.reasoningEffort !== undefined ||
    body.reasoning !== undefined ||
    body.tool_choice !== "auto" ||
    body.store !== false ||
    body.stream !== true ||
    ["response_format", "max_tokens", "max_output_tokens", "max_completion_tokens"].some((key) =>
      Object.hasOwn(body, key),
    )
  )
    throw new Error("gate request contract refused");
  if (workerData.unknownEvent)
    return new Response(frame({ type: "unrecognized", poison: "SECRET provider code /private/account" }));
  if (workerData.providerError) {
    const poison = "SECRET provider code /private/account";
    return new Response(
      frame({ type: "response.created", response: { id: "gate_response" } }) +
        frame({ type: "error", code: poison, message: poison }),
      { status: 200, headers: {} },
    );
  }
  const item = {
    type: "message",
    id: "gate_msg",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: JSON.stringify([{ path: "src/example.ts", treatment: "full", reason: "inspect logic" }]),
      },
    ],
  };
  const data =
    frame({ type: "response.created", response: { id: "gate_response" } }) +
    (workerData.metadata
      ? frame({ type: "response.metadata", headers: {}, metadata: {} }) +
        frame({ type: "codex.response.metadata", metadata: {} })
      : "") +
    frame({ type: "response.output_item.added", item }) +
    frame({
      type: "response.content_part.added",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    }) +
    frame({
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: item.content[0]?.text,
    }) +
    frame({ type: "response.output_item.done", item }) +
    frame({
      type: "response.completed",
      response: {
        id: "gate_response",
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 100,
          input_tokens_details: {
            cached_tokens: 20,
            ...(workerData.measuredCacheWrite ? { cache_write_tokens: 0 } : {}),
          },
          output_tokens: 30,
          output_tokens_details: { reasoning_tokens: 10 },
        },
      },
    });
  // Only terminal framing differs. The final blank line is absent in the negative.
  const bytes = new TextEncoder().encode(workerData.truncated ? data.slice(0, -1) : data);
  return new Response(bytes, { status: 200, headers: {} });
}) as unknown as typeof fetch;
