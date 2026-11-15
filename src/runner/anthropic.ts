import {
  type TransportAbortError,
  TransportHttpError,
  type TransportNetworkError,
  TransportProtocolError,
  type TransportRedirectError,
  boundedText,
  redact,
  sanitize,
  transportFailure,
  validateEndpoint,
} from "./transport.ts";

const MAX_ERROR_CHARS = 500;

interface AnthropicEndpoint {
  baseUrl: string;
  apiKeyEnv?: string;
}
type AnthropicMessageRequest = Record<string, unknown>;
export type AnthropicContentBlock = Record<string, unknown>;
interface AnthropicToolCall {
  id: string;
  name: string;
  input: unknown;
}
interface AnthropicUsage {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: 0;
}
interface AnthropicResult {
  text: string;
  tool_calls: AnthropicToolCall[];
  content: AnthropicContentBlock[];
  stop_reason: string | null;
  usage: AnthropicUsage;
  usageComplete: boolean;
  provider: "anthropic";
}
type AnthropicFailure =
  | TransportHttpError
  | TransportNetworkError
  | TransportAbortError
  | TransportRedirectError
  | TransportProtocolError;

export async function completeAnthropic(
  endpoint: AnthropicEndpoint,
  body: AnthropicMessageRequest,
  signal?: AbortSignal,
  onDispatch?: () => void,
): Promise<AnthropicResult> {
  const base = validateEndpoint(endpoint.baseUrl);
  const key = endpoint.apiKeyEnv ? process.env[endpoint.apiKeyEnv] : undefined;
  if (base.protocol === "https:" && (!endpoint.apiKeyEnv || !key))
    throw new Error("endpoint API key is required");
  const url = new URL(base);
  url.pathname = `${base.pathname.replace(/\/v1\/?$/, "").replace(/\/$/, "")}/v1/messages`;
  url.search = "";
  url.hash = "";
  const encodedBody = JSON.stringify(body);
  let response: Response;
  try {
    onDispatch?.();
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(key ? { "x-api-key": key } : {}),
      },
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
      `request failed (${response.status}): ${sanitize(redact(nativeError(read.text), key), MAX_ERROR_CHARS)}`,
      retryAfter ? sanitize(redact(retryAfter, key), 128) : undefined,
    );
  }
  if (read.truncated) throw new TransportProtocolError("response body exceeds 8 MiB");
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    throw new TransportProtocolError("malformed Anthropic message response");
  }
  return parseMessage(value);
}

function parseMessage(value: unknown): AnthropicResult {
  if (
    !isRecord(value) ||
    value.type !== "message" ||
    value.role !== "assistant" ||
    !Array.isArray(value.content)
  )
    throw new TransportProtocolError("malformed Anthropic message response");
  const content: AnthropicContentBlock[] = [];
  const tool_calls: AnthropicToolCall[] = [];
  let text = "";
  for (const block of value.content) {
    if (!isRecord(block) || typeof block.type !== "string")
      throw new TransportProtocolError("malformed Anthropic message response");
    switch (block.type) {
      case "text":
        if (typeof block.text !== "string")
          throw new TransportProtocolError("malformed Anthropic message response");
        text += block.text;
        break;
      case "tool_use":
        if (typeof block.id !== "string" || typeof block.name !== "string" || !("input" in block))
          throw new TransportProtocolError("malformed Anthropic message response");
        tool_calls.push({ id: block.id, name: block.name, input: block.input });
        break;
      case "thinking":
        if (typeof block.thinking !== "string")
          throw new TransportProtocolError("malformed Anthropic message response");
        break;
      case "redacted_thinking":
        if (typeof block.data !== "string")
          throw new TransportProtocolError("malformed Anthropic message response");
        break;
      default:
        throw new TransportProtocolError("malformed Anthropic message response");
    }
    content.push(block);
  }
  const stop_reason = value.stop_reason;
  if (stop_reason !== null && typeof stop_reason !== "string")
    throw new TransportProtocolError("malformed Anthropic message response");
  if (
    stop_reason === "pause_turn" ||
    stop_reason === "max_tokens" ||
    stop_reason === "model_context_window_exceeded"
  )
    throw new TransportProtocolError("incomplete Anthropic message response");
  const rawUsage = isRecord(value.usage) ? value.usage : undefined;
  const counters = [
    rawUsage?.input_tokens,
    rawUsage?.cache_read_input_tokens,
    rawUsage?.cache_creation_input_tokens,
    rawUsage?.output_tokens,
  ];
  const valid = (counter: unknown): counter is number =>
    typeof counter === "number" && Number.isFinite(counter) && counter >= 0;
  const usageComplete = counters.every(valid);
  const at = (index: number) => (valid(counters[index]) ? counters[index] : 0);
  return {
    text,
    tool_calls,
    content,
    stop_reason,
    usage: { input: at(0), cache_read: at(1), cache_write: at(2), output: at(3), reasoning: 0 },
    usageComplete,
    provider: "anthropic",
  };
}
function nativeError(text: string): string {
  try {
    const value = JSON.parse(text);
    if (
      isRecord(value) &&
      value.type === "error" &&
      isRecord(value.error) &&
      typeof value.error.message === "string"
    )
      return typeof value.error.type === "string"
        ? `${value.error.type}: ${value.error.message}`
        : value.error.message;
  } catch {}
  return text;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
