import { createHash } from "node:crypto";
import type { AssistantMessage } from "@mariozechner/pi-ai";
import { redact } from "../../src/runner/transport.ts";
import type { QuestionRow } from "./runtime.ts";

export const prefix = "node_modules/@mariozechner/pi-ai/dist/";
const sources = [
  ["types.d.ts:24-85", "utils/oauth/index.js:14,100-119", "utils/oauth/openai-codex.js:255-345"],
  ["providers/openai-codex-responses.js:227-263,86-90"],
  [
    "providers/openai-responses-shared.js:37-201,216-251,376-443",
    "providers/openai-codex-responses.js:249-251",
  ],
  ["providers/openai-responses-shared.js:203-214", "types.d.ts:168-178"],
  ["providers/openai-responses-shared.js:431-443", "types.d.ts:124-137"],
  ["providers/openai-codex-responses.js:239", "types.d.ts:35-44"],
  ["models.d.ts:6-11", "types.d.ts:380-404", "providers/openai-codex-responses.js:252-261"],
  ["providers/openai-codex-responses.js:23-24,139-182,953-976"],
  ["utils/oauth/openai-codex.js:107-145,350-363"],
];
export function questionRows(): QuestionRow[] {
  const questions = [
    "Runtime",
    "Instructions",
    "Tools and conversation replay",
    "Tool schemas",
    "Usage",
    "Caching",
    "Models and effort",
    "Limits",
    "Refresh-token rotation",
  ];
  const answers = [
    "Pinned 0.73.1 Bun import/OAuth exports inspectable offline; compiled Bun loading and live execution unverified.",
    "Source assigns systemPrompt to instructions; onPayload can replace it; backend unobserved.",
    "Source maps supplied function tools/call IDs/reasoning; backend-added hosted tools remain unknown offline: pi-ai drops non-function output items and response.tools echo; manual checker inspects raw SSE before normalization during owner probes.",
    "Source copies tool.parameters directly; Revu read_file JSON Schema retains optional range fields.",
    "Source maps input excluding cached, cacheRead, output and totalTokens; reasoning count not exposed; missing and zero ambiguous.",
    "Source maps sessionId to prompt_cache_key; cacheRetention not consulted; turn2/sample2 unobserved.",
    "Registry descriptors are not owner-plan acceptance; custom descriptors typed; effort mapping source-derived.",
    "Source hardcodes three SSE retries, ignoring maxRetries: any 429 (including usage_limit_reached) retries with fixed 1/2/4s backoff ignoring Retry-After (155-158). Error parsing (962-968) conflates rate-limit/exhaustion codes and 429 with friendly usage-limit text; it cannot classify exhaustion. Body error.code/resets_at are not exposed through pi-ai hooks. Header-only classification stays unknown until owner evidence identifies a distinguishing header. Backend limits unobserved; never exhaust quota deliberately.",
    "Owner observation required: post-login/pre-refresh baseline, then post-refresh check; never read/manipulate Codex/pi clients. Rotation impact unknown.",
  ];
  const consequences = [
    "Do not infer compiled-loading or auth lifecycle compatibility from export checks.",
    "Note injection; replace via SDK hook; future doctor must surface the capability.",
    "Only names never offered in the run STOP; offered calls in tool-free turns are noted and never executed; preserve SDK IDs/reasoning and use actual sandbox executor.",
    "Pass existing Revu JSON Schema unchanged; do not make optional fields mandatory.",
    "Keep reasoning unknown and usageComplete=false; never invent missing token fields.",
    "Use sessionId; report zero/missing cache honestly. --sample2 measures a separate identical-prefix pair.",
    "Require explicit registry or --custom-model id; clone trusted registry endpoint only. Owner plan acceptance unknown until a response.",
    "Reserve four attempts/call; abort HTTP rejection via hook. Header-only classification remains unknown until owner evidence shows a distinguishing header; body error.code/resets_at are source-derived, not hook-visible.",
    "No sign-out warning decision without a signed-in post-login baseline and post-refresh observation; login sign-outs never attributed to refresh; live never refreshes; --refresh-once performs <=1 naturally expired refresh.",
  ];
  return questions.map((question, index) => ({
    number: index + 1,
    question,
    method: index === 8 ? "owner" : "source",
    source: (sources[index] ?? []).map((source) => prefix + source),
    evidence: {},
    answer: answers[index] ?? "unknown",
    consequence: consequences[index] ?? "Unknown; do not infer backend behavior.",
    status: index === 8 ? "unknown" : "source-derived",
  }));
}

/** Defense in depth: summaries allowlist fields and never retain raw SDK errors/bodies. */
export function redactEvidence(
  value: unknown,
  secrets: readonly string[] = [],
  depth = 0,
  stringLimit = 512,
): unknown {
  if (depth > 16) return "[OMITTED]";
  if (typeof value === "string") {
    let safe = value;
    for (const secret of secrets) {
      safe = redact(safe, secret);
      // Header names are normalized to lowercase before they become evidence.
      safe = redact(safe, secret.toLowerCase());
    }
    return redact(safe, undefined)
      .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED]")
      .replace(
        /"?(?:(?:access|refresh|id)[_-]?token|account[_-]?id)"?\s*[:=]\s*(?:"[^"\r\n]*"|[^\s,}]+)/gi,
        "[REDACTED]",
      )
      .slice(0, stringLimit);
  }
  if (Array.isArray(value)) return value.slice(0, 16).map((item) => redactEvidence(item, secrets, depth + 1));
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 64)) {
    // Reject unsafe keys rather than rewriting them into colliding output properties.
    if (
      ["__proto__", "constructor", "prototype"].includes(key) ||
      redactEvidence(key, secrets, depth + 1, key.length) !== key
    )
      continue;
    if (
      !(
        ["totalTokens", "prefixEstimatedTokens"].includes(key) &&
        (item === null || typeof item === "number")
      ) &&
      /token|authorization|cookie|account|session|^access$|^refresh$|error|message|cause|stack/i.test(key)
    )
      continue;
    // Script-owned row text has a larger bounded cap; SDK-derived evidence stays at 512.
    result[key] = redactEvidence(
      item,
      secrets,
      depth + 1,
      ["question", "answer", "consequence"].includes(key) ? 2048 : 512,
    );
  }
  return result;
}
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
export function summarizePayload(payload: unknown, expected: string, offered: readonly string[]) {
  const body = record(payload);
  const instructions = typeof body.instructions === "string" ? body.instructions : "";
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const names = tools.map((tool) => {
    const entry = record(tool);
    return entry.type === "function" && typeof entry.name === "string" ? entry.name : "[unoffered type]";
  });
  return {
    instructionsHash: hash(instructions),
    instructionsEqual: instructions === expected,
    instructionsBytes: Buffer.byteLength(instructions),
    injectionBytes: instructions.includes(expected)
      ? Math.max(0, Buffer.byteLength(instructions) - Buffer.byteLength(expected))
      : null,
    toolsPresent: tools.length > 0,
    toolNames: names.map((name) => (offered.includes(name) ? name : "[unoffered]")),
    unexpected: names.some((name) => !offered.includes(name)),
    cacheKeyPresent: typeof body.prompt_cache_key === "string",
    reasoningPresent: !!body.reasoning,
  };
}
export function usageSummary(message: AssistantMessage) {
  const usage = record(message.usage);
  const initializedZero = usage.totalTokens === 0;
  const numeric = (key: string) =>
    !initializedZero &&
    typeof usage[key] === "number" &&
    Number.isFinite(usage[key]) &&
    (usage[key] as number) >= 0
      ? (usage[key] as number)
      : null;
  return {
    input: numeric("input"),
    cacheRead: numeric("cacheRead"),
    output: numeric("output"),
    totalTokens: numeric("totalTokens"),
    cacheWrite: null,
    cacheWriteNote: "pi-ai hard-codes cacheWrite=0; not a backend field",
    reasoning: null,
    complete: false,
  };
}
