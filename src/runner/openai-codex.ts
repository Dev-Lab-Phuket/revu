import { isDeepStrictEqual } from "node:util";
import type { Context } from "@mariozechner/pi-ai";
import { CODEX_RESPONSES_URL, lookupCodexModel } from "./codex-capabilities.ts";
import {
  CodexRawResponse,
  CodexTransportError,
  type CodexUsage,
  classifyCodexError,
  codexProtocolFailure,
  emptyCodexUsage,
  object,
  readCodexError,
  validateCodexItem,
} from "./codex-raw-response.ts";
import {
  type CodexInferenceRequest,
  codexInferenceRequest,
  codexNativeMessage,
} from "./codex-worker-protocol.ts";
import { MAX_RESPONSE_BYTES } from "./transport.ts";

export type { CodexInferenceRequest } from "./codex-worker-protocol.ts";

/** The sole schema cast bridges ordinary JSON Schema to the SDK TypeBox type. */
export function encodeCodexRequest(input: CodexInferenceRequest) {
  const parsed = codexInferenceRequest.safeParse(input);
  if (!parsed.success) throw codexProtocolFailure(undefined, "request-conversion");
  const request = parsed.data;
  const offered = request.tools.map((t) => t.name);
  if (new Set(offered).size !== offered.length) throw new CodexTransportError("policy");
  for (const message of request.messages) {
    if (message.role === "assistant")
      for (const block of message.content) {
        if (block.type === "toolCall" && !offered.includes(block.name))
          throw new CodexTransportError("policy");
        if (block.type === "thinking" && block.thinkingSignature) {
          let item: Record<string, unknown>;
          try {
            item = object(JSON.parse(block.thinkingSignature), "request-conversion");
          } catch (error) {
            throw codexProtocolFailure(error, "request-conversion");
          }
          if (item.type !== "reasoning") throw new CodexTransportError("policy");
          validateCodexItem(item, offered);
        }
      }
    if (message.role === "toolResult" && !offered.includes(message.toolName))
      throw new CodexTransportError("policy");
  }
  const model = lookupCodexModel(request.model);
  if (!model) throw new CodexTransportError("policy");
  const context = {
    systemPrompt: request.instructions,
    messages: request.messages,
    tools: request.tools,
  } as unknown as Context;
  return {
    model,
    context,
    options: {
      apiKey: request.accessToken,
      transport: "sse" as const,
      sessionId: request.sessionId,
      ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      maxRetries: 0,
      onPayload: (payload: unknown) => ({
        ...object(payload, "request-conversion"),
        instructions: request.instructions,
        tool_choice: request.toolChoice,
      }),
    },
  };
}
export function projectCodexMessage(value: unknown, offered: readonly string[]) {
  const raw = object(value, "sdk-message");
  if (!Array.isArray(raw.content)) throw codexProtocolFailure(undefined, "sdk-message");
  const content = raw.content.map((value) => {
    const block = object(value, "sdk-message");
    switch (block.type) {
      case "text":
        return {
          type: "text",
          text: block.text,
          ...(block.textSignature !== undefined ? { textSignature: block.textSignature } : {}),
        };
      case "thinking":
        return {
          type: "thinking",
          thinking: block.thinking,
          ...(block.thinkingSignature !== undefined ? { thinkingSignature: block.thinkingSignature } : {}),
          ...(block.redacted !== undefined ? { redacted: block.redacted } : {}),
        };
      case "toolCall":
        if (!offered.includes(String(block.name))) throw new CodexTransportError("policy");
        return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
      default:
        throw new CodexTransportError("policy");
    }
  });
  const parsed = codexNativeMessage.safeParse({
    role: "assistant",
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: raw.model,
    content,
    stopReason: raw.stopReason,
    timestamp: raw.timestamp,
    ...(raw.responseId !== undefined ? { responseId: raw.responseId } : {}),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  if (!parsed.success) throw codexProtocolFailure(undefined, "sdk-message");
  const message = parsed.data;
  if (Buffer.byteLength(JSON.stringify(message)) > MAX_RESPONSE_BYTES) throw new CodexTransportError("size");
  return message;
}
/** Installed only inside the inference worker, before importing the public SDK. */
export function createCodexFetch(
  request: CodexInferenceRequest,
  nativeFetch: typeof fetch,
  signal?: AbortSignal,
  onFailure: (error: CodexTransportError) => void = () => {},
  onUsage: (usage: CodexUsage) => void = () => {},
  onDispatch: () => void = () => {},
) {
  let used = false;
  const raw = new CodexRawResponse(
    request.tools.map((t) => t.name),
    onFailure,
    onUsage,
  );
  const guarded = (async (input: string | URL | Request, init?: RequestInit) => {
    let response: Response | undefined;
    try {
      if (used) throw new CodexTransportError("policy", raw.usage);
      used = true;
      if (signal?.aborted) throw new CodexTransportError("abort", raw.usage);
      if (
        String(input) !== CODEX_RESPONSES_URL ||
        init?.method !== "POST" ||
        typeof init.body !== "string" ||
        !request.accessToken
      )
        throw new CodexTransportError("policy", raw.usage);
      if (Buffer.byteLength(init.body) > MAX_RESPONSE_BYTES) throw new CodexTransportError("size", raw.usage);
      const headers = new Headers(init.headers);
      const allowed = new Set([
        "authorization",
        "chatgpt-account-id",
        "originator",
        "user-agent",
        "openai-beta",
        "accept",
        "content-type",
        "session_id",
        "x-client-request-id",
      ]);
      for (const [name] of headers)
        if (!allowed.has(name)) throw new CodexTransportError("policy", raw.usage);
      if (
        headers.get("authorization") !== `Bearer ${request.accessToken}` ||
        headers.get("accept") !== "text/event-stream" ||
        headers.get("content-type") !== "application/json"
      )
        throw new CodexTransportError("policy", raw.usage);
      let body: Record<string, unknown>;
      try {
        body = object(JSON.parse(init.body), "request-conversion");
      } catch (error) {
        throw codexProtocolFailure(error, "request-conversion", raw.usage);
      }
      const expectedTools = request.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: null,
      }));
      if (
        body.instructions !== request.instructions ||
        body.model !== request.model ||
        body.stream !== true ||
        body.store !== false ||
        body.tool_choice !== request.toolChoice ||
        body.prompt_cache_key !== request.sessionId ||
        !isDeepStrictEqual(body.tools ?? [], expectedTools)
      )
        throw new CodexTransportError("policy", raw.usage);
      const keys = new Set([
        "model",
        "store",
        "stream",
        "instructions",
        "input",
        "text",
        "include",
        "prompt_cache_key",
        "tool_choice",
        "parallel_tool_calls",
        "tools",
        "reasoning",
      ]);
      if (Object.keys(body).some((k) => !keys.has(k)) || !Array.isArray(body.input))
        throw new CodexTransportError("policy", raw.usage);
      // Replace SDK identity headers; never accept a provider/header override.
      headers.set("originator", "revu");
      headers.set("user-agent", "revu");
      if (request.accountId) headers.set("chatgpt-account-id", request.accountId);
      headers.set("openai-beta", "responses=experimental");
      headers.set("session_id", request.sessionId);
      headers.set("x-client-request-id", request.sessionId);
      try {
        onDispatch();
        response = await nativeFetch(CODEX_RESPONSES_URL, {
          method: "POST",
          headers,
          body: init.body,
          redirect: "manual",
          ...(signal ? { signal } : {}),
        });
      } catch {
        throw new CodexTransportError(signal?.aborted ? "abort" : "network", raw.usage);
      }
      if (response.status >= 300 && response.status < 400)
        throw new CodexTransportError("redirect", raw.usage);
      if (!response.ok)
        throw classifyCodexError(
          response.status,
          await readCodexError(response, signal),
          response.headers.get("retry-after"),
          raw.usage,
        );
      return raw.wrap(response, signal);
    } catch (error) {
      void response?.body?.cancel().catch(() => {});
      const safe =
        error instanceof CodexTransportError
          ? error
          : signal?.aborted
            ? new CodexTransportError("abort", raw.usage)
            : codexProtocolFailure(error, "response-envelope", raw.usage);
      onFailure(safe);
      throw safe;
    }
  }) as typeof fetch;
  return { fetch: guarded, raw };
}
export const zeroCodexUsage = emptyCodexUsage;
