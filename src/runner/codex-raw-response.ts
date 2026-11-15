import { isDeepStrictEqual } from "node:util";
import {
  CODEX_INFORMATIONAL_EVENTS,
  CODEX_QUOTA_POLICY,
  CODEX_RESPONSE_EVENTS,
  type CodexRejectedEventLabel,
  codexRejectedEventLabel,
  isCodexRejectedEventLabel,
} from "./codex-capabilities.ts";
import { MAX_RESPONSE_BYTES } from "./transport.ts";

/** Host validation boundaries only; absence means unknown, not undispatched. */
export const CODEX_PROTOCOL_ORIGINS = [
  "worker-start",
  "worker-ipc",
  "worker-bootstrap",
  "sdk-import",
  "request-conversion",
  "response-envelope",
  "sse-framing",
  "sse-schema",
  "sse-event-shape",
  "sse-event-type",
  "sse-post-terminal",
  "sse-terminal-envelope",
  "sse-response-shape",
  "sse-delta",
  "sse-item-shape",
  "sse-part-shape",
  "sse-call",
  "sse-provider-error",
  "usage-validation",
  "sdk-event",
  "sdk-message",
  "native-response",
  "lifecycle-request",
] as const;
export type CodexProtocolOrigin = (typeof CODEX_PROTOCOL_ORIGINS)[number];
export function isCodexProtocolOrigin(value: unknown): value is CodexProtocolOrigin {
  return typeof value === "string" && (CODEX_PROTOCOL_ORIGINS as readonly string[]).includes(value);
}

export type CodexFailureCode =
  | "auth"
  | "rate_limit"
  | "provider_transient"
  | "exhausted"
  | "quota_uncertain"
  | "network"
  | "redirect"
  | "size"
  | "protocol"
  | "policy"
  | "abort"
  | "http";
export interface CodexUsage {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  complete: boolean;
}
export const emptyCodexUsage = (): CodexUsage => ({
  input: 0,
  cache_read: 0,
  cache_write: 0,
  output: 0,
  reasoning: 0,
  complete: false,
});
/** Allowlisted fields only: no raw causes or provider diagnostics. */
export class CodexTransportError extends Error {
  readonly retryable: boolean;
  readonly protocolOrigin?: CodexProtocolOrigin;
  readonly protocolEvent?: CodexRejectedEventLabel;
  constructor(
    readonly code: CodexFailureCode,
    readonly usage = emptyCodexUsage(),
    readonly status?: number,
    readonly retryAfterMs?: number,
    readonly resetAt?: number,
    protocolOrigin?: CodexProtocolOrigin,
    protocolEvent?: CodexRejectedEventLabel,
  ) {
    super(`Codex request ${code}`);
    this.name = "CodexTransportError";
    if (code === "protocol" && isCodexProtocolOrigin(protocolOrigin)) this.protocolOrigin = protocolOrigin;
    if (
      code === "protocol" &&
      this.protocolOrigin === "sse-event-type" &&
      isCodexRejectedEventLabel(protocolEvent)
    )
      this.protocolEvent = protocolEvent;
    this.retryable =
      code === "network" ||
      code === "rate_limit" ||
      code === "provider_transient" ||
      (code === "http" && !!status && status >= 500);
  }
}
/** Rebind accounting without copying arbitrary diagnostics; precise typed origins win. */
export function codexProtocolFailure(
  error: unknown,
  origin: CodexProtocolOrigin,
  usage = error instanceof CodexTransportError ? error.usage : emptyCodexUsage(),
): CodexTransportError {
  return error instanceof CodexTransportError
    ? new CodexTransportError(
        error.code,
        usage,
        error.status,
        error.retryAfterMs,
        error.resetAt,
        isCodexProtocolOrigin(error.protocolOrigin) ? error.protocolOrigin : origin,
        error.protocolEvent,
      )
    : new CodexTransportError("protocol", usage, undefined, undefined, undefined, origin);
}
export function object(value: unknown, origin?: CodexProtocolOrigin): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CodexTransportError("protocol", undefined, undefined, undefined, undefined, origin);
  return value as Record<string, unknown>;
}
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
function measured(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const n = count(value);
  if (n === undefined) throw codexProtocolFailure(undefined, "usage-validation");
  return n;
}
export function codexUsage(value: unknown): CodexUsage {
  const raw = object(value, "usage-validation");
  const input = measured(raw.input_tokens);
  const output = measured(raw.output_tokens);
  const inputDetails =
    raw.input_tokens_details === undefined ? undefined : object(raw.input_tokens_details, "usage-validation");
  const outputDetails =
    raw.output_tokens_details === undefined
      ? undefined
      : object(raw.output_tokens_details, "usage-validation");
  const cached = measured(inputDetails?.cached_tokens);
  const written = measured(inputDetails?.cache_write_tokens);
  const reasoning = measured(outputDetails?.reasoning_tokens);
  if (
    (input !== undefined && cached !== undefined && cached > input) ||
    (input !== undefined && written !== undefined && written > input) ||
    (input !== undefined && cached !== undefined && written !== undefined && written > input - cached) ||
    (output !== undefined && reasoning !== undefined && reasoning > output)
  )
    throw codexProtocolFailure(undefined, "usage-validation");
  return {
    // An unknown cache partition cannot be priced as measured ordinary input.
    // Incomplete counters are lower bounds, not a preserved inclusive total.
    input:
      input === undefined || cached === undefined || written === undefined ? 0 : input - cached - written,
    cache_read: cached ?? 0,
    cache_write: written ?? 0,
    output: output === undefined ? 0 : output - (reasoning ?? 0),
    reasoning: reasoning ?? 0,
    complete: [input, output, cached, written, reasoning].every((v) => v !== undefined),
  };
}
// HTTP-date: IMF-fixdate and the two obsolete HTTP forms, not Date.parse's loose grammar.
const httpDateSyntax = [
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/,
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), [0-9]{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/,
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[0-9]{2}| [0-9]) [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$/,
];
export function classifyCodexError(
  status: number | undefined,
  value: unknown,
  retryAfter?: string | null,
  usage = emptyCodexUsage(),
): CodexTransportError {
  let error: Record<string, unknown> = {};
  let providerTransient = false;
  let root: Record<string, unknown> = {};
  try {
    root = object(value);
    error = root.error === undefined ? root : object(root.error);
    // Responses ResponseError.code explicitly identifies this server-side failure.
    // Types/messages alone or conflicting envelope classifications confer no retry authority.
    providerTransient =
      error.code === "server_error" &&
      (error.type === undefined || error.type === "error") &&
      (root.code === undefined || root.code === "server_error") &&
      (root.type === undefined || root.type === "error") &&
      error.status === undefined &&
      error.status_code === undefined &&
      (root.status === undefined || (root !== error && root.status === "failed")) &&
      root.status_code === undefined &&
      error.resets_at === undefined &&
      root.resets_at === undefined;
  } catch {}
  const codes = [error.code, error.type, root.code, root.type];
  const resetSeconds = count(error.resets_at);
  const resetAt =
    resetSeconds !== undefined &&
    resetSeconds * 1000 > Date.now() &&
    resetSeconds * 1000 <= Date.now() + CODEX_QUOTA_POLICY.maxResetDays * 86400000
      ? resetSeconds * 1000
      : undefined;
  const delay = retryAfter
    ? /^\d+(?:\.\d+)?$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : httpDateSyntax.some((syntax) => syntax.test(retryAfter))
        ? Math.max(0, Date.parse(retryAfter) - Date.now())
        : Number.NaN
    : Number.NaN;
  const retryAfterMs =
    Number.isFinite(delay) && delay >= 0 && delay <= CODEX_QUOTA_POLICY.retryAfterSeconds * 1000
      ? delay
      : undefined;
  const code: CodexFailureCode =
    status === 401 ||
    status === 403 ||
    codes.some((c) => c === "invalid_api_key" || c === "authentication_error")
      ? "auth"
      : codes.some((c) => typeof c === "string" && CODEX_QUOTA_POLICY.exhausted.includes(c))
        ? "exhausted"
        : codes.some((c) => typeof c === "string" && CODEX_QUOTA_POLICY.uncertain.includes(c))
          ? "quota_uncertain"
          : status === 429 || codes.includes("rate_limit_exceeded")
            ? retryAfterMs !== undefined
              ? "rate_limit"
              : "quota_uncertain"
            : status === undefined && error.code === "server_error"
              ? providerTransient
                ? "provider_transient"
                : "protocol"
              : status !== undefined
                ? "http"
                : "protocol";
  return new CodexTransportError(code, usage, status, retryAfterMs, resetAt, "sse-provider-error");
}
const events = new Set(CODEX_RESPONSE_EVENTS);
export function validateCodexItem(value: unknown, offered: readonly string[], declaration = false): void {
  const item = object(value, "sse-item-shape");
  if (item.type === "function" && declaration) {
    if (!offered.includes(String(item.name))) throw new CodexTransportError("policy");
    return;
  }
  if (item.type === "function_call" && !declaration) {
    if (typeof item.name !== "string" || !offered.includes(item.name))
      throw new CodexTransportError("policy");
    if (
      typeof item.id !== "string" ||
      !item.id ||
      typeof item.call_id !== "string" ||
      !item.call_id ||
      typeof item.arguments !== "string"
    )
      throw codexProtocolFailure(undefined, "sse-item-shape");
    return;
  }
  if (declaration || (item.type !== "message" && item.type !== "reasoning"))
    throw new CodexTransportError("policy");
  for (const field of ["content", "summary"]) {
    if (item[field] !== undefined) {
      if (!Array.isArray(item[field])) throw codexProtocolFailure(undefined, "sse-item-shape");
      for (const part of item[field] as unknown[]) validatePart(part, item.type === "reasoning");
    }
  }
}
function validatePart(value: unknown, reasoning: boolean) {
  const part = object(value, "sse-part-shape");
  if (
    !(reasoning ? ["summary_text", "reasoning_text"] : ["output_text", "refusal"]).includes(String(part.type))
  )
    throw new CodexTransportError("policy");
  if (typeof (part.type === "refusal" ? part.refusal : part.text) !== "string")
    throw codexProtocolFailure(undefined, "sse-part-shape");
}
/** One reader, no tee; only validated complete frames reach the SDK. */
export class CodexRawResponse {
  usage = emptyCodexUsage();
  complete = false;
  private terminal = false;
  private retryAfter: string | null = null;
  private counters: Record<string, unknown> = {};
  private calls = new Map<
    string,
    { callId: string; name: string; accumulated: string; arguments?: Record<string, unknown>; done: boolean }
  >();
  private activeCall: string | undefined;
  private recordUsage(value: unknown): void {
    const raw = object(value, "usage-validation");
    const merged = { ...this.counters };
    for (const key of ["input_tokens", "output_tokens"]) if (raw[key] !== undefined) merged[key] = raw[key];
    for (const key of ["input_tokens_details", "output_tokens_details"])
      if (raw[key] !== undefined)
        merged[key] = {
          ...(merged[key] as Record<string, unknown> | undefined),
          ...object(raw[key], "usage-validation"),
        };
    const usage = codexUsage(merged);
    this.counters = merged;
    this.usage = usage;
    this.onUsage(usage);
  }
  private arguments(value: unknown): Record<string, unknown> {
    try {
      if (typeof value !== "string") throw new Error();
      return object(JSON.parse(value));
    } catch {
      throw codexProtocolFailure(undefined, "sse-call", this.usage);
    }
  }
  private callItem(value: unknown, done: boolean): void {
    const item = object(value, "sse-call");
    if (item.type !== "function_call") {
      if (this.activeCall !== undefined) throw codexProtocolFailure(undefined, "sse-call", this.usage);
      return;
    }
    const id = String(item.id);
    const call = this.calls.get(id);
    if (!done) {
      if (
        call ||
        this.activeCall !== undefined ||
        [...this.calls.values()].some((c) => c.callId === item.call_id)
      )
        throw codexProtocolFailure(undefined, "sse-call", this.usage);
      this.calls.set(id, {
        callId: String(item.call_id),
        name: String(item.name),
        accumulated: String(item.arguments),
        done: false,
      });
      this.activeCall = id;
      return;
    }
    if (
      !call ||
      call.done ||
      this.activeCall !== id ||
      call.callId !== item.call_id ||
      call.name !== item.name
    )
      throw codexProtocolFailure(undefined, "sse-call", this.usage);
    const args = this.arguments(item.arguments);
    if (
      (call.accumulated && !isDeepStrictEqual(this.arguments(call.accumulated), args)) ||
      (call.arguments && !isDeepStrictEqual(call.arguments, args))
    )
      throw codexProtocolFailure(undefined, "sse-call", this.usage);
    call.arguments = args;
    call.done = true;
    this.activeCall = undefined;
  }
  private reconcile(output: unknown): void {
    if (this.activeCall !== undefined || [...this.calls.values()].some((call) => !call.done))
      throw codexProtocolFailure(undefined, "sse-call", this.usage);
    if (output === undefined && this.calls.size === 0) return;
    if (!Array.isArray(output)) throw codexProtocolFailure(undefined, "sse-call", this.usage);
    const seen = new Set<string>();
    for (const value of output) {
      const item = object(value, "sse-call");
      if (item.type !== "function_call") continue;
      const id = String(item.id);
      const call = this.calls.get(id);
      if (
        !call ||
        seen.has(id) ||
        call.name !== item.name ||
        call.callId !== item.call_id ||
        !isDeepStrictEqual(call.arguments, this.arguments(item.arguments))
      )
        throw codexProtocolFailure(undefined, "sse-call", this.usage);
      seen.add(id);
    }
    if (seen.size !== this.calls.size) throw codexProtocolFailure(undefined, "sse-call", this.usage);
  }
  constructor(
    private readonly offered: readonly string[],
    private readonly failure: (error: CodexTransportError) => void = () => {},
    private readonly onUsage: (usage: CodexUsage) => void = () => {},
  ) {}
  validate(value: unknown): "informational" | undefined {
    const event = object(value, "sse-event-shape");
    if (
      typeof event.type === "string" &&
      /^response\.(?:web_search|file_search|computer|code_interpreter|image_generation|mcp|tool)/.test(
        event.type,
      )
    )
      throw new CodexTransportError("policy", this.usage);
    if (CODEX_INFORMATIONAL_EVENTS.some((type) => type === event.type)) {
      if (this.terminal) throw codexProtocolFailure(undefined, "sse-post-terminal", this.usage);
      if (
        Object.keys(event).some(
          (key) =>
            !["type", "response_id", "sequence_number", "headers", "metadata", "safety_buffering"].includes(
              key,
            ),
        ) ||
        (event.response_id !== undefined && typeof event.response_id !== "string") ||
        (event.sequence_number !== undefined && count(event.sequence_number) === undefined)
      )
        throw codexProtocolFailure(undefined, "sse-event-shape", this.usage);
      for (const key of ["headers", "metadata", "safety_buffering"])
        if (event[key] !== undefined) {
          // The pinned source accepts any JSON safety_buffering value; retain only
          // its object/boolean/null forms and discard them with the whole frame.
          if (key === "safety_buffering" && (event[key] === null || typeof event[key] === "boolean"))
            continue;
          const value = object(event[key], "sse-event-shape");
          if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
            throw codexProtocolFailure(undefined, "sse-event-shape", this.usage);
        }
      return "informational";
    }
    if (event.type === "keepalive") {
      if (this.terminal) throw codexProtocolFailure(undefined, "sse-post-terminal", this.usage);
      if (
        Object.keys(event).length !== 2 ||
        Object.keys(event).some((key) => key !== "type" && key !== "sequence_number") ||
        count(event.sequence_number) === undefined
      )
        throw codexProtocolFailure(undefined, "sse-event-shape", this.usage);
      return "informational";
    }
    if (typeof event.type !== "string" || !events.has(event.type))
      throw new CodexTransportError(
        "protocol",
        this.usage,
        undefined,
        undefined,
        undefined,
        "sse-event-type",
        codexRejectedEventLabel(event.type),
      );
    if (event.item !== undefined) validateCodexItem(event.item, this.offered);
    if (event.part !== undefined) validatePart(event.part, event.type.startsWith("response.reasoning"));
    // Rejected post-terminal events must not change calls or measured accounting.
    if (this.terminal) throw codexProtocolFailure(undefined, "sse-post-terminal", this.usage);
    if (
      event.item !== undefined &&
      (event.type === "response.output_item.added" || event.type === "response.output_item.done")
    )
      this.callItem(event.item, event.type === "response.output_item.done");
    const terminal = ["response.completed", "response.done", "response.incomplete"].includes(event.type);
    if (terminal && event.response === undefined)
      throw codexProtocolFailure(undefined, "sse-terminal-envelope", this.usage);
    if (event.response !== undefined) {
      const response = object(event.response, "sse-response-shape");
      // First-terminal accounting is trustworthy independently of output policy rejection.
      if (response.usage !== undefined && response.usage !== null) this.recordUsage(response.usage);
      for (const [field, declaration] of [
        ["tools", true],
        ["output", false],
      ] as const) {
        if (response[field] !== undefined) {
          if (!Array.isArray(response[field])) throw codexProtocolFailure(undefined, "sse-response-shape");
          for (const item of response[field] as unknown[]) validateCodexItem(item, this.offered, declaration);
        }
      }
      if (terminal) this.reconcile(response.output);
      if (response.error || event.type === "response.failed")
        throw classifyCodexError(undefined, response, this.retryAfter, this.usage);
    }
    if (event.type === "error") throw classifyCodexError(undefined, event, this.retryAfter, this.usage);
    if (event.type === "response.cancelled") throw new CodexTransportError("abort", this.usage);
    if (["response.completed", "response.done", "response.incomplete"].includes(event.type))
      this.terminal = true;
    if (event.type.endsWith(".delta") && typeof event.delta !== "string")
      throw codexProtocolFailure(undefined, "sse-delta", this.usage);
    if (
      event.type === "response.function_call_arguments.delta" ||
      event.type === "response.function_call_arguments.done"
    ) {
      const call = typeof event.item_id === "string" ? this.calls.get(event.item_id) : undefined;
      if (!call || call.done || call.arguments || this.activeCall !== event.item_id)
        throw codexProtocolFailure(undefined, "sse-call", this.usage);
      if (event.name !== undefined && event.name !== call.name)
        throw new CodexTransportError("policy", this.usage);
      if (event.type.endsWith(".delta")) {
        call.accumulated += event.delta;
        if (Buffer.byteLength(call.accumulated) > MAX_RESPONSE_BYTES)
          throw new CodexTransportError("size", this.usage);
      } else {
        const args = this.arguments(event.arguments);
        if (call.accumulated && !isDeepStrictEqual(this.arguments(call.accumulated), args))
          throw codexProtocolFailure(undefined, "sse-call", this.usage);
        call.arguments = args;
      }
    }
  }
  wrap(response: Response, signal?: AbortSignal): Response {
    const contentType = response.headers.get("content-type");
    if (
      !response.body ||
      !(contentType === null ? response.status === 200 : /^text\/event-stream(?:;|$)/i.test(contentType))
    )
      throw codexProtocolFailure(undefined, "response-envelope", this.usage);
    this.retryAfter = response.headers.get("retry-after");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let finalFrame = "";
    let pending = "";
    let data: string[] = [];
    let eventName = "";
    let bytes = 0;
    let frameBytes = 0;
    let frames = 0;
    let released = false;
    let failing = false;
    const release = async (cancel: boolean) => {
      if (released) return;
      released = true;
      signal?.removeEventListener("abort", abort);
      try {
        if (cancel) await reader.cancel();
      } catch {
      } finally {
        reader.releaseLock();
      }
    };
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const fail = async (error: unknown) => {
      if (released || failing) return;
      failing = true;
      const safe =
        error instanceof CodexTransportError
          ? codexProtocolFailure(error, "sse-framing", this.usage)
          : new CodexTransportError(
              signal?.aborted ? "abort" : "protocol",
              this.usage,
              undefined,
              undefined,
              undefined,
              "sse-framing",
            );
      this.failure(safe);
      controller.error(safe);
      await release(true);
    };
    const abort = () => {
      void fail(new CodexTransportError("abort", this.usage));
    };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>(
      {
        start(c) {
          controller = c;
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        },
        pull: async (c) => {
          if (released) return;
          try {
            let output = "";
            while (!output) {
              const next = await readCodexChunk(reader, signal);
              if (released) return;
              if (next.done) {
                pending += decoder.decode();
                if (pending || data.length || frameBytes || eventName || !this.terminal)
                  throw codexProtocolFailure(undefined, "sse-framing", this.usage);
                this.complete = true;
                if (finalFrame) c.enqueue(encoder.encode(finalFrame));
                c.close();
                await release(false);
                return;
              }
              bytes += next.value.byteLength;
              if (bytes > MAX_RESPONSE_BYTES) throw new CodexTransportError("size", this.usage);
              pending += decoder.decode(next.value, { stream: true });
              while (pending.includes("\n")) {
                const pos = pending.indexOf("\n");
                const line = pending.slice(0, pos).replace(/\r$/, "");
                pending = pending.slice(pos + 1);
                frameBytes += Buffer.byteLength(line);
                if (frameBytes > MAX_RESPONSE_BYTES) throw new CodexTransportError("size", this.usage);
                if (!line) {
                  if (data.length) {
                    if (++frames > CODEX_QUOTA_POLICY.maxFrames)
                      throw new CodexTransportError("size", this.usage);
                    const text = data.join("\n");
                    if (text === "[DONE]") {
                      if (!this.terminal) throw codexProtocolFailure(undefined, "sse-framing");
                    } else {
                      const event = JSON.parse(text);
                      if (eventName && eventName !== object(event).type)
                        throw codexProtocolFailure(undefined, "sse-framing");
                      const informational = this.validate(event) === "informational";
                      const frame = `data: ${JSON.stringify(event)}\n\n`;
                      // The SDK returns at its terminal event. Withhold it until native EOF,
                      // so late violations and incomplete trailing frames cannot escape.
                      if (!informational) {
                        if (this.terminal) finalFrame = frame;
                        else output += frame;
                      }
                    }
                  }
                  data = [];
                  eventName = "";
                  frameBytes = 0;
                } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
                else if (line.startsWith("event:")) eventName = line.slice(6).trim();
                else if (!line.startsWith(":")) throw codexProtocolFailure(undefined, "sse-framing");
              }
              if (!output && !pending && !data.length) output = ": heartbeat\n\n";
            }
            c.enqueue(encoder.encode(output));
          } catch (error) {
            await fail(error);
          }
        },
        cancel: () => release(true),
      },
      { highWaterMark: 0 },
    );
    return new Response(stream, {
      status: response.status,
      headers: { "content-type": "text/event-stream" },
    });
  }
}
async function readCodexChunk(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">,
  signal?: AbortSignal,
) {
  try {
    return await reader.read();
  } catch {
    throw new CodexTransportError(signal?.aborted ? "abort" : "network");
  }
}
export async function readCodexError(response: Response, signal?: AbortSignal): Promise<unknown> {
  if (!response.body) return {};
  const reader = response.body.getReader();
  let bytes = 0;
  const storage = new Uint8Array(MAX_RESPONSE_BYTES);
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw new CodexTransportError("abort");
    while (true) {
      const next = await readCodexChunk(reader, signal);
      if (signal?.aborted) throw new CodexTransportError("abort");
      if (next.done) break;
      if (bytes + next.value.byteLength > MAX_RESPONSE_BYTES) throw new CodexTransportError("size");
      storage.set(next.value, bytes);
      bytes += next.value.byteLength;
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(storage.subarray(0, bytes));
      return text.trim() ? JSON.parse(text) : {};
    } catch {
      // Bounded undecodable HTTP error bodies carry no structured evidence.
      // Preserve status/Retry-After classification without exposing body text.
      // Reader, size and cancellation failures above must still propagate.
      return {};
    }
  } catch (error) {
    if (error instanceof CodexTransportError) throw error;
    throw new CodexTransportError(
      signal?.aborted ? "abort" : "protocol",
      undefined,
      undefined,
      undefined,
      undefined,
      "response-envelope",
    );
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } catch {}
    reader.releaseLock();
  }
}
