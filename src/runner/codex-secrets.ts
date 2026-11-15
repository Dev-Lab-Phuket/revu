import { fencedJsonPayloads } from "../stages/json-fence.ts";
import { CodexTransportError, type CodexUsage, codexProtocolFailure } from "./codex-raw-response.ts";
import type { CodexInferenceMessage } from "./codex-worker-protocol.ts";
import { MAX_RESPONSE_BYTES } from "./transport.ts";

/** Private SDK header identity, not a signature or telemetry field. Fake/non-JWT
 * credentials at injected offline boundaries need not contain this metadata. */
export function codexDerivedAccount(access: string): string | undefined {
  try {
    const parts = access.split(".");
    if (parts.length !== 3) return undefined;
    const account = JSON.parse(Buffer.from(parts[1] as string, "base64url").toString("utf8"))?.[
      "https://api.openai.com/auth"
    ]?.chatgpt_account_id;
    return typeof account === "string" && /^[!-~]{1,256}$/.test(account) ? account : undefined;
  } catch {
    return undefined;
  }
}
export function codexSecretForms(secrets: readonly (string | undefined)[]): string[] {
  return secrets.flatMap((secret) =>
    secret ? [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)] : [],
  );
}

/** Inspect the exact outward join AND independently decoded JSON projections.
 * Downstream parsers accept plain/fenced JSON, even after quote-bearing prose.
 * A non-overlapping string scanner alone can pair prose quotes with JSON quotes
 * and miss escaped secrets. Keep token inspection for other native/prose fields,
 * but never rely on its alignment to inspect a downstream JSON projection. */
export function assertCodexResponseSecrets(
  message: Extract<CodexInferenceMessage, { kind: "success" }>["message"],
  forms: readonly string[],
  usage: CodexUsage,
): void {
  const fields: { value: unknown; depth: number }[] = [
    { value: message, depth: 0 },
    {
      value: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
      depth: 0,
    },
  ];
  for (const block of message.content)
    if (block.type === "thinking" && block.thinkingSignature !== undefined) {
      try {
        JSON.parse(block.thinkingSignature);
      } catch {
        throw codexProtocolFailure(undefined, "native-response", usage);
      }
    }
  let bytes = 0;
  let count = 0;
  while (fields.length) {
    if (++count > 100_000) throw new CodexTransportError("size", usage);
    const field = fields.pop();
    if (!field) break;
    const { value, depth } = field;
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value);
      if (bytes > MAX_RESPONSE_BYTES * 8) throw new CodexTransportError("size", usage);
      if (forms.some((secret) => value.includes(secret)))
        throw codexProtocolFailure(undefined, "native-response", usage);
      // Overlapping extractors can yield the same payload. Inspect it once per
      // field, retaining distinct projections and depth/byte accounting.
      const projections = new Set<string>();
      const decode = (projection: string) => {
        if (projections.has(projection)) return;
        projections.add(projection);
        let decoded: unknown;
        try {
          decoded = JSON.parse(projection);
        } catch {
          return; // Invalid JSON is not a decoded projection; never expose parser errors.
        }
        if (depth >= 4) throw codexProtocolFailure(undefined, "native-response", usage);
        if (count + fields.length >= 100_000) throw new CodexTransportError("size", usage);
        fields.push({ value: decoded, depth: depth + 1 });
      };
      // Parse full strings and each fence independently, including the joined text.
      // Surrounding prose must not determine where decoded JSON inspection starts.
      decode(value);
      // Match the string-aware downstream projections independently of prose quotes.
      // Retain legacy projections below for other accepted/native response shapes.
      for (const projection of fencedJsonPayloads(value)) decode(projection);
      const project = (offset: number): number => {
        let start = offset;
        const end = value.indexOf("```", start);
        if (end < 0) return -1;
        // Equivalent to the legacy greedy whitespace prefix, without suffix retries.
        while (start < end && /\s/.test(value[start] ?? "")) start++;
        decode(value.slice(start, end));
        return end;
      };
      let cursor = 0;
      for (;;) {
        const opening = value.indexOf("```json", cursor);
        if (opening < 0) break;
        const end = project(opening + 7);
        if (end < 0) break;
        cursor = end + 3;
      }
      // Retain the legacy fix-check projection without an opening fence as extra coverage.
      const fixCheck = value.indexOf("json");
      if (fixCheck >= 0) project(fixCheck + 4);
      // Linear token inspection remains useful for non-JSON native/prose fields.
      let opening = -1;
      for (let i = 0; i < value.length; i++) {
        if (opening < 0) {
          if (value[i] === '"') opening = i;
        } else if (value.charCodeAt(i) === 92) {
          i++; // An escaped character cannot close this token.
        } else if (value[i] === '"') {
          decode(value.slice(opening, i + 1));
          opening = -1;
        }
      }
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        // Decoded object keys can disclose credentials too. Avoid unbounded spread.
        if (!Array.isArray(value)) fields.push({ value: key, depth });
        fields.push({ value: child, depth });
        if (count + fields.length > 100_000) throw new CodexTransportError("size", usage);
      }
    }
  }
}
