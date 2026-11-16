import { z } from "zod";
import {
  TransportAbortError,
  TransportHttpError,
  TransportNetworkError,
  TransportProtocolError,
  TransportRedirectError,
  boundedText,
  redact,
  sanitize,
  transportFailure,
  validateEndpoint,
} from "./transport.ts";

const MAX_ERROR_CHARS = 500;

export {
  TransportAbortError as OpenAICompatibleAbortError,
  TransportHttpError as OpenAICompatibleHttpError,
  TransportNetworkError as OpenAICompatibleNetworkError,
  TransportProtocolError as OpenAICompatibleProtocolError,
  TransportRedirectError as OpenAICompatibleRedirectError,
};

export type OpenAICompatibleFailure =
  | TransportHttpError
  | TransportNetworkError
  | TransportAbortError
  | TransportRedirectError
  | TransportProtocolError;
export interface OpenAICompatibleEndpoint {
  baseUrl: string;
  apiKeyEnv?: string;
}

export type ChatCompletionRequest = Record<string, unknown>;

export interface ChatCompletionUsage {
  prompt_tokens?: number | undefined;
  completion_tokens?: number | undefined;
  cached_tokens?: number | undefined;
  reasoning_tokens?: number | undefined;
}

export interface ChatCompletionResult {
  content: string | null;
  tool_calls?:
    | Array<{
        id?: string | undefined;
        type?: string | undefined;
        function?: { name: string; arguments: string } | undefined;
      }>
    | undefined;
  finish_reason: string | null;
  usage?: ChatCompletionUsage | undefined;
  provider?: string | undefined;
  cost_reported?: number | undefined;
  /** Ephemeral fixed-allowlist field-presence diagnostics, never usage values. */
  usage_fields?: string[];
  usage_fields_other?: number;
}

const toolCall = z
  .object({
    id: z.string().optional(),
    type: z.string().optional(),
    function: z.object({ name: z.string(), arguments: z.string() }).passthrough().optional(),
  })
  .passthrough();
const success = z
  .object({
    choices: z
      .array(
        z
          .object({
            message: z
              .object({ content: z.string().nullable().optional(), tool_calls: z.array(toolCall).optional() })
              .passthrough(),
            finish_reason: z.string().nullable(),
          })
          .passthrough(),
      )
      .min(1),
    usage: z
      .object({
        prompt_tokens: z.number().nonnegative().optional(),
        completion_tokens: z.number().nonnegative().optional(),
        prompt_cache_hit_tokens: z.number().nonnegative().optional(),
        prompt_tokens_details: z
          .object({ cached_tokens: z.number().nonnegative().optional() })
          .passthrough()
          .optional(),
        completion_tokens_details: z
          .object({ reasoning_tokens: z.number().nonnegative().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    provider: z.string().optional(),
    cost: z.number().finite().nonnegative().optional(),
    cost_reported: z.number().finite().nonnegative().optional(),
  })
  .passthrough();

export async function complete(
  endpoint: OpenAICompatibleEndpoint,
  body: ChatCompletionRequest,
  signal?: AbortSignal,
  onDispatch?: () => void,
): Promise<ChatCompletionResult> {
  const base = validateEndpoint(endpoint.baseUrl);
  const key = endpoint.apiKeyEnv ? process.env[endpoint.apiKeyEnv] : undefined;
  if (base.protocol === "https:" && (!endpoint.apiKeyEnv || !key))
    throw new Error("endpoint API key is required");
  const url = new URL(
    "chat/completions",
    endpoint.baseUrl.endsWith("/") ? endpoint.baseUrl : `${endpoint.baseUrl}/`,
  );
  const encodedBody = JSON.stringify(body);
  let response: Response;
  try {
    onDispatch?.();
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: encodedBody,
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    throw transportFailure(error, signal);
  }
  let read: { text: string; truncated: boolean };
  try {
    read = await boundedText(response);
  } catch (error) {
    throw transportFailure(error, signal);
  }
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    throw new TransportHttpError(
      response.status,
      `request failed (${response.status}): ${sanitize(redact(errorMessage(read.text), key), MAX_ERROR_CHARS)}`,
      retryAfter ? sanitize(redact(retryAfter, key), 128) : undefined,
    );
  }
  if (read.truncated) throw new TransportProtocolError("response body exceeds 8 MiB");
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    throw new TransportProtocolError("malformed chat completion response");
  }
  const parsed = success.safeParse(value);
  if (!parsed.success) throw new TransportProtocolError("malformed chat completion response");
  const choice = parsed.data.choices[0];
  if (!choice) throw new TransportProtocolError("malformed chat completion response");
  const usage = parsed.data.usage;
  const result: ChatCompletionResult = {
    content: choice.message.content ?? null,
    ...(choice.message.tool_calls ? { tool_calls: choice.message.tool_calls } : {}),
    finish_reason: choice.finish_reason,
    ...(usage ? usageFields(usage) : {}),
    ...(usage
      ? {
          usage: {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens,
            reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens,
          },
        }
      : {}),
    ...(parsed.data.provider ? { provider: sanitize(parsed.data.provider) } : {}),
    ...(parsed.data.cost_reported !== undefined
      ? { cost_reported: parsed.data.cost_reported }
      : parsed.data.cost !== undefined
        ? { cost_reported: parsed.data.cost }
        : {}),
  };
  return result;
}

const USAGE_FIELDS = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "cached_tokens",
  "prompt_cache_hit_tokens",
  "prompt_cache_miss_tokens",
  "prompt_tokens_details.cached_tokens",
  "completion_tokens_details.reasoning_tokens",
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;

function usageFields(usage: Record<string, unknown>) {
  const fields = USAGE_FIELDS.filter((path) => {
    const [key, detail] = path.split(".");
    if (!key || !Object.hasOwn(usage, key)) return false;
    const value = usage[key];
    return !detail || (!!value && typeof value === "object" && Object.hasOwn(value, detail));
  });
  let other = 0;
  for (const [key, value] of Object.entries(usage)) {
    if (key === "prompt_tokens_details" || key === "completion_tokens_details") {
      const known = key === "prompt_tokens_details" ? "cached_tokens" : "reasoning_tokens";
      if (value && typeof value === "object")
        other += Object.keys(value).filter((name) => name !== known).length;
    } else if (!USAGE_FIELDS.some((path) => path === key)) other++;
  }
  return { usage_fields: [...fields].sort(), usage_fields_other: other };
}

function errorMessage(text: string): string {
  try {
    const value = JSON.parse(text);
    if (typeof value?.error?.message === "string") return value.error.message;
  } catch {}
  return text;
}
