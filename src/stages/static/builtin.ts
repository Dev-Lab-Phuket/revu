import { createPrivateKey } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open, realpath } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseAllDocuments } from "yaml";

import { isGeneratedArtifact } from "../../input/selection.ts";
import type { Finding, ReviewInput } from "../../types.ts";
import type { StaticResult } from "../static.ts";

const FILE_LIMIT = 2 * 1024 * 1024;
const FILES_LIMIT = 200;
const CONFIG_LIMIT = 16 * 1024 * 1024;
const SECRET_LIMIT = 8 * 1024 * 1024;
const PEM_LIMIT = 16 * 1024;
const FINDING_LIMIT = 500;
const encoder = new TextEncoder();

export interface BuiltinStaticOptions {
  configSyntax?: boolean;
  secrets?: boolean;
}

/** Native §21 checks; coordinator integration intentionally remains in static.ts. */
export async function runBuiltinStaticChecks(
  input: ReviewInput,
  options: BuiltinStaticOptions = {},
): Promise<StaticResult[]> {
  return [
    await configSyntax(input, options.configSyntax !== false),
    scanSecrets(input, options.secrets !== false),
  ];
}

async function configSyntax(input: ReviewInput, enabled: boolean): Promise<StaticResult> {
  if (!enabled) return skipped("config-syntax", "disabled");
  const exclusions = new Map<string, number>();
  const eligible = [...new Set(input.changed_files)].sort().flatMap((path) => {
    const exclusion = configExclusion(path);
    if (exclusion) {
      exclusions.set(exclusion, (exclusions.get(exclusion) ?? 0) + 1);
      return [];
    }
    const format = configFormat(path);
    return format && !snapshotDeleted(input, path) ? [{ path, format }] : [];
  });
  const excluded = exclusionDetail(exclusions);
  if (!eligible.length) return skipped("config-syntax", `no supported changed files${excluded}`);
  const findings: Finding[] = [];
  const failures = new Map<string, number>();
  let total = 0;
  let attempted = 0;
  for (const { path, format } of eligible) {
    if (attempted === FILES_LIMIT || total >= CONFIG_LIMIT) {
      failures.set("read limit exceeded", 1);
      break;
    }
    attempted++;
    const read = await safeRead(input.cwd, path, Math.min(FILE_LIMIT, CONFIG_LIMIT - total));
    if (read.kind === "missing") continue;
    if (read.kind !== "text") {
      failures.set(read.detail, (failures.get(read.detail) ?? 0) + 1);
      continue;
    }
    total += read.bytes;
    try {
      parseConfig(read.text, format);
    } catch (error) {
      if (parserDiagnostic(error, format)) findings.push(configFinding(path, format, read.text, error));
      else failures.set("unexpected parser failure", (failures.get("unexpected parser failure") ?? 0) + 1);
    }
  }
  const detail = `${failureDetail(failures)}${excluded}`;
  return failures.size
    ? failed("config-syntax", findings, detail)
    : { tool: "config-syntax", status: "ok", ...(detail ? { detail } : {}), findings };
}

type ConfigFormat = "toml" | "yaml" | "json";
function configFormat(path: string): ConfigFormat | undefined {
  const extension = extname(basename(path)).toLowerCase();
  if (extension === ".json") return "json";
  if (extension === ".toml") return "toml";
  return extension === ".yaml" || extension === ".yml" ? "yaml" : undefined;
}
function configExclusion(path: string): string | undefined {
  if (relativePath(path) && isGeneratedArtifact(path)) return "generated";
  const base = basename(path);
  const extension = extname(base).toLowerCase();
  if (extension === ".jsonc") return "jsonc";
  if (extension !== ".json") return undefined;
  if (/^(?:tsconfig.*|jsconfig.*)\.json$/i.test(base)) return "tsconfig/jsconfig json";
  if (base === "biome.json" || base === "deno.json") return "tool json";
  return path.split(/[\\/]/).slice(-2, -1)[0] === ".vscode" ? "vscode json" : undefined;
}
function exclusionDetail(exclusions: ReadonlyMap<string, number>): string {
  if (!exclusions.size) return "";
  return `; coverage exclusions: ${[...exclusions.entries()].map(([reason, count]) => `${reason}=${count}`).join(", ")}`;
}
function failureDetail(failures: ReadonlyMap<string, number>): string {
  if (!failures.size) return "";
  return `incomplete config coverage: ${[...failures.entries()].map(([reason, count]) => `${reason}=${count}`).join(", ")}`;
}
function snapshotDeleted(input: ReviewInput, path: string): boolean {
  return input.source_snapshot?.entries.some((entry) => entry.path === path && entry.deleted) === true;
}

function parseConfig(text: string, format: "toml" | "yaml" | "json"): void {
  if (format === "json") return void JSON.parse(text);
  if (format === "toml") return void parseToml(text);
  const docs = parseAllDocuments(text, { uniqueKeys: true, prettyErrors: false });
  const error = docs.flatMap((doc) => doc.errors)[0];
  if (error) throw error;
}

function parserDiagnostic(error: unknown, format: ConfigFormat): boolean {
  if (format === "json") return error instanceof SyntaxError;
  const value = error as { constructor?: { name?: unknown }; line?: unknown; name?: unknown; code?: unknown };
  if (format === "toml") return value.constructor?.name === "TomlError" && typeof value.line === "number";
  return value.name === "YAMLParseError" && typeof value.code === "string";
}

function configFinding(
  file: string,
  format: "toml" | "yaml" | "json",
  text: string,
  error: unknown,
): Finding {
  return finding({
    kind: "lint",
    file,
    line: parserLine(text, error, format),
    rule_id: `static:config-syntax:${format}`,
    title: "Configuration syntax is invalid",
    body: "Configuration syntax could not be parsed.",
    confidence: 1,
  });
}

function parserLine(text: string, error: unknown, format: "toml" | "yaml" | "json"): number {
  const finalLine = Math.max(1, text.split("\n").length - (text.endsWith("\n") ? 1 : 0));
  const value = error as { line?: unknown; linePos?: unknown; pos?: unknown; message?: unknown };
  const line = format === "json" ? undefined : typeof value.line === "number" ? value.line : undefined;
  const linePos =
    format === "json" || !Array.isArray(value.linePos) ? undefined : (value.linePos[0] as { line?: unknown });
  const message = typeof value.message === "string" ? value.message : "";
  const match = /position (\d+)/i.exec(message);
  const position = Array.isArray(value.pos) ? value.pos[0] : value.pos;
  const pos = typeof position === "number" ? position : match ? Number(match[1]) : undefined;
  if (format === "yaml" && pos !== undefined)
    return pos >= text.length ? finalLine : text.slice(0, pos).split("\n").length;
  if (line && line > 0) return line;
  if (typeof linePos?.line === "number" && linePos.line > 0) return linePos.line;
  if (pos === undefined) return /end|eof/i.test(message) ? finalLine : 1;
  return pos >= text.length ? finalLine : text.slice(0, pos).split("\n").length;
}

type Read =
  | { kind: "text"; text: string; bytes: number }
  | { kind: "missing" }
  | { kind: "error"; detail: string };
async function safeRead(root: string, path: string, limit: number): Promise<Read> {
  if (!relativePath(path)) return { kind: "error", detail: "path escapes snapshot" };
  const rootReal = await realpath(root).catch(() => undefined);
  if (!rootReal) return { kind: "error", detail: "snapshot unavailable" };
  const target = resolve(rootReal, path);
  if (!inside(rootReal, target)) return { kind: "error", detail: "path escapes snapshot" };
  let handle: FileHandle | undefined;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    const targetReal = await realpath(target);
    if (!stat.isFile()) return { kind: "error", detail: "nonregular file" };
    if (!inside(rootReal, targetReal)) return { kind: "error", detail: "path escapes snapshot" };
    const bytes = new Uint8Array(limit + 1);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    if (filled > limit) return { kind: "error", detail: "read limit exceeded" };
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      return { kind: "text", text: decoder.decode(bytes.subarray(0, filled)), bytes: filled };
    } catch {
      return { kind: "error", detail: "invalid utf-8" };
    }
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { kind: "missing" };
    return { kind: "error", detail: "unreadable file" };
  } finally {
    await handle?.close();
  }
}

function relativePath(path: string): boolean {
  return !path.startsWith("/") && !path.startsWith("\\") && !path.split(/[\\/]/).includes("..");
}
function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

function scanSecrets(input: ReviewInput, enabled: boolean): StaticResult {
  if (!enabled) return skipped("secrets", "disabled");
  const ranges = secretRanges(input);
  if (!ranges.length) return skipped("secrets", "no added text");
  const findings: Finding[] = [];
  const emitted = new Set<string>();
  let bytes = 0;
  for (const range of ranges) {
    const cost = encoder.encode(range.text).length;
    if (bytes + cost > SECRET_LIMIT) return failed("secrets", findings, "scan limit exceeded");
    bytes += cost;
    for (const line of range.lines)
      if (line.added)
        for (const hit of tokenHits(range.file, line))
          if (addSecret(findings, emitted, hit)) return failed("secrets", findings, "finding limit exceeded");
    for (const hit of pemHits(range))
      if (addSecret(findings, emitted, hit)) return failed("secrets", findings, "finding limit exceeded");
  }
  return { tool: "secrets", status: "ok", findings };
}

type HunkLine = { line: number; text: string; added: boolean };
type SecretRange = { file: string; lines: HunkLine[]; text: string };
function secretRanges(input: ReviewInput): SecretRange[] {
  const files = new Map<string, Map<number, HunkLine>>();
  for (const hunk of input.hunks) {
    let line = hunk.new_start;
    const additions = new Set(hunk.added_lines);
    const parsed: HunkLine[] = [];
    for (const raw of hunk.text.split(/\r?\n/)) {
      if (raw.startsWith("@@") || raw.startsWith("\\")) continue;
      const isAdded = raw.startsWith("+");
      if (raw.startsWith("-")) continue;
      const text = isAdded ? raw.slice(1) : raw.startsWith(" ") ? raw.slice(1) : raw;
      const current = line++;
      parsed.push({ line: current, text, added: isAdded && additions.has(current) });
    }
    if (!parsed.some((item) => item.added)) continue;
    const snapshot = files.get(hunk.file) ?? new Map<number, HunkLine>();
    files.set(hunk.file, snapshot);
    for (const item of parsed) {
      const prior = snapshot.get(item.line);
      if (prior) prior.added ||= item.added;
      else snapshot.set(item.line, item);
    }
  }
  const result: SecretRange[] = [];
  for (const [file, snapshot] of [...files.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    let range: HunkLine[] = [];
    for (const line of [...snapshot.values()].sort((left, right) => left.line - right.line)) {
      if (range.length && line.line !== (range.at(-1)?.line ?? 0) + 1) {
        result.push({ file, lines: range, text: range.map((item) => item.text).join("\n") });
        range = [];
      }
      range.push(line);
    }
    if (range.length) result.push({ file, lines: range, text: range.map((item) => item.text).join("\n") });
  }
  return result;
}

type SecretHit = { family: string; file: string; line: number };
const secretPatterns: [string, RegExp, (match: RegExpMatchArray) => string][] = [
  ["github", /(?:ghp|gho|ghu|ghs|ghr)_([A-Za-z0-9]{36})/g, (match) => match[1] ?? ""],
  ["github-pat", /github_pat_([A-Za-z0-9]{22})_([A-Za-z0-9]{59})/g, (match) => `${match[1]}${match[2]}`],
  ["stripe-secret", /sk_live_([A-Za-z0-9]{24,256})/g, (match) => match[1] ?? ""],
  ["stripe-restricted", /rk_live_([A-Za-z0-9]{24,256})/g, (match) => match[1] ?? ""],
];
function tokenHits(file: string, line: HunkLine): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const [family, expression, suffix] of secretPatterns)
    for (const match of line.text.matchAll(expression)) {
      const token = match[0];
      const start = match.index ?? 0;
      if (word(line.text[start - 1]) || word(line.text[start + token.length])) continue;
      if (distinct(suffix(match)) >= 8) hits.push({ family, file, line: line.line });
    }
  return hits;
}

function pemHits(range: SecretRange): SecretHit[] {
  const starts: number[] = [];
  let offset = 0;
  for (const line of range.lines) {
    starts.push(offset);
    offset += line.text.length + 1;
  }
  const text = range.text;
  const lineAt = (position: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((starts[middle] ?? 0) <= position) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const expression = /-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----[\s\S]*?-----END \1-----/g;
  return [...text.matchAll(expression)].flatMap((match) => {
    const block = match[0];
    if (encoder.encode(block).length > PEM_LIMIT) return [];
    const start = match.index ?? 0;
    const first = lineAt(start);
    const last = lineAt(start + block.length - 1);
    const line = range.lines.slice(first, last + 1).find((item) => item.added)?.line;
    if (!line) return [];
    try {
      createPrivateKey(block);
      return [{ family: "pem", file: range.file, line }];
    } catch {
      return [];
    }
  });
}

function addSecret(findings: Finding[], emitted: Set<string>, hit: SecretHit): boolean {
  const key = `${hit.family}\0${hit.file}\0${hit.line}`;
  if (emitted.has(key)) return false;
  if (findings.length >= FINDING_LIMIT) return true;
  emitted.add(key);
  findings.push(
    finding({
      kind: "security",
      file: hit.file,
      line: hit.line,
      rule_id: `static:secrets:${hit.family}`,
      title: "Potential secret added",
      body: "Potential secret detected in added text.",
      confidence: 0.95,
    }),
  );
  return false;
}

function word(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z0-9_]/.test(value);
}
function distinct(value: string): number {
  return new Set(value.match(/[A-Za-z0-9]/g) ?? []).size;
}

function finding(
  value: Omit<Finding, "id" | "source" | "severity" | "verdict"> & { confidence: number },
): Finding {
  return {
    id: crypto.randomUUID(),
    source: "static",
    severity: "high",
    verdict: "n/a",
    ...value,
  };
}
function skipped(tool: string, detail: string): StaticResult {
  return { tool, status: "skipped", detail, findings: [] };
}
function failed(tool: string, findings: Finding[], detail: string): StaticResult {
  return { tool, status: "failed", detail, findings };
}
