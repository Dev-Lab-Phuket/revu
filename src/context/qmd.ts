import { createHash } from "node:crypto";
import type { ReviewInput } from "../types.ts";

export const QMD_RESULT_LIMIT = 5;
export const QMD_QUERY_MAX_BYTES = 1_000;
export const QMD_EVIDENCE_MAX_BYTES = 8_000;
export const QMD_RAW_STDOUT_MAX_BYTES = 16_000;
export const QMD_TIMEOUT_MS = 2_000;
const QMD_KILL_GRACE_MS = 100;

export interface QmdEvidence {
  digest: string;
  hits: Array<{ uri: string; title: string; snippet: string; context: string }>;
}

export interface QmdSearchOptions {
  run?: (
    argv: string[],
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<{ code: number; stdout: string }>;
  timeoutMs?: number;
  signal?: AbortSignal;
  warn?: (message: string) => void;
}

export async function qmdEvidence(
  input: ReviewInput,
  options: QmdSearchOptions = {},
): Promise<QmdEvidence | undefined> {
  options.signal?.throwIfAborted();
  const query = qmdQuery(input.changed_files);
  if (!query) return;
  try {
    const result = await (options.run ?? runQmd)(
      ["qmd", "search", query, "--json", "-n", String(QMD_RESULT_LIMIT)],
      input.cwd,
      options.timeoutMs ?? QMD_TIMEOUT_MS,
      options.signal,
    );
    options.signal?.throwIfAborted();
    if (result.code !== 0) return unavailable(options, "search failed");
    const hits = normalize(JSON.parse(result.stdout));
    if (!hits.length) return;
    const evidence = { hits };
    return { ...evidence, digest: createHash("sha256").update(JSON.stringify(evidence)).digest("hex") };
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    return unavailable(options, "unavailable or malformed");
  }
}
function unavailable(options: QmdSearchOptions, reason: string): undefined {
  try {
    options.warn?.(`qmd context unavailable: ${reason}`);
  } catch {}
  return;
}

export function qmdQuery(files: readonly string[]): string {
  let query = "";
  for (const file of [...new Set(files.map((file) => clean(file, 500)))].filter(Boolean).sort()) {
    const next = query ? `${query} ${file}` : file;
    if (Buffer.byteLength(next, "utf8") > QMD_QUERY_MAX_BYTES) break;
    query = next;
  }
  return query;
}

export async function runQmd(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string }> {
  signal?.throwIfAborted();
  const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "ignore" });
  const reader = child.stdout.getReader();
  const work = Promise.all([readBounded(reader, QMD_RAW_STDOUT_MAX_BYTES), child.exited]).then(
    ([stdout, code]) => ({
      code,
      stdout,
    }),
  );
  void work.catch(() => undefined);
  let completed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("qmd timed out")), timeoutMs);
    timer.unref?.();
  });
  const aborted = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  try {
    const result = await Promise.race([work, timeout, ...(aborted ? [aborted] : [])]);
    completed = true;
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (!completed) await stopQmd(child, reader);
    await work.catch(() => undefined);
    reader.releaseLock();
  }
}

async function stopQmd(child: Bun.Subprocess, reader: QmdReader): Promise<void> {
  await reader.cancel().catch(() => undefined);
  kill(child, "SIGTERM");
  if (!(await exitsWithin(child.exited, QMD_KILL_GRACE_MS))) {
    kill(child, "SIGKILL");
    await child.exited;
  }
}

function kill(child: Bun.Subprocess, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    child.kill(signal);
  } catch {}
}

async function exitsWithin(exited: Promise<number>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface QmdReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
  releaseLock(): void;
}
async function readBounded(reader: QmdReader, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("qmd stdout exceeded limit");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function normalize(value: unknown): QmdEvidence["hits"] {
  const rows = Array.isArray(value) ? value : record(value)?.results;
  if (!Array.isArray(rows)) return [];
  const normalized = rows.flatMap((row) => {
    const hit = record(row);
    if (!hit) return [];
    const file = string(hit.file);
    const snippet = string(hit.snippet);
    if (!file || !snippet) return [];
    const item = {
      uri: file.startsWith("qmd://") ? clean(file, 1_000) : `qmd://${clean(file, 1_000)}`,
      title: clean(string(hit.title), 300),
      snippet: clean(snippet, 2_000),
      context: clean(string(hit.context), 300),
    };
    return [{ item, key: JSON.stringify(item) }];
  });
  normalized.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hits: QmdEvidence["hits"] = [];
  let previousKey: string | undefined;
  for (const { item, key } of normalized) {
    if (key === previousKey) continue;
    previousKey = key;
    if (Buffer.byteLength(JSON.stringify([...hits, item]), "utf8") > QMD_EVIDENCE_MAX_BYTES) break;
    hits.push(item);
    if (hits.length === QMD_RESULT_LIMIT) break;
  }
  return hits;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function clean(value: string, max: number): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f ? " " : character;
  })
    .join("")
    .replaceAll("<!--", "< !--")
    .replaceAll("-->", "-- >")
    .replaceAll("```", "` ` `")
    .trim()
    .slice(0, max);
}
