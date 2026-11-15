import type { AssistantMessage } from "@mariozechner/pi-ai";
import { z } from "zod";
import { CODEX_REJECTED_EVENT_LABELS } from "./codex-capabilities.ts";
import { CODEX_PROTOCOL_ORIGINS } from "./codex-raw-response.ts";
import { MAX_RESPONSE_BYTES } from "./transport.ts";

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const content = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), textSignature: z.string().optional() }).strict(),
  z
    .object({
      type: z.literal("thinking"),
      thinking: z.string(),
      thinkingSignature: z.string().optional(),
      redacted: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("toolCall"),
      id: z.string().min(1),
      name: z.string().min(1),
      arguments: z.record(z.string(), z.unknown()),
    })
    .strict(),
]);
const zeroCost = z
  .object({
    input: z.literal(0),
    output: z.literal(0),
    cacheRead: z.literal(0),
    cacheWrite: z.literal(0),
    total: z.literal(0),
  })
  .strict();
export const codexNativeMessage = z
  .object({
    role: z.literal("assistant"),
    api: z.literal("openai-codex-responses"),
    provider: z.literal("openai-codex"),
    model: z.string().min(1),
    content: z.array(content).max(4096),
    stopReason: z.enum(["stop", "length", "toolUse"]),
    timestamp: z.number().finite(),
    responseId: z.string().optional(),
    usage: z
      .object({
        input: tokenCount,
        output: tokenCount,
        cacheRead: tokenCount,
        cacheWrite: tokenCount,
        totalTokens: tokenCount,
        cost: zeroCost,
      })
      .strict(),
  })
  .strict();
const nativeHistory = z.discriminatedUnion("role", [
  codexNativeMessage,
  z
    .object({
      role: z.literal("user"),
      content: z.union([
        z.string(),
        z.array(z.object({ type: z.literal("text"), text: z.string() }).strict()),
      ]),
      timestamp: z.number().finite(),
    })
    .strict(),
  z
    .object({
      role: z.literal("toolResult"),
      toolCallId: z.string(),
      toolName: z.string(),
      content: z.array(z.object({ type: z.literal("text"), text: z.string() }).strict()),
      isError: z.boolean(),
      timestamp: z.number().finite(),
    })
    .strict(),
]);
export const codexInferenceRequest = z
  .object({
    model: z.string().min(1).max(128),
    instructions: z.string(),
    messages: z.array(nativeHistory).max(4096),
    tools: z
      .array(
        z
          .object({
            name: z.string().min(1).max(128),
            description: z.string(),
            parameters: z.record(z.string(), z.unknown()),
          })
          .strict(),
      )
      .max(128),
    accessToken: z.string().min(1).max(16384),
    accountId: z.string().min(1).max(256).optional(),
    sessionId: z.string().min(1).max(256),
    reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
    toolChoice: z.enum(["auto", "none"]),
  })
  .strict();
export type CodexInferenceRequest = z.infer<typeof codexInferenceRequest>;
export const codexUsageSchema = z
  .object({
    input: tokenCount,
    output: tokenCount,
    cache_read: tokenCount,
    cache_write: tokenCount,
    reasoning: tokenCount,
    complete: z.boolean(),
  })
  .strict();
export const codexFailureSchema = z
  .object({
    kind: z.literal("failure"),
    code: z.enum([
      "auth",
      "rate_limit",
      "provider_transient",
      "exhausted",
      "quota_uncertain",
      "network",
      "redirect",
      "size",
      "protocol",
      "policy",
      "abort",
      "http",
    ]),
    usage: codexUsageSchema,
    protocolOrigin: z.enum(CODEX_PROTOCOL_ORIGINS).optional(),
    protocolEvent: z.enum(CODEX_REJECTED_EVENT_LABELS).optional(),
    status: z.number().int().min(100).max(599).optional(),
    retryAfterMs: z.number().finite().min(0).max(60000).optional(),
    resetAt: z.number().finite().nonnegative().optional(),
  })
  .strict();
const inferenceMessage = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dispatch") }).strict(),
  codexFailureSchema,
  z.object({ kind: z.literal("usage"), usage: codexUsageSchema }).strict(),
  z.object({ kind: z.literal("success"), message: codexNativeMessage, usage: codexUsageSchema }).strict(),
]);
export type CodexInferenceMessage = z.infer<typeof inferenceMessage>;
export type CodexNativeMessage = AssistantMessage;
export function encodeInferenceRequest(value: CodexInferenceRequest): string {
  return encodeInference(codexInferenceRequest.parse(value));
}
export function decodeInferenceRequest(value: unknown): CodexInferenceRequest {
  return codexInferenceRequest.parse(parseInference(value));
}
export function encodeInferenceMessage(value: CodexInferenceMessage): string {
  return encodeInference(validateInferenceMessage(value));
}
export function decodeInferenceMessage(value: unknown): CodexInferenceMessage {
  return validateInferenceMessage(parseInference(value));
}
function validateInferenceMessage(value: unknown): CodexInferenceMessage {
  const message = inferenceMessage.parse(value);
  if (message.kind === "failure" && message.protocolOrigin !== undefined && message.code !== "protocol")
    throw new Error("Codex inference IPC refused");
  if (
    message.kind === "failure" &&
    message.code === "provider_transient" &&
    (message.status !== undefined || message.resetAt !== undefined)
  )
    throw new Error("Codex inference IPC refused");
  if (
    message.kind === "failure" &&
    message.protocolEvent !== undefined &&
    (message.code !== "protocol" || message.protocolOrigin !== "sse-event-type")
  )
    throw new Error("Codex inference IPC refused");
  return message;
}
function encodeInference(value: unknown): string {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error("Codex inference IPC refused");
  return text;
}
function parseInference(value: unknown): unknown {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_RESPONSE_BYTES)
    throw new Error("Codex inference IPC refused");
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Codex inference IPC refused");
  }
}

import { assertCodexAuthorizationUrl } from "./codex-capabilities.ts";
import { validateCodexCredentials } from "./codex-credentials.ts";
export const CODEX_IPC_BYTES = 32_768;
export const CODEX_IPC_TOTAL_BYTES = 65_536;
const credentials = z
  .object({
    access: z.string().min(1),
    refresh: z.string().min(1),
    expires: z.number().finite().nonnegative(),
    accountId: z.string().optional(),
  })
  .strict()
  .transform(validateCodexCredentials);
export const workerRequest = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("login") }).strict(),
  z.object({ operation: z.literal("refresh"), credentials }).strict(),
  z.object({ operation: z.literal("inspect") }).strict(),
]);
const message = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("auth"),
      url: z
        .string()
        .max(8192)
        .superRefine((value, ctx) => {
          try {
            assertCodexAuthorizationUrl(value);
          } catch {
            ctx.addIssue({ code: "custom", message: "authorization origin" });
          }
        }),
    })
    .strict(),
  z.object({ kind: z.literal("prompt") }).strict(),
  z.object({ kind: z.literal("code"), value: z.string().min(1).max(8192) }).strict(),
  z.object({ kind: z.literal("result"), credentials }).strict(),
  z
    .object({
      kind: z.literal("error"),
      reason: z.enum([
        "failed",
        "callback-host",
        "sdk-initialization",
        "authorization-handoff",
        "oauth-completion",
      ]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("inspection"),
      version: z.literal("0.73.1"),
      oauth: z.literal(true),
      providers: z.array(z.literal("openai-codex")).length(1),
    })
    .strict(),
]);
export type CodexWorkerMessage = z.infer<typeof message>;
export type CodexWorkerRequest = z.infer<typeof workerRequest>;
function parseBounded(value: unknown): unknown {
  if (typeof value !== "string" || Buffer.byteLength(value) > CODEX_IPC_BYTES)
    throw new Error("Codex OAuth IPC refused");
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Codex OAuth IPC refused");
  }
}
export function decodeWorkerRequest(value: unknown): CodexWorkerRequest {
  try {
    return workerRequest.parse(parseBounded(value));
  } catch {
    throw new Error("Codex OAuth IPC refused");
  }
}
export function encodeWorkerRequest(value: CodexWorkerRequest): string {
  const result = JSON.stringify(value);
  decodeWorkerRequest(result);
  return result;
}
export function decodeWorkerMessage(value: unknown): CodexWorkerMessage {
  try {
    return message.parse(parseBounded(value));
  } catch {
    throw new Error("Codex OAuth IPC refused");
  }
}
export function encodeWorkerMessage(value: unknown): string {
  const result = JSON.stringify(value);
  decodeWorkerMessage(result);
  return result;
}
