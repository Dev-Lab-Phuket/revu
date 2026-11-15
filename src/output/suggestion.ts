import { isRepoRelativePath } from "../path.ts";
import type { Finding } from "../types.ts";

export interface SuggestionHunk {
  start: number;
  end: number;
}
export interface ValidatedSuggestion {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly headSha: string;
  readonly oldLines: readonly string[];
  readonly newLines: readonly string[];
  readonly committable: boolean;
}
export type SuggestionRejection =
  | "ineligible"
  | "path"
  | "range"
  | "missing"
  | "unsafe"
  | "limit"
  | "source"
  | "noop"
  | "head";
export type SuggestionResult =
  | { ok: true; value: ValidatedSuggestion }
  | { ok: false; reason: SuggestionRejection };
const bindings = new WeakMap<ValidatedSuggestion, string>();
const START = "\n\n<!-- revu-suggestion:v1 -->\n<details>\n<summary>Proposed fix</summary>\n\n";
const CAUTION = "Mechanically matched to reviewed source; not semantic approval of the fix.";
const END = "\n<!-- /revu-suggestion:v1 -->";

function identity(f: Finding): string {
  return JSON.stringify([
    f.id,
    f.fingerprint,
    f.file,
    f.line,
    f.end_line,
    f.source,
    f.verdict,
    f.rule_id,
    f.suggestion_base,
    f.suggestion,
  ]);
}
function eligible(f: Finding): boolean {
  return (
    f.verdict === "real" &&
    ["correctness", "guidelines", "security", "maintainability"].includes(f.source) &&
    !f.rule_id?.startsWith("docs:")
  );
}
function safe(text: string, code = true): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      (code < 32 && code !== 9 && code !== 10) ||
      (code >= 127 && code <= 159) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0xd800 && code <= 0xdfff)
    )
      return false;
  }
  return !code || !/`{3}|~{3}|<!--|-->|revu-(?:suggestion|agent-prompt):v1/i.test(text);
}
function lines(text: string): string[] {
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

/** Pure only: the caller must provide regular, confined, strict-UTF-8 snapshot source and full comparison hunks. */
export function validateSuggestion(input: {
  finding: Finding;
  source: string;
  headSha: string;
  fullHunks: readonly SuggestionHunk[];
  addedLines: ReadonlySet<number>;
}): SuggestionResult {
  const { finding: f } = input;
  const reject = (reason: SuggestionRejection): SuggestionResult => ({ ok: false, reason });
  if (!eligible(f)) return reject("ineligible");
  if (
    !isRepoRelativePath(f.file) ||
    f.file.split("/").some((part) => !part || part === ".") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control bytes in untrusted repository paths.
    /[\\\x00-\x1f\x7f]/.test(f.file) ||
    !safe(f.file, false)
  )
    return reject("path");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.headSha)) return reject("head");
  const end = f.end_line ?? f.line;
  if (!Number.isSafeInteger(f.line) || !Number.isSafeInteger(end) || f.line < 1 || end < f.line)
    return reject("range");
  if (typeof f.suggestion_base !== "string" || typeof f.suggestion !== "string") return reject("missing");
  if (Buffer.byteLength(f.suggestion_base) > 8192 || Buffer.byteLength(f.suggestion) > 8192)
    return reject("limit");
  if (
    !safe(f.suggestion_base) ||
    !safe(f.suggestion) ||
    input.source.includes("\r") ||
    /[\ud800-\udfff]/u.test(input.source)
  )
    return reject("unsafe");
  const oldLines = lines(f.suggestion_base);
  const newLines = f.suggestion === "" ? [] : lines(f.suggestion);
  if (oldLines.length > 40 || newLines.length > 40) return reject("limit");
  const sourceLines = input.source === "" ? [] : lines(input.source);
  if (
    oldLines.length !== end - f.line + 1 ||
    end > sourceLines.length ||
    oldLines.some((line, index) => line !== sourceLines[f.line - 1 + index])
  )
    return reject("source");
  if (oldLines.length === newLines.length && oldLines.every((line, index) => line === newLines[index]))
    return reject("noop");
  const containing = input.fullHunks.filter(
    (h) =>
      Number.isSafeInteger(h.start) &&
      Number.isSafeInteger(h.end) &&
      h.start > 0 &&
      h.end >= h.start &&
      h.start <= f.line &&
      h.end >= end,
  );
  const value: ValidatedSuggestion = Object.freeze({
    path: f.file,
    start: f.line,
    end,
    headSha: input.headSha,
    oldLines: Object.freeze(oldLines),
    newLines: Object.freeze(newLines),
    committable: containing.length === 1 && input.addedLines.has(f.line),
  });
  bindings.set(value, identity(f));
  return { ok: true, value };
}

export function suggestionMatches(value: ValidatedSuggestion, finding: Finding): boolean {
  return eligible(finding) && bindings.get(value) === identity(finding);
}
function section(oldLines: readonly string[], newLines: readonly string[], committable: boolean): string {
  const diff = [...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)].join("\n");
  const fence = "`".repeat(3);
  const native = committable
    ? `\n\n<details>\n<summary>Committable suggestion</summary>\n\nReview carefully before applying. This suggestion matches the reviewed source, but has not been verified to fix the issue.\n\n${fence}suggestion\n${newLines.length ? `${newLines.join("\n")}\n` : ""}${fence}\n</details>`
    : "";
  return `${START}${CAUTION}\n\n${fence}diff\n${diff}\n${fence}\n</details>${native}${END}`;
}
export function renderSuggestion(value: ValidatedSuggestion, finding: Finding): string {
  return suggestionMatches(value, finding) ? section(value.oldLines, value.newLines, value.committable) : "";
}

/** Strip only a complete canonical host section directly before the final marker. */
export function stripSuggestionSection(body: string): string {
  const marker = /\n\n<!-- revu:[^>]* -->\s*$/.exec(body);
  if (!marker) return body;
  const prefix = body.slice(0, marker.index);
  if (!prefix.endsWith(END)) return body;
  const start = prefix.lastIndexOf(START);
  if (start < 0) return body;
  const candidate = prefix.slice(start);
  const match = /```diff\n([\s\S]*?)\n```\n<\/details>/.exec(candidate);
  if (!match?.[1]) return body;
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const line of match[1].split("\n")) {
    if (line.startsWith("-") && newLines.length === 0) oldLines.push(line.slice(1));
    else if (line.startsWith("+")) newLines.push(line.slice(1));
    else return body;
  }
  if (
    !oldLines.length ||
    oldLines.length > 40 ||
    newLines.length > 40 ||
    !safe([...oldLines, ...newLines].join("\n"))
  )
    return body;
  if (candidate !== section(oldLines, newLines, true) && candidate !== section(oldLines, newLines, false))
    return body;
  return `${prefix.slice(0, start)}${marker[0]}`;
}
