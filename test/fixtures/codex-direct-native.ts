import { isDeepStrictEqual } from "node:util";
import { workerData } from "node:worker_threads";

const frame = (value: unknown) => `data: ${JSON.stringify(value)}

`;
let dispatched = false;
/** Offline native boundary only; the pinned public SDK and production worker remain real. */
export const nativeCodexFetch = (async (_url: unknown, init?: RequestInit) => {
  if (dispatched) throw new Error("duplicate native dispatch");
  dispatched = true;
  const request = JSON.parse(workerData.request);
  const body = JSON.parse(String(init?.body));
  if (
    String(_url) !== "https://chatgpt.com/backend-api/codex/responses" ||
    body.model !== request.model ||
    !["gpt-5.4", "gpt-5.6-luna"].includes(body.model) ||
    body.instructions !== request.instructions ||
    !isDeepStrictEqual(
      body.tools,
      request.tools.map((t: { name: string; description: string; parameters: unknown }) => ({
        ...t,
        type: "function",
        strict: null,
      })),
    ) ||
    ["max_tokens", "max_output_tokens", "max_completion_tokens"].some((key) => Object.hasOwn(body, key)) ||
    (request.reasoningEffort && body.reasoning?.effort !== request.reasoningEffort)
  )
    throw new Error("native model/schema/effort policy changed");
  const continuation = request.messages.some((message: { role: string }) => message.role === "toolResult");
  if (
    continuation &&
    (!body.input.some(
      (item: { encrypted_content?: string }) => item.encrypted_content === "native-ciphertext",
    ) ||
      !body.input.some(
        (item: { type: string; call_id?: string; output?: string }) =>
          item.type === "function_call_output" &&
          item.call_id === "call_1" &&
          item.output ===
            request.messages
              .find((message: { role: string }) => message.role === "toolResult")
              ?.content.map((block: { text: string }) => block.text)
              .join("\n"),
      ))
  )
    throw new Error("native continuation lost");
  if (continuation && body.tool_choice !== "none") throw new Error("finalizer execution enabled");
  const reasoning = {
    type: "reasoning",
    id: "rs_1",
    summary: [{ type: "summary_text", text: "reasoning" }],
    encrypted_content: "native-ciphertext",
  };
  const text = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text: continuation ? "[]" : "" }],
  };
  // Deliberately return an offered call even when tool_choice is none.
  const call = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "read_file",
    arguments: JSON.stringify({ path: "src/runner/runner.ts" }),
  };
  const output = [reasoning, text, call];
  const echo =
    request.sessionId?.startsWith("echo-") && (!request.sessionId.endsWith("finalizer") || continuation);
  if (echo) {
    const secret = request.sessionId.includes("derived")
      ? (new Headers(init?.headers).get("chatgpt-account-id") as string)
      : request.sessionId.includes("account")
        ? (request.accountId as string)
        : (request.accessToken as string);
    const encoded = request.sessionId.includes("unicode")
      ? Array.from(
          secret,
          (char) => `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ).join("")
      : secret;
    const json = `[{"body":"${encoded}"}]`;
    const prefix = request.sessionId.includes("unmatched-quote")
      ? 'Unfinished "quote\n'
      : request.sessionId.includes("prose-quotes")
        ? 'The reviewer said "safe" but then "\n'
        : "";
    const outward = prefix + ["```json", json, "```"].join(String.fromCharCode(10));
    const split = outward.indexOf(encoded) + 3;
    output.splice(
      0,
      output.length,
      {
        ...text,
        content: [
          {
            type: "output_text",
            text: request.sessionId.includes("single") ? outward : outward.slice(0, split),
          },
        ],
      },
      ...(request.sessionId.includes("single")
        ? []
        : [{ ...text, id: "msg_2", content: [{ type: "output_text", text: outward.slice(split) }] }]),
      call,
    );
  }
  let data = frame({ type: "response.created", response: { id: "resp_1", tools: body.tools } });
  for (const item of output)
    data +=
      frame({ type: "response.output_item.added", item }) +
      frame({ type: "response.output_item.done", item });
  data += frame({
    type: "response.completed",
    response: {
      id: "resp_1",
      status: "completed",
      output,
      usage: {
        input_tokens: 100,
        input_tokens_details: {
          cached_tokens: 20,
          ...(request.sessionId?.startsWith("cache-write-positive")
            ? { cache_write_tokens: 60 }
            : request.sessionId?.startsWith("cache-write-zero")
              ? { cache_write_tokens: 0 }
              : {}),
        },
        output_tokens: 30,
        output_tokens_details: { reasoning_tokens: 10 },
      },
    },
  });
  // Byte bodies avoid Response's automatic text/plain header for strings.
  const headerless = body.model === "gpt-5.6-luna";
  const response = new Response(new TextEncoder().encode(data), {
    headers: headerless ? {} : { "content-type": "text/event-stream" },
  });
  if (response.headers.get("content-type") !== (headerless ? null : "text/event-stream"))
    throw new Error("native fixture content-type changed");
  return response;
}) as unknown as typeof fetch;
