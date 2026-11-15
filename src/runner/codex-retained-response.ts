import { CodexTransportError, type CodexUsage, codexProtocolFailure, object } from "./codex-raw-response.ts";
import { MAX_RESPONSE_BYTES } from "./transport.ts";

interface RetainedEvent {
  type: string;
  delta?: string;
  contentIndex?: number;
  partial?: unknown;
  message?: unknown;
}

/** Size of the decoded JSON spelling, incrementally. Scratch escaping is
 * accounted separately; incomplete containers/strings include their closers.
 * Numeric tokens reserve a canonical-size upper bound until their delimiter;
 * boolean/null prefixes reserve the complete literal the SDK emits.
 * Short complete tokens and complete blocks are measured exactly.
 */
class ArgumentBytes {
  private quoted = false;
  private escape = "";
  private high = false;
  private started = false;
  private numeric: string | undefined;
  private numericLong = false;
  private numericState = ""; // Constant-space JSON number grammar, including long tokens.
  // Remaining spelling already charged for SDK-completed false/true/null.
  private literal = "";
  // Canonical binary64 spelling needs at most 17 significant digits. Fixed
  // notation is longest just below 1e-5: sign + "0." + five leading zeros
  // + 17 digits = 25 ASCII bytes. Scientific notation needs at most 24
  // (sign + 17 digits + dot + "e" + exponent sign + three digits).
  // Non-finite values serialize as the shorter "null".
  // Reserve this while a token is incomplete: later digits/exponents can
  // change its value, and the SDK parses arguments before emitting the delta.
  private static readonly NUMBER_BYTES = 25;
  add(delta: string, usage: CodexUsage): number {
    let bytes = 0;
    const character = (char: string) => {
      const code = char.charCodeAt(0);
      if (this.high && code >= 0xdc00 && code <= 0xdfff) {
        bytes -= 2; // Two six-byte surrogate escapes become four UTF-8 bytes.
        this.high = false;
      } else {
        bytes += Buffer.byteLength(JSON.stringify(char)) - 2;
        this.high = char.length === 1 && code >= 0xd800 && code <= 0xdbff;
      }
    };
    for (const char of delta) {
      if (!this.started) {
        // Empty/whitespace-only scratch still parses to {} in the SDK.
        // Replace that reservation only when the first argument token begins.
        if (/\s/.test(char)) continue;
        bytes -= 2;
        this.started = true;
      }
      if (this.literal) {
        // partial-json trims trailing whitespace before completing literals.
        if (/\s/.test(char)) continue;
        if (char === this.literal[0]) {
          this.literal = this.literal.slice(1);
          continue; // Consume the reservation rather than counting twice.
        }
        // A broken prefix is no longer completed by the SDK. Retain only
        // its consumed spelling, then handle the new character normally.
        bytes -= this.literal.length;
        this.literal = "";
      }
      if (this.numeric !== undefined) {
        if (/[0-9eE+.\-]/.test(char)) {
          const state = this.numericState;
          if (/[0-9]/.test(char) && state !== "zero") {
            this.numericState =
              state === "minus"
                ? char === "0"
                  ? "zero"
                  : "integer"
                : state === "dot" || state === "fraction"
                  ? "fraction"
                  : state === "e" || state === "sign" || state === "exponent"
                    ? "exponent"
                    : "integer";
          } else if (char === "." && (state === "zero" || state === "integer")) {
            this.numericState = "dot";
          } else if (/[eE]/.test(char) && ["zero", "integer", "fraction"].includes(state)) {
            this.numericState = "e";
          } else if (/[+-]/.test(char) && state === "e") {
            this.numericState = "sign";
          } else throw codexProtocolFailure(undefined, "sdk-event", usage);
          // Bound token storage and conversion work independently of scratch.
          // Long spellings retain the conservative reservation even at end.
          if (this.numeric.length < 64) this.numeric += char;
          else this.numericLong = true;
          continue;
        }
        // Only complete JSON numbers may end at a delimiter. Valid unfinished
        // prefixes may span deltas, but JS-only spellings never reach Number().
        if (
          !/[\s,}\]]/.test(char) ||
          !["zero", "integer", "fraction", "exponent"].includes(this.numericState)
        )
          throw codexProtocolFailure(undefined, "sdk-event", usage);
        if (!this.numericLong)
          bytes += JSON.stringify(Number(this.numeric)).length - ArgumentBytes.NUMBER_BYTES;
        this.numeric = undefined;
        this.numericLong = false;
      }
      if (this.escape) {
        // The SDK repairs invalid escapes into literal backslashes before
        // emission, expanding their canonical spelling. Reject at the first
        // invalid character, including across deltas, without walking arguments.
        if (
          (this.escape === "\\" && !/^["\\/bfnrtu]$/.test(char)) ||
          (this.escape.startsWith("\\u") && !/^[0-9a-fA-F]$/.test(char))
        )
          throw codexProtocolFailure(undefined, "sdk-event", usage);
        this.escape += char;
        if (this.escape === "\\u") continue;
        if (this.escape.startsWith("\\u") && this.escape.length < 6) continue;
        try {
          character(JSON.parse(`"${this.escape}"`));
        } catch {
          throw codexProtocolFailure(undefined, "sdk-event", usage);
        }
        this.escape = "";
      } else if (this.quoted) {
        if (char === "\\") this.escape = char;
        else if (char === '"') {
          this.quoted = false;
          this.high = false;
        } else character(char);
      } else if (char === '"') {
        this.quoted = true;
        bytes += 2;
      } else if (char === "I" || char === "N") {
        // The SDK completes non-JSON Infinity/NaN prefixes (also after a
        // minus) before emission; reject before their null spelling can
        // outgrow the delta-only estimate. Quoted strings remain untouched.
        throw codexProtocolFailure(undefined, "sdk-event", usage);
      } else if (/[0-9-]/.test(char)) {
        this.numeric = char;
        this.numericState = char === "-" ? "minus" : char === "0" ? "zero" : "integer";
        bytes += ArgumentBytes.NUMBER_BYTES;
      } else if (char === "f" || char === "t" || char === "n") {
        this.literal = char === "f" ? "alse" : char === "t" ? "rue" : "ull";
        bytes += 1 + this.literal.length;
      } else if (char === "{" || char === "[") bytes += 2;
      else if (char === "," || char === ":") bytes++;
      else if (char !== "}" && char !== "]" && !/\s/.test(char))
        throw codexProtocolFailure(undefined, "sdk-event", usage);
    }
    return bytes;
  }
}

/** The pinned SDK appends deltas and replaces only the current block at end.
 * Never walk its growing partialJson/arguments or previously completed blocks
 * per delta. Raw SSE validation separately bounds every frame and total input.
 */
export class CodexRetainedResponse {
  private bytes = 0;
  private readonly blocks = new Map<number, number>();
  private readonly arguments = new Map<number, ArgumentBytes>();
  constructor(private readonly limit = MAX_RESPONSE_BYTES) {}

  validate(event: RetainedEvent, usage: CodexUsage): void {
    if (event.type === "done" || event.type === "start") {
      const value = event.type === "done" ? event.message : event.partial;
      this.bytes = Buffer.byteLength(JSON.stringify(value));
    } else if (event.type.endsWith("_delta")) {
      // JSON escaping and multibyte strings count, not UTF-16 code units.
      // Count tool scratch once: decoded arguments do not retain its escaped
      // spelling. Block-end and final IPC checks measure both actual representations
      // exactly, without repeatedly traversing the growing argument object.
      const delta = event.delta ?? "";
      let added = Buffer.byteLength(JSON.stringify(delta)) - 2;
      const index = event.contentIndex ?? 0;
      if (event.type === "toolcall_delta") {
        let argumentsBytes = this.arguments.get(index);
        if (!argumentsBytes) {
          argumentsBytes = new ArgumentBytes();
          this.arguments.set(index, argumentsBytes);
        }
        added += argumentsBytes.add(delta, usage);
      }
      this.bytes += added;
      this.blocks.set(index, (this.blocks.get(index) ?? 0) + added);
    } else if (event.type.endsWith("_start") || event.type.endsWith("_end")) {
      const index = event.contentIndex;
      const content = object(event.partial, "sdk-event").content;
      if (index === undefined || !Array.isArray(content) || !content[index])
        throw codexProtocolFailure(undefined, "sdk-event", usage);
      // End may replace reasoning/signatures or canonicalize arguments. Inspect
      // that block once, subtracting its earlier incremental contribution.
      let size = Buffer.byteLength(JSON.stringify(content[index])) + (index > 0 ? 1 : 0);
      if (event.type === "toolcall_start") {
        const block = object(content[index], "sdk-event");
        const prefix = block.partialJson;
        const argumentsBytes = new ArgumentBytes();
        this.arguments.set(index, argumentsBytes);
        if (typeof prefix === "string" && prefix.length > 0) {
          // The SDK starts with empty decoded arguments but preserves initial
          // scratch. Seed lexical state once and replace the measured arguments
          // with its decoded-size reservation; scratch is already in size.
          size += argumentsBytes.add(prefix, usage) + 2 - Buffer.byteLength(JSON.stringify(block.arguments));
        }
      }
      this.bytes += size - (this.blocks.get(index) ?? 0);
      this.blocks.set(index, size);
    }
    if (this.bytes > this.limit) throw new CodexTransportError("size", usage);
  }
}
