import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";

import type { Finding, ReviewInput } from "../../types.ts";
import type { StaticResult } from "../static.ts";

const FILE_LIMIT = 2 * 1024 * 1024;
const FILES_LIMIT = 20;
const ENTRY_LIMIT = 20_000;
const TOTAL_LIMIT = 16 * 1024 * 1024;
const BATCH_LIMIT = 100;
const TUPLE_LIMIT = 200;
const DETAIL_LIMIT = 100;
const REQUEST_LIMIT = 102;
const BATCH_BODY_LIMIT = 1024 * 1024;
const DETAIL_BODY_LIMIT = 256 * 1024;
const OSV = "https://api.osv.dev";
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const OSV_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type OsvTransport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface OsvOptions {
  transport?: OsvTransport;
  signal?: AbortSignal;
}
type Tuple = { name: string; version: string; file: string; line: number; added: boolean };
type Read = { text: string; bytes: number } | { missing: true } | { error: string };

/** Standalone §21 OSV check; coordinator supplies configured allowlist later. */
export async function runOsvLockfileCheck(
  input: ReviewInput,
  allowlist: readonly string[],
  options: OsvOptions = {},
): Promise<StaticResult> {
  if (!allowlist.length) return skipped("disabled");
  if (allowlist.length > 100 || allowlist.some((name) => name.length > 214 || !PACKAGE.test(name)))
    return failed([], "invalid allowlist");
  const allowed = new Set(allowlist);
  const selected = lockfiles(input.changed_files);
  if (!selected.length) return skipped("no supported changed lockfiles");
  const root = await realpath(input.cwd).catch(() => undefined);
  if (!root) return failed([], "snapshot unavailable");
  const findings: Finding[] = [];
  const tuples: Tuple[] = [];
  let bytes = 0;
  let complete = true;
  let exclusions = 0;
  if (selected.length > FILES_LIMIT) complete = false;
  for (const file of selected.slice(0, FILES_LIMIT)) {
    if (bytes >= TOTAL_LIMIT) {
      complete = false;
      break;
    }
    if (basename(file) === "package-lock.json") {
      const peer = await state(root, join(dirname(file), "npm-shrinkwrap.json"));
      if (peer === "unsafe") {
        complete = false;
        continue;
      }
      if (peer === "file") {
        exclusions++;
        continue;
      }
    }
    const read = await safeRead(root, file, Math.min(FILE_LIMIT, TOTAL_LIMIT - bytes));
    if ("missing" in read) continue;
    if ("error" in read) {
      complete = false;
      continue;
    }
    bytes += read.bytes;
    const parsed = parseLock(read.text, file, addedLines(input, file), allowed);
    if (parsed.error) {
      complete = false;
      continue;
    }
    exclusions += parsed.excluded;
    tuples.push(...parsed.tuples);
  }
  const selectedTuples = new Map<string, Tuple>();
  for (const tuple of tuples) {
    const key = `${tuple.name}|${tuple.version}`;
    const prior = selectedTuples.get(key);
    if (
      !prior ||
      (tuple.added && !prior.added) ||
      (tuple.added === prior.added &&
        (tuple.file < prior.file || (tuple.file === prior.file && tuple.line < prior.line)))
    )
      selectedTuples.set(key, tuple);
  }
  const unique = [...selectedTuples.values()]
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.version.localeCompare(b.version) ||
        a.file.localeCompare(b.file) ||
        a.line - b.line,
    )
    .slice(0, TUPLE_LIMIT);
  if (selectedTuples.size > TUPLE_LIMIT) complete = false;
  const exclusionDetail = exclusions ? `${Math.min(exclusions, ENTRY_LIMIT)} coverage exclusions` : undefined;
  if (!unique.length)
    return complete
      ? skipped(exclusionDetail ?? "no applicable allowlisted packages")
      : failed(findings, "incomplete lockfile coverage");
  const queried = await query(unique, options.transport ?? fetch, options.signal);
  findings.push(...queried.findings);
  if (complete && queried.complete)
    return exclusionDetail
      ? { tool: "osv", status: "ok", detail: exclusionDetail, findings }
      : { tool: "osv", status: "ok", findings };
  return failed(findings, queried.detail ?? "incomplete OSV coverage");
}

function lockfiles(paths: readonly string[]): string[] {
  return [
    ...new Set(paths.filter((path) => /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/.test(path))),
  ].sort();
}
function join(dir: string, file: string): string {
  return dir === "." ? file : `${dir}/${file}`;
}
function addedLines(input: ReviewInput, file: string): Set<number> {
  return new Set(input.hunks.filter((hunk) => hunk.file === file).flatMap((hunk) => hunk.added_lines));
}
async function state(root: string, path: string): Promise<"missing" | "file" | "unsafe"> {
  if (!relativePath(path)) return "unsafe";
  const target = resolve(root, path);
  if (!inside(root, target)) return "unsafe";
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) return "unsafe";
    return inside(root, await realpath(target)) ? "file" : "unsafe";
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? "missing" : "unsafe";
  }
}
async function safeRead(root: string, path: string, limit: number): Promise<Read> {
  if (!relativePath(path)) return { error: "unsafe path" };
  const target = resolve(root, path);
  if (!inside(root, target)) return { error: "unsafe path" };
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await lstat(target);
    if (!before.isFile() || before.isSymbolicLink()) return { error: "unsafe file" };
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    const real = await realpath(target);
    if (!info.isFile() || !inside(root, real)) return { error: "unsafe file" };
    const data = new Uint8Array(limit + 1);
    let filled = 0;
    while (filled < data.length) {
      const { bytesRead } = await handle.read(data, filled, data.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    if (filled > limit) return { error: "read limit" };
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, filled)),
      bytes: filled,
    };
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? { missing: true } : { error: "unreadable file" };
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

function parseLock(
  text: string,
  file: string,
  added: Set<number>,
  allowed: Set<string>,
): { tuples: Tuple[]; excluded: number; error?: true } {
  try {
    JSON.parse(text);
  } catch {
    return { tuples: [], excluded: 0, error: true };
  }
  const doc = parseDocument(text, { prettyErrors: false, uniqueKeys: true });
  if (doc.errors.length || !isMap(doc.contents)) return { tuples: [], excluded: 0, error: true };
  const top = map(doc.contents);
  const lockfileVersion = scalar(top.get("lockfileVersion"));
  const packages = top.get("packages");
  if (lockfileVersion === 1) return { tuples: [], excluded: 1 };
  if (
    (lockfileVersion !== 2 && lockfileVersion !== 3) ||
    !isMap(packages) ||
    packages.items.length > ENTRY_LIMIT
  )
    return { tuples: [], excluded: 0, error: true };
  const lineStarts = lines(text);
  const tuples: Tuple[] = [];
  let excluded = 0;
  for (const item of packages.items) {
    const path = scalar(item.key);
    if (typeof path !== "string" || path === "") continue;
    if (!isMap(item.value)) {
      const name = identity(path, undefined);
      if (name && allowed.has(name)) return { tuples: [], excluded: 0, error: true };
      continue;
    }
    const data = map(item.value);
    const name = identity(path, scalar(data.get("name")));
    if (name === false) return { tuples: [], excluded: 0, error: true };
    const versionNode = data.get("version");
    const version = scalar(versionNode);
    const resolved = scalar(data.get("resolved"));
    if (
      typeof version !== "string" ||
      typeof resolved !== "string" ||
      !name ||
      data.has("link") ||
      !SEMVER.test(version) ||
      version.length > 100 ||
      !canonical(name, version, resolved) ||
      !allowed.has(name)
    ) {
      excluded++;
      continue;
    }
    const offset = range(versionNode);
    if (offset === undefined) return { tuples: [], excluded: 0, error: true };
    const line = lineAt(lineStarts, offset);
    tuples.push({ name, version, file, line, added: added.has(line) });
  }
  return { tuples, excluded };
}
function map(node: unknown): Map<string, unknown> {
  const value = new Map<string, unknown>();
  if (!isMap(node)) return value;
  for (const item of node.items) {
    const key = scalar(item.key);
    if (typeof key === "string") value.set(key, item.value);
  }
  return value;
}
function scalar(node: unknown): string | number | undefined {
  return isScalar(node) && (typeof node.value === "string" || typeof node.value === "number")
    ? node.value
    : undefined;
}
function range(node: unknown): number | undefined {
  return isScalar(node) && Array.isArray(node.range) && typeof node.range[0] === "number"
    ? node.range[0]
    : undefined;
}
function lines(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}
function lineAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((starts[middle] ?? 0) <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}
function identity(path: string, declared: string | number | undefined): string | false | undefined {
  const parts = path.split("/");
  const node = parts.lastIndexOf("node_modules");
  const derived =
    node >= 0 &&
    (parts.length === node + 2 || (parts.length === node + 3 && parts[node + 1]?.startsWith("@")))
      ? parts.slice(node + 1).join("/")
      : undefined;
  if (typeof derived !== "string" || !PACKAGE.test(derived)) return undefined;
  return declared === undefined || declared === derived ? derived : false;
}
function canonical(name: string, version: string, resolved: string): boolean {
  const leaf = name.slice(name.lastIndexOf("/") + 1);
  return resolved === `https://registry.npmjs.org/${name}/-/${leaf}-${version}.tgz`;
}

async function query(
  queries: Tuple[],
  transport: OsvTransport,
  signal?: AbortSignal,
): Promise<{ findings: Finding[]; complete: boolean; detail?: string }> {
  const findings: Finding[] = [];
  const advice = new Map<string, Map<string, Tuple>>();
  let complete = true;
  for (let start = 0; start < queries.length; start += BATCH_LIMIT) {
    if (signal?.aborted) {
      complete = false;
      break;
    }
    const batch = queries.slice(start, start + BATCH_LIMIT);
    const response = await request(
      transport,
      `${OSV}/v1/querybatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          queries: batch.map(({ name, version }) => ({ package: { ecosystem: "npm", name }, version })),
        }),
      },
      BATCH_BODY_LIMIT,
      signal,
    );
    if (!response.ok || !isBatch(response.value, batch.length)) {
      complete = false;
      continue;
    }
    for (let index = 0; index < batch.length; index++) {
      const result = object(response.value.results[index]);
      if (!result) {
        complete = false;
        continue;
      }
      const token = result.next_page_token;
      if (token !== undefined && typeof token !== "string") {
        complete = false;
        continue;
      }
      if (token) complete = false;
      const vulns = result.vulns;
      if (vulns === undefined) continue;
      if (!Array.isArray(vulns)) {
        complete = false;
        continue;
      }
      for (const vuln of vulns) {
        const id = object(vuln)?.id;
        if (typeof id !== "string" || !OSV_ID.test(id)) {
          complete = false;
          continue;
        }
        const tuple = batch[index];
        if (!tuple) {
          complete = false;
          continue;
        }
        const selected = advice.get(id) ?? new Map<string, Tuple>();
        selected.set(`npm|${tuple.name}|${tuple.version}`, tuple);
        advice.set(id, selected);
      }
    }
  }
  if (advice.size > DETAIL_LIMIT) return { findings, complete: false, detail: "detail request cap exceeded" };
  for (const [id, tuples] of [...advice].sort(([a], [b]) => a.localeCompare(b))) {
    if (signal?.aborted) {
      complete = false;
      break;
    }
    const response = await request(
      transport,
      `${OSV}/v1/vulns/${encodeURIComponent(id)}`,
      { method: "GET" },
      DETAIL_BODY_LIMIT,
      signal,
    );
    const detail = object(response.value);
    if (!response.ok || !detail || detail.id !== id) {
      complete = false;
      continue;
    }
    if ("withdrawn" in detail) {
      if (!validDate(detail.withdrawn)) {
        complete = false;
        continue;
      }
      continue;
    }
    findings.push(
      ...[...tuples.values()]
        .sort(
          (a, b) =>
            a.name.localeCompare(b.name) ||
            a.version.localeCompare(b.version) ||
            a.file.localeCompare(b.file) ||
            a.line - b.line,
        )
        .map((tuple) => finding(tuple, id)),
    );
  }
  const deduped = dedupeFindings(findings);
  return complete
    ? { findings: deduped, complete }
    : { findings: deduped, complete, detail: "incomplete OSV response" };
}
function isBatch(value: unknown, length: number): value is { results: unknown[] } {
  const result = object(value);
  return !!result && Array.isArray(result.results) && result.results.length === length;
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function validDate(value: unknown): boolean {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
function dedupeFindings(findings: Finding[]): Finding[] {
  return [...new Map(findings.map((finding) => [finding.rule_id, finding])).values()];
}

async function request(
  transport: OsvTransport,
  url: string,
  init: RequestInit,
  limit: number,
  outer?: AbortSignal,
): Promise<{ ok: boolean; value?: unknown }> {
  if (outer?.aborted) return { ok: false };
  const controller = new AbortController();
  const abort = () => controller.abort();
  let response: Response | undefined;
  outer?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 5_000);
  try {
    response = await Promise.race([
      transport(url, { ...init, signal: controller.signal, redirect: "error" }),
      new Promise<Response>((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      ),
    ]);
    if (response.redirected || !response.ok) return { ok: false };
    return { ok: true, value: JSON.parse(await body(response, limit, controller.signal)) };
  } catch {
    return { ok: false };
  } finally {
    controller.abort();
    clearTimeout(timer);
    outer?.removeEventListener("abort", abort);
    if (response) await response.body?.cancel().catch(() => undefined);
  }
}
async function body(response: Response, limit: number, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("missing body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      let onAbort: () => void = () => {};
      try {
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("timed out"));
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        if (next.done) break;
        size += next.value.length;
        if (size > limit) throw new Error("body limit");
        chunks.push(next.value);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
function finding(tuple: Tuple, id: string): Finding {
  const hash = createHash("sha256")
    .update(JSON.stringify(["npm", tuple.name, tuple.version, id]), "utf8")
    .digest("hex");
  return {
    id: crypto.randomUUID(),
    source: "static",
    kind: "security",
    severity: "medium",
    file: tuple.file,
    line: tuple.line,
    rule_id: `static:osv:${hash}`,
    title: "Known vulnerability in locked dependency",
    body: `OSV reports a vulnerability for npm package ${tuple.name} at version ${tuple.version}.`,
    confidence: 1,
    verdict: "n/a",
  };
}
function skipped(detail: string): StaticResult {
  return { tool: "osv", status: "skipped", detail, findings: [] };
}
function failed(findings: Finding[], detail: string): StaticResult {
  return { tool: "osv", status: "failed", detail, findings };
}
