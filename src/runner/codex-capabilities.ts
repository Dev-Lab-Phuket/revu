import type { Model } from "@mariozechner/pi-ai";
export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
/** Explicit pinned non-hosted wire policy; correct only with reviewed backend evidence. */
/** Wire-policy refinement v1 source evidence: openai-subscription.md §12. */
export const CODEX_INFORMATIONAL_EVENTS = Object.freeze([
  "response.metadata",
  "codex.response.metadata",
] as const);
export const CODEX_REJECTED_EVENT_LABELS = Object.freeze([
  "response.custom_tool_call_input.delta",
  "response.custom_tool_call_input.done",
  "responsesapi.websocket_timing",
  "response.*.delta",
  "response.*",
  "codex.*",
  "other",
  "missing",
] as const);
export type CodexRejectedEventLabel = (typeof CODEX_REJECTED_EVENT_LABELS)[number];
export function isCodexRejectedEventLabel(value: unknown): value is CodexRejectedEventLabel {
  return CODEX_REJECTED_EVENT_LABELS.some((label) => label === value);
}
export function codexRejectedEventLabel(type: unknown): CodexRejectedEventLabel {
  if (typeof type !== "string" || !type) return "missing";
  for (const label of CODEX_REJECTED_EVENT_LABELS.slice(0, 3)) if (type === label) return label;
  if (/^response\..+\.delta$/.test(type)) return "response.*.delta";
  if (type.startsWith("response.")) return "response.*";
  if (type.startsWith("codex.")) return "codex.*";
  return "other";
}
export const CODEX_RESPONSE_EVENTS: readonly string[] = Object.freeze([
  "response.created",
  "response.queued",
  "response.in_progress",
  "response.completed",
  "response.done",
  "response.incomplete",
  "response.failed",
  "response.cancelled",
  "error",
  "response.output_item.added",
  "response.output_item.done",
  "response.content_part.added",
  "response.content_part.done",
  "response.output_text.delta",
  "response.output_text.done",
  "response.output_text.annotation.added",
  "response.refusal.delta",
  "response.refusal.done",
  "response.reasoning_summary_part.added",
  "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.delta",
  "response.reasoning_summary_text.done",
  "response.reasoning_text.delta",
  "response.reasoning_text.done",
  "response.function_call_arguments.delta",
  "response.function_call_arguments.done",
]);
export const CODEX_QUOTA_POLICY = Object.freeze({
  exhausted: ["usage_limit_reached", "usage_not_included"],
  uncertain: ["insufficient_quota", "quota_exceeded"],
  retryAfterSeconds: 60,
  maxResetDays: 7,
  maxFrames: 16384,
});

import type { DirectEndpoint } from "../config.ts";

export type CodexEndpoint = Extract<DirectEndpoint, { transport: "openai-codex" }>;
export type CodexModel = Pick<Model<"openai-codex-responses">, "id" | "reasoning" | "thinkingLevelMap">;
/**
 * Pinned catalog projection, not an entitlement list. Verified against the public
 * 0.73.1 SDK registry by offline tests. Importing its runtime root also registers
 * unrelated providers and breaks compiled OAuth isolation; retain only the model
 * and reasoning data used here, with no SDK execution or client discovery.
 */
const extendedThinking = { xhigh: "xhigh", minimal: "low" } as const;
export const CODEX_MODEL_CATALOG: readonly CodexModel[] = Object.freeze([
  { id: "gpt-5.1", reasoning: true },
  { id: "gpt-5.1-codex-max", reasoning: true },
  {
    id: "gpt-5.1-codex-mini",
    reasoning: true,
    thinkingLevelMap: { minimal: "medium", low: "medium", medium: "medium", high: "high" },
  },
  ...[
    "gpt-5.2",
    "gpt-5.2-codex",
    "gpt-5.3-codex",
    "gpt-5.3-codex-spark",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
  ].map((id) => ({ id, reasoning: true, thinkingLevelMap: extendedThinking })),
]);
/**
 * Evidence overlay v1: sanitized authenticated HTTP 200 catalog receipt,
 * subscription-model-discovery/receipt.json. Visibility/reasoning advertisement
 * only: entitlement, tool acceptance, token limits and prices remain unknown.
 * gpt-6.1-sol added on owner direction (2026-10-17); its catalog visibility
 * remains to be confirmed by a live probe outside tests.
 * Keep this separate from the exact pinned SDK projection above.
 */
export const CODEX_MODEL_OVERLAY: readonly CodexModel[] = Object.freeze(
  ["gpt-6.1-sol", "gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"].map((id) =>
    Object.freeze({ id, reasoning: true }),
  ),
);
export const CODEX_OVERLAY_POLICY = Object.freeze({
  version: 1,
  provenance: "authenticated-catalog-http200-compatibility-v1",
  input: "text-only",
  limits: "unknown-inert-sdk-zero-sentinels-full-stream-only",
});
/** Closed parent/worker lookup; never consult discovery, aliases or SDK registries. */
export function lookupCodexModel(id: string): Model<"openai-codex-responses"> | undefined {
  const legacy = CODEX_MODEL_CATALOG.find((entry) => entry.id === id);
  const descriptor = legacy ?? CODEX_MODEL_OVERLAY.find((entry) => entry.id === id);
  if (!descriptor) return undefined;
  return {
    ...descriptor,
    name: descriptor.id,
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    input: ["text"],
    // Overlay zeros are UNKNOWN structural SDK sentinels, not provider maxima
    // or local/output bounds. Pinned full stream never reads these numeric fields;
    // do not use the SDK simple wrapper or pass maxTokens/output-limit options.
    contextWindow: legacy ? 272000 : 0,
    maxTokens: legacy ? 16384 : 0,
    // Neutralize SDK money only. Revu usage/prices/notional guards are authoritative.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}
export class CodexModelResolutionError extends Error {
  constructor() {
    super(
      "Codex model is not in the pinned catalog or explicitly mapped evidence overlay; configure an own exact model_map backend ID (catalog membership does not establish entitlement)",
    );
  }
}
/** Version each correction: these values participate in subscription cache identity. */
export const CODEX_CAPABILITY_POLICY = Object.freeze({
  instructions: { version: 1, source: "registry-exact", backendAcceptance: "unverified" },
  schemas: { version: 1, adaptation: "unchanged-json-schema" },
  reasoning: { version: 1, variants: ["low", "medium", "high"] },
  tools: { version: 1, functions: "offered-only", finalizer: "stable-tools-execution-disabled" },
  cache: { version: 1, affinity: "sessionId" },
  usage: {
    version: 2,
    inputPartition: "native-disjoint-cache-read-write",
    cacheWriteSource: "input_tokens_details.cache_write_tokens",
    incompleteInput: "unallocated-residual-zero-lower-bound",
    outputIncludesReasoning: true,
  },
});
/** Catalog membership is not proof of account entitlement. No alias guessing. */
export function resolveCodexModel(endpoint: CodexEndpoint, model: string): CodexModel {
  const mapped = Object.hasOwn(endpoint.model_map ?? {}, model);
  const id = mapped ? endpoint.model_map?.[model] : model.slice(model.indexOf("/") + 1);
  const descriptor = id === undefined ? undefined : lookupCodexModel(id);
  const legacy = CODEX_MODEL_CATALOG.some((entry) => entry.id === id);
  const concrete =
    /^[^/\s]+\/[^/\s]+$/.test(model) &&
    !["*", "?", "{", "}", "[", "]", "\\"].some((char) => model.includes(char));
  if (!descriptor || (!legacy && (!mapped || !concrete))) throw new CodexModelResolutionError();
  const { reasoning, thinkingLevelMap } = descriptor;
  return { id: descriptor.id, reasoning, ...(thinkingLevelMap ? { thinkingLevelMap } : {}) };
}
export function resolveCodexEffort(
  model: CodexModel,
  enabled: boolean,
  variant: string | undefined,
): {
  reasoningEffort?: "low" | "medium" | "high";
  variant_ignored: boolean;
} {
  if (variant === undefined) return { variant_ignored: false };
  if (
    enabled &&
    (variant === "low" || variant === "medium" || variant === "high") &&
    model.reasoning &&
    model.thinkingLevelMap?.[variant] !== null
  ) {
    const mapped = model.thinkingLevelMap?.[variant] ?? variant;
    if (mapped === "low" || mapped === "medium" || mapped === "high")
      return { reasoningEffort: mapped, variant_ignored: false };
  }
  return { variant_ignored: true };
}
export function codexSignatureCapabilities(endpoint: CodexEndpoint, model: CodexModel) {
  return {
    ...(CODEX_MODEL_OVERLAY.some((entry) => entry.id === model.id)
      ? { model_policy: CODEX_OVERLAY_POLICY }
      : {}),
    sdk: CODEX_SDK_VERSION,
    policy: CODEX_CAPABILITY_POLICY,
    reasoning_effort: endpoint.reasoning_effort,
    supported_efforts: CODEX_CAPABILITY_POLICY.reasoning.variants.filter(
      (level) => !resolveCodexEffort(model, true, level).variant_ignored,
    ),
    effort_map: Object.fromEntries(
      CODEX_CAPABILITY_POLICY.reasoning.variants.map((level) => [
        level,
        resolveCodexEffort(model, true, level).reasoningEffort ?? null,
      ]),
    ),
  };
}

/** Fixed, fail-closed policies; none of the unknown live §3 behavior is acceptance evidence. */
export const CODEX_SDK_VERSION = "0.73.1";
/** Owner diagnostic probe only; not backend acceptance or review instructions. */
export const CODEX_PROBE_POLICY = Object.freeze({
  timeoutMs: 60_000,
  instructions: "Reply briefly to the user.",
  prompt: "Reply OK.",
});
export const OAUTH_BODY_BYTES = 65_536;
export const CODEX_ROTATION_WARNING =
  "log in with a separate session; using the same login in Codex CLI may sign one of them out";
export function assertCodexCallbackHost(host = process.env.PI_OAUTH_CALLBACK_HOST): void {
  if (host !== undefined && host !== "127.0.0.1")
    throw new Error("Codex OAuth refuses unsafe callback host; use 127.0.0.1");
}
export function assertCodexAuthorizationUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Codex OAuth authorization origin refused");
  }
  if (
    url.origin !== "https://auth.openai.com" ||
    url.pathname !== "/oauth/authorize" ||
    url.username ||
    url.password ||
    url.hash ||
    Array.from(value).some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  )
    throw new Error("Codex OAuth authorization origin refused");
}
/** Worker-local only. Fuse is consumed even on a refused request, before native dispatch. */
export function createOAuthFetch(nativeFetch: typeof fetch, onFailure: () => void = () => {}): typeof fetch {
  let used = false;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    try {
      if (used) throw new Error("single-use");
      used = true;
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      if (request.url !== "https://auth.openai.com/oauth/token" || request.method !== "POST")
        throw new Error("egress");
      const response = await nativeFetch(request, { redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new Error("redirect");
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      if (reader) {
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > OAUTH_BODY_BYTES) {
              void reader.cancel().catch(() => {});
              throw new Error("body bound");
            }
            chunks.push(next.value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      const body = Buffer.concat(chunks, bytes);
      return new Response(body, {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
      });
    } catch {
      onFailure();
      throw new Error("Codex OAuth token request refused or failed");
    }
  }) as typeof fetch;
}
