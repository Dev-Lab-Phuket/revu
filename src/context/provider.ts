// DESIGN §14d. Context providers expose bounded tool guidance as data.

import type { CallerEvidence } from "../input/chunk.ts";
import type { ReviewInput, RiskReport } from "../types.ts";
import type { LinkedEvidence } from "./linked.ts";

export const PROVIDER_READ_CAP_BYTES = 1024 * 1024;
export function providerTruncationNote(maxBytes: number): string {
  return `\n[truncated: provider output exceeded ${maxBytes} bytes]`;
}

export function boundProviderText(value: string, maxBytes = PROVIDER_READ_CAP_BYTES): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return value;
  const noteText = providerTruncationNote(maxBytes);
  const note = Buffer.from(noteText, "utf8");
  if (maxBytes <= note.byteLength) return new TextDecoder().decode(note.subarray(0, maxBytes));
  for (let end = maxBytes - note.byteLength; end >= 0; end--) {
    try {
      return `${new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end))}${noteText}`;
    } catch {}
  }
  return noteText;
}

export interface ContextProvider {
  readonly name: string;
  /** Bounded tool guidance injected into reviewer prompts. */
  toolHints(): string;
  /** Fan-in, affected flows, test coverage for changed symbols. */
  riskReport(input: ReviewInput): Promise<RiskReport>;
  /** Bounded candidate caller locations; absent preserves legacy caller search behavior. */
  callerEvidence?(
    input: ReviewInput,
    files: readonly string[],
    opts: { maxSymbols: number; maxSitesPerSymbol: number; maxBytes: number; signal?: AbortSignal },
  ): Promise<CallerEvidence>;
  /** Optional lower-bound linked-checkout consumer evidence. */
  linkedConsumers?(
    input: ReviewInput,
    linked: readonly string[],
    signal?: AbortSignal,
  ): Promise<LinkedEvidence>;
  /** Short excerpt around a location for verifier prompts. */
  excerpt(cwd: string, file: string, line: number, radius?: number): Promise<string>;
  check(cwd: string): Promise<{ ok: boolean; detail: string }>;
}
