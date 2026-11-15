export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export class TransportHttpError extends Error {
  readonly kind = "http";
  readonly retryable: boolean;
  readonly retryAfter?: string | undefined;
  constructor(
    readonly status: number,
    message: string,
    retryAfter?: string,
  ) {
    super(message);
    this.name = "TransportHttpError";
    this.retryable = status === 429 || (status >= 500 && status < 600);
    this.retryAfter = retryAfter;
  }
}
export class TransportNetworkError extends Error {
  readonly kind = "network";
  readonly retryable = true;
  constructor() {
    super("network request failed");
    this.name = "TransportNetworkError";
  }
}
export class TransportAbortError extends Error {
  readonly kind = "abort";
  readonly retryable = false;
  constructor() {
    super("request aborted");
    this.name = "TransportAbortError";
  }
}
export class TransportRedirectError extends Error {
  readonly kind = "redirect";
  readonly retryable = false;
  constructor() {
    super("redirect refused");
    this.name = "TransportRedirectError";
  }
}
export class TransportProtocolError extends Error {
  readonly kind = "protocol";
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = "TransportProtocolError";
  }
}
export type TransportFailure =
  | TransportHttpError
  | TransportNetworkError
  | TransportAbortError
  | TransportRedirectError
  | TransportProtocolError;

/** Shared schema/runtime URL policy; reject URL-parser host normalization tricks. */
export function isDirectBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || /[\\\s]/.test(value)) return false;
    if (url.protocol === "https:") return true;
    const host = /^http:\/\/(\[[^\]]+\]|[^/:?#]+)(?::\d+)?(?:\/|$)/.exec(value)?.[1];
    if (!host || host !== url.hostname || url.protocol !== "http:") return false;
    if (host === "localhost" || host === "[::1]") return true;
    const octets = host.split(".");
    return (
      octets.length === 4 &&
      octets[0] === "127" &&
      octets.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
    );
  } catch {
    return false;
  }
}

export function validateEndpoint(baseUrl: string): URL {
  if (!isDirectBaseUrl(baseUrl))
    throw new Error("endpoint must use HTTPS or loopback HTTP without userinfo, query, or fragment");
  const base = new URL(baseUrl);
  if (
    base.protocol === "http:" &&
    ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"].some(
      (name) => process.env[name],
    )
  ) {
    // Exact host entries only: no wildcard, suffix, CIDR, or domain matching.
    const lists = [process.env.NO_PROXY, process.env.no_proxy].filter((list): list is string => !!list);
    const bypass =
      lists.length > 0 &&
      lists.every((list) =>
        list.split(",").some((entry) => {
          const token = entry.trim();
          return token === base.hostname || token === `${base.hostname}:${base.port || "80"}`;
        }),
      );
    if (!bypass)
      throw new Error(
        "loopback HTTP is blocked while proxy environment is configured without an exact NO_PROXY host",
      );
  }
  return base;
}
export async function boundedText(response: Response): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const available = MAX_RESPONSE_BYTES - bytes;
      if (next.value.length > available) {
        if (available > 0) chunks.push(next.value.subarray(0, available));
        await reader.cancel();
        return { text: Buffer.concat(chunks).toString("utf8"), truncated: true };
      }
      chunks.push(next.value);
      bytes += next.value.length;
    }
    return { text: Buffer.concat(chunks).toString("utf8"), truncated: false };
  } finally {
    reader.releaseLock();
  }
}
export function transportFailure(
  error: unknown,
  signal?: AbortSignal,
): TransportAbortError | TransportRedirectError | TransportNetworkError {
  if (signal?.aborted) return new TransportAbortError();
  if (error instanceof Error && /redirect/i.test(error.message)) return new TransportRedirectError();
  return new TransportNetworkError();
}
export function redact(value: string, key: string | undefined): string {
  let redacted = value;
  if (key)
    for (const form of [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)])
      redacted = redacted.replaceAll(form, "[REDACTED]");
  return redacted
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}|(?:sk|rk)_live_[A-Za-z0-9]{24,256}|sk-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
      "[REDACTED]",
    );
}
export function sanitize(value: string, maxChars = 64): string {
  return value.replace(/[^\x20-\x7e]/g, "?").slice(0, maxChars);
}
