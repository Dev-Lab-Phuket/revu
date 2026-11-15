import { record } from "./evidence.ts";

let observing = false;

/** Manual, sequential SSE probe only. No request bodies or raw responses are recorded.
 * 0.73.1 has no raw-response hook, so inspect bytes before its lossy normalizer. */
export function observeRawResponses(maxBytes: number, onEvent: (event: unknown) => void): () => void {
  if (observing) throw new Error("concurrent raw response probe refused");
  observing = true;
  const original = globalThis.fetch;
  const wrapped = (async (...args: Parameters<typeof fetch>) => {
    const response = await original(...args);
    if (!response.ok || !response.body) return response;
    const decoder = new TextDecoder();
    let bytes = 0;
    let buffer = "";
    let afterCarriageReturn = false;
    const inspect = (text: string) => {
      // SSE permits CR, LF, and CRLF, including CRLF split across byte chunks.
      // Normalize only the inspection copy; the SDK still receives original bytes.
      const inspectionText = afterCarriageReturn && text.startsWith("\n") ? text.slice(1) : text;
      if (text.length) afterCarriageReturn = text.endsWith("\r");
      buffer += inspectionText.replace(/\r\n?/g, "\n");
      while (true) {
        const boundary = /\n\n/.exec(buffer);
        if (!boundary) break;
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n")
          .trim();
        if (data && data !== "[DONE]") onEvent(JSON.parse(data));
      }
    };
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          const remaining = Math.max(0, maxBytes - bytes);
          const prefix = chunk.subarray(0, remaining);
          bytes += prefix.byteLength;
          // Complete frames inside the byte budget must not disappear when chunks coalesce.
          // Never decode or retain the over-cap suffix, even to classify hosted tools.
          inspect(decoder.decode(prefix, { stream: true }));
          if (chunk.byteLength > remaining) throw new Error("raw response bound");
          // Forward unchanged bytes only after inspection; no tee/unbounded second reader.
          controller.enqueue(chunk);
        },
        flush() {
          inspect(decoder.decode());
          if (buffer.trim()) throw new Error("incomplete raw response");
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof fetch;
  globalThis.fetch = wrapped;
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    globalThis.fetch = original;
    observing = false;
  };
}

/** Inspect declarations, output items, and hosted-call events before SDK normalization; never arguments, ids, or output text. */
export function hasUnexpectedRawTools(event: unknown, offered: ReadonlySet<string>): boolean {
  const raw = record(event);
  const response = record(raw.response);
  const unexpectedItem = (value: unknown) => {
    const item = record(value);
    if (item.type === "function_call") return !offered.has(String(item.name));
    return item.type !== "message" && item.type !== "reasoning";
  };
  if (raw.item && unexpectedItem(raw.item)) return true;
  if (Array.isArray(response.output) && response.output.some(unexpectedItem)) return true;
  if (
    Array.isArray(response.tools) &&
    response.tools.some((value) => {
      const tool = record(value);
      return tool.type !== "function" || !offered.has(String(tool.name));
    })
  )
    return true;
  return (
    typeof raw.type === "string" &&
    /^response\.(?:[^.]*_call(?:_[^.]+)?|mcp_list_tools)\./.test(raw.type) &&
    !/^response\.function_call(?:_[^.]+)?\./.test(raw.type)
  );
}
