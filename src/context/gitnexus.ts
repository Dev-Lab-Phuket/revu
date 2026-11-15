import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { sanitizedGitEnv } from "../child-env.ts";
import type { CallerEvidence } from "../input/chunk.ts";
import { isRepoRelativePath } from "../path.ts";
import { runProcess } from "../runner/process.ts";
import type { ReviewInput, RiskEntry, RiskReport } from "../types.ts";
import { GitContextProvider, hasUnaccountedGitNexusHunkRows } from "./git.ts";
import { jsonPrefix } from "./gitnexus-response.ts";
import type { GitNexusSnapshotPreparation } from "./gitnexus-snapshot.ts";
import { linkedConsumers } from "./linked.ts";
import {
  type ContextProvider,
  PROVIDER_READ_CAP_BYTES,
  boundProviderText,
  providerTruncationNote,
} from "./provider.ts";

const MAX_OUTPUT = PROVIDER_READ_CAP_BYTES;
// Reserve time for session teardown and snapshot postvalidation. The transports
// share a session deadline, so an in-flight call cannot be timed out in isolation.
const IMPACT_DEADLINE_MARGIN_MS = 5_000;
const symbolSchema = z.object({
  id: z.unknown().optional(),
  uid: z.unknown().optional(),
  file: z.unknown().optional(),
  filePath: z.unknown().optional(),
  name: z.unknown().optional(),
  symbol: z.unknown().optional(),
  type: z.unknown().optional(),
  kind: z.unknown().optional(),
  line: z.unknown().optional(),
  location: z.unknown().optional(),
  flows: z.unknown().optional(),
  processes: z.unknown().optional(),
});
const detectSchema = z.object({
  changed_symbols: z.array(symbolSchema).optional(),
  changedSymbols: z.array(symbolSchema).optional(),
  symbols: z.array(symbolSchema).optional(),
  partial: z.boolean().optional(),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
  isError: z.boolean().optional(),
});
const reposSchema = z.object({
  repositories: z.array(z.object({ path: z.string(), lastCommit: z.string().optional() })),
  pagination: z.object({ hasMore: z.boolean().optional(), nextOffset: z.unknown().optional() }).optional(),
});

type ImpactCallerEvidence = {
  kind: "locations";
  discoveryExact: boolean;
  symbols: CallerEvidence["symbols"];
};

function callerEvidenceKey(input: ReviewInput): string {
  return `${input.repo}\0${input.cwd}\0${input.head_sha}`;
}

function boundedCallerEvidence(
  symbols: CallerEvidence["symbols"],
  files: readonly string[],
  opts: { maxSymbols: number; maxSitesPerSymbol: number; maxBytes: number },
  requested?: readonly { file: string; symbol: string }[],
): CallerEvidence | undefined {
  const wanted = new Set(files);
  const requestedKeys =
    requested && new Set(requested.map(({ file, symbol }) => JSON.stringify([file, symbol])));
  const matching = symbols.filter(
    (symbol) =>
      wanted.has(symbol.file) &&
      (!requestedKeys || requestedKeys.has(JSON.stringify([symbol.file, symbol.symbol]))),
  );
  const selected = matching.slice(0, opts.maxSymbols);
  if (!selected.length) return undefined;
  let bytes = 0;
  let partial = selected.length < matching.length;
  const bounded = selected.map((symbol) => {
    const sites = [];
    for (const site of symbol.sites) {
      if (sites.length >= opts.maxSitesPerSymbol || bytes + Buffer.byteLength(site.excerpt) > opts.maxBytes) {
        partial = true;
        break;
      }
      bytes += Buffer.byteLength(site.excerpt);
      sites.push(site);
    }
    return { ...symbol, sites, truncated: symbol.truncated || sites.length < symbol.sites.length };
  });
  return {
    status: partial || bounded.some((symbol) => symbol.truncated || symbol.missing) ? "partial" : "ok",
    symbols: bounded,
  };
}

function impactCallerEvidence(
  result: unknown,
  candidate: NormalizedSymbol,
): CallerEvidence["symbols"][number] {
  const depthOne = numberRecord(impactData(result).byDepth)?.["1"];
  const direct = numberAt(impactData(result), ["summary", "direct"]);
  const sites = Array.isArray(depthOne)
    ? depthOne.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const data = item as { filePath?: unknown; line?: unknown; excerpt?: unknown };
        const file = typeof data.filePath === "string" ? data.filePath : undefined;
        const line = typeof data.line === "number" ? data.line : undefined;
        return file &&
          isRepoRelativePath(file) &&
          line !== undefined &&
          Number.isSafeInteger(line) &&
          line > 0 &&
          typeof data.excerpt === "string"
          ? [{ file, line, excerpt: data.excerpt }]
          : [];
      })
    : [];
  const truncated =
    Array.isArray(depthOne) &&
    (!isSafeCount(direct) || sites.length !== depthOne.length || sites.length !== direct);
  return {
    file: candidate.file,
    symbol: candidate.name,
    sites,
    truncated,
    missing: sites.length === 0,
    ...(sites.length === 0
      ? { note: "depth-1 caller locations unavailable" }
      : truncated
        ? { note: "depth-1 caller locations incomplete" }
        : {}),
  };
}

function numberRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export class GitNexusContextProvider implements ContextProvider {
  readonly name = "gitnexus";
  private readonly callerEvidenceCache = new Map<string, ImpactCallerEvidence>();
  private readonly fallback = new GitContextProvider();
  constructor(
    private readonly opts: {
      launcher?: string;
      timeoutMs?: number;
      maxOutputBytes?: number;
      escalateFanIn?: number;
      prSnapshot?: GitNexusSnapshotPreparation;
      signal?: AbortSignal;
    } = {},
  ) {}

  toolHints(): string {
    return "GitNexus provider hints: cheapest first: lean-ctx signatures, lines:N-M, and search each cost 1 weighted read unit; full-file reads cost 3. Use GitNexus impact/routes/tool maps/shape checks only for reviewed diff questions and keep MCP calls read-only and bounded.";
  }

  linkedConsumers(input: ReviewInput, linked: readonly string[], signal?: AbortSignal) {
    return linkedConsumers(input, linked, signal);
  }

  async callerEvidence(
    input: ReviewInput,
    files: readonly string[],
    opts: { maxSymbols: number; maxSitesPerSymbol: number; maxBytes: number; signal?: AbortSignal },
  ): Promise<CallerEvidence> {
    const signal = opts.signal ?? this.opts.signal;
    signal?.throwIfAborted();
    const callerOptions = { ...opts, ...(signal ? { signal } : {}) };
    const snapshot = this.opts.prSnapshot;
    if (snapshot && (snapshot.status !== "ready" || !snapshot.binding.isUsable()))
      return this.fallback.callerEvidence(input, files, callerOptions);
    const requested = (
      input as ReviewInput & {
        caller_symbols?: readonly { file: string; symbol: string }[];
      }
    ).caller_symbols;
    const cached = this.callerEvidenceCache.get(callerEvidenceKey(input));
    if (cached && !cached.discoveryExact) {
      // Exact impact for one symbol cannot establish coverage of changed exports.
      // Reconcile against git/hunk evidence before filtering the requested symbols.
      const fallback = await this.fallback.callerEvidence(input, files, callerOptions);
      const symbols = cached.symbols.map((symbol) => {
        if (!symbol.missing) return symbol;
        const replacement = fallback.symbols.find(
          (item) => item.file === symbol.file && item.symbol === symbol.symbol,
        );
        return replacement?.sites.length
          ? { ...replacement, note: "GitNexus locations unavailable; git fallback" }
          : symbol;
      });
      for (const symbol of fallback.symbols) {
        if (!symbols.some((item) => item.file === symbol.file && item.symbol === symbol.symbol))
          symbols.push(symbol);
      }
      return (
        boundedCallerEvidence(
          symbols.map((symbol) => ({ ...symbol, truncated: true })),
          files,
          opts,
          requested?.length ? requested : undefined,
        ) ?? {
          status: "partial",
          symbols: fallback.symbols.map((symbol) => ({ ...symbol, truncated: true })),
        }
      );
    }
    const bounded =
      cached?.kind === "locations"
        ? boundedCallerEvidence(cached.symbols, files, opts, requested?.length ? requested : undefined)
        : undefined;
    const incomplete =
      (input as ReviewInput & { caller_symbols_complete?: boolean }).caller_symbols_complete === false ||
      hasUnaccountedGitNexusHunkRows(input.hunks, files);
    const evidence =
      incomplete && bounded
        ? {
            status: "partial" as const,
            symbols: bounded.symbols.map((symbol) => ({ ...symbol, truncated: true })),
          }
        : bounded;
    if (!evidence?.symbols.some((symbol) => symbol.missing))
      return evidence ?? this.fallback.callerEvidence(input, files, callerOptions);
    const fallback = await this.fallback.callerEvidence(input, files, callerOptions);
    return {
      status: "partial",
      symbols: evidence.symbols.map((symbol) => {
        if (!symbol.missing) return incomplete ? { ...symbol, truncated: true } : symbol;
        const replacement = fallback.symbols.find(
          (item) => item.file === symbol.file && item.symbol === symbol.symbol,
        );
        return replacement?.sites.length
          ? { ...replacement, truncated: true, note: "GitNexus locations unavailable; git fallback" }
          : symbol;
      }),
    };
  }

  async riskReport(input: ReviewInput): Promise<RiskReport> {
    this.callerEvidenceCache.clear();
    if (input.changed_files.length === 0) return { status: "ok", entries: [], summary: "0 changed symbols" };
    if (this.opts.prSnapshot !== undefined) return this.snapshotRiskReport(input, this.opts.prSnapshot);
    const launcher = this.opts.launcher ?? join(input.repo, ".gitnexus", "run.cjs");
    if (!existsSync(launcher)) return unavailable("GitNexus launcher missing");
    if (!isAbsolute(input.repo)) return unavailable("GitNexus repo must be absolute");
    if (!isAbsolute(input.cwd)) return unavailable("GitNexus worktree must be absolute");
    try {
      const result = await withMcpSession(
        {
          argv: ["node", launcher, "mcp"],
          cwd: input.repo,
          timeoutMs: this.opts.timeoutMs ?? 60_000,
          maxOutputBytes: this.opts.maxOutputBytes ?? MAX_OUTPUT,
        },
        async (call, remaining) => {
          const worktree = await worktreeProvenance(
            input,
            Math.min(this.opts.timeoutMs ?? 60_000, remaining()),
          );
          const repos = await listRepositories(call);
          const changes = await call("detect_changes", detectArgs(input));
          const discovery = mapDetectChanges(
            changes,
            input,
            worktree.exact
              ? repositoryProvenance(repos, input.repo, input.head_sha, "review head")
              : worktree,
          );
          return enrichDiscovery(
            discovery,
            call,
            remaining,
            input.repo,
            this.opts.escalateFanIn ?? 5,
            (callers) => this.callerEvidenceCache.set(callerEvidenceKey(input), callers),
          );
        },
      );
      return result;
    } catch (error) {
      return unavailable(`GitNexus unavailable: ${message(error)}`);
    }
  }

  private async snapshotRiskReport(
    input: ReviewInput,
    preparation: GitNexusSnapshotPreparation,
  ): Promise<RiskReport> {
    if (preparation.status === "not-applicable")
      return { status: "ok", entries: [], summary: "no graph-applicable files", notes: [preparation.reason] };
    if (preparation.status === "unavailable")
      return unavailable(`GitNexus snapshot ${preparation.code}: ${preparation.detail}`);
    const { binding } = preparation;
    if (!binding.isUsable()) return unavailable("GitNexus snapshot invalid or disposed");
    if (binding.identity.sourceRepo !== input.repo || binding.identity.headSha !== input.head_sha)
      return unavailable("GitNexus snapshot review identity mismatch");
    const coverage = new Map(binding.coverage.map((item) => [item.file, item]));
    const sourceFiles = input.changed_files.filter((file) => coverage.get(file)?.applicability !== "outside");
    if (!sourceFiles.length)
      return {
        status: "ok",
        entries: [],
        summary: "no graph-applicable files",
        notes: ["GitNexus coverage: all changed paths outside graph contract"],
      };
    const missing = sourceFiles.filter(
      (file) =>
        coverage.get(file)?.eligibility !== "eligible" ||
        binding.ingestion.status !== "known" ||
        !binding.ingestion.files.includes(file),
    );
    try {
      return await binding.withSession(
        async (call, remaining) => {
          const discovery = mapDetectChanges(
            await call("detect_changes", {}),
            { ...input, changed_files: sourceFiles },
            { exact: true, reason: "" },
          );
          if (missing.length) {
            discovery.exact = false;
            discovery.notes.push(`GitNexus ingestion incomplete/unknown: ${listed(missing)}`);
          }
          const routed: McpCall = (name, args) => {
            if (name !== "impact" && name !== "context" && name !== "detect_changes")
              throw new Error("unsupported snapshot query");
            const { repo: _repo, ...rest } = args;
            return call(name, rest);
          };
          return enrichDiscovery(
            discovery,
            routed,
            remaining,
            input.repo,
            this.opts.escalateFanIn ?? 5,
            (callers) => this.callerEvidenceCache.set(callerEvidenceKey(input), callers),
            true,
          );
        },
        {
          ...(this.opts.signal ? { signal: this.opts.signal } : {}),
          timeoutMs: this.opts.timeoutMs ?? 60_000,
          maxOutputBytes: this.opts.maxOutputBytes ?? MAX_OUTPUT,
        },
      );
    } catch (error) {
      this.callerEvidenceCache.clear();
      return unavailable(`GitNexus snapshot unavailable: ${message(error)}`);
    }
  }

  async excerpt(cwd: string, file: string, line: number, radius = 3): Promise<string> {
    if (!validPath(file) || !Number.isInteger(line) || line < 1 || line > 1_000_000)
      throw new Error(`invalid path/location: ${file}`);
    if (!Number.isInteger(radius) || radius < 0 || radius > 100) throw new Error("invalid excerpt radius");
    const root = await realpath(cwd);
    const target = await realpath(join(root, file));
    const contained = relative(root, target);
    if (!contained || contained === ".." || contained.startsWith("../"))
      throw new Error(`path escapes cwd: ${file}`);
    const bytes = new Uint8Array(
      await Bun.file(target)
        .slice(0, PROVIDER_READ_CAP_BYTES + 1)
        .arrayBuffer(),
    );
    const truncated = bytes.length > PROVIDER_READ_CAP_BYTES;
    const text = decodeBounded(bytes.subarray(0, PROVIDER_READ_CAP_BYTES));
    const start = Math.max(1, line - radius);
    const excerpt = text
      .split(/\r?\n/)
      .slice(start - 1, line + radius)
      .map((value, i) => `${start + i}: ${value}`)
      .join("\n");
    return truncated
      ? boundProviderText(`${excerpt}${providerTruncationNote(PROVIDER_READ_CAP_BYTES)}`)
      : excerpt;
  }

  async check(cwd: string): Promise<{ ok: boolean; detail: string }> {
    if (!isAbsolute(cwd)) return { ok: false, detail: "GitNexus repo must be absolute" };
    let repo: string;
    try {
      repo = await realpath(cwd);
    } catch {
      return { ok: false, detail: "GitNexus repo realpath unavailable" };
    }
    const launcher = this.opts.launcher ?? join(repo, ".gitnexus", "run.cjs");
    if (!existsSync(launcher)) return { ok: false, detail: "GitNexus launcher missing" };
    const head = await gitHead(repo, this.opts.timeoutMs ?? 60_000);
    if (!head) return { ok: false, detail: "GitNexus repo HEAD unavailable" };
    try {
      const repos = await withMcpSession(
        {
          argv: ["node", launcher, "mcp"],
          cwd: repo,
          timeoutMs: this.opts.timeoutMs ?? 60_000,
          maxOutputBytes: this.opts.maxOutputBytes ?? MAX_OUTPUT,
        },
        (call) => listRepositories(call),
      );
      const provenance = repositoryProvenance(repos, repo, head);
      return provenance.exact
        ? { ok: true, detail: "GitNexus index matches repo HEAD" }
        : { ok: false, detail: provenance.reason };
    } catch (error) {
      return { ok: false, detail: `GitNexus unavailable: ${bounded(message(error))}` };
    }
  }
}

export type McpCall = (name: string, args: Record<string, unknown>) => Promise<unknown>;
type McpSessionOptions = {
  argv: string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  groupProbe?: (target: number) => void;
  cleanupObserver?: (detail: string) => void;
};
// biome-ignore format: protocol state machine preserves transport sequencing
export async function withMcpSession<T>(
  opts: McpSessionOptions,
  work: (call: McpCall, remaining: () => number) => Promise<T>,
): Promise<T> {
  const grouped = process.platform !== "win32";
  const proc = Bun.spawn(opts.argv, {
    cwd: opts.cwd,
    detached: grouped,
    env: cleanProcessEnv(Bun.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const group = grouped && safePid(proc.pid) ? -proc.pid : undefined;
  const stdout: Buffer[] = [];
  const deadlineAt = Date.now() + opts.timeoutMs;
  // biome-ignore lint/style/useSingleVarDeclarator: shared session state
  let bytes = 0, failure: Error | undefined, cleanupError: Error | undefined, cleanupIncomplete = false, closed = false, active = false, nextId = 2;
  let leaderReaped = false;
  const fail = (error: unknown) => {
    if (!failure) failure = error instanceof Error ? error : new Error(String(error));
    return failure;
  };
  const observeCleanup = (
    phase: string,
    operation: string,
    signal: "SIGTERM" | "SIGKILL" | undefined,
    target: number | undefined,
    error: unknown,
  ) => {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    const detail = `MCP cleanup phase=${phase} operation=${operation} signal=${signal ?? "none"} pid=${proc.pid} pgid=${group ? -group : "none"} target=${target ?? "none"} code=${code} elapsed_ms=${Date.now() - deadlineAt + opts.timeoutMs} leader_reaped=${leaderReaped}`;
    try { opts.cleanupObserver?.(detail); } catch {}
    cleanupError ??= new Error(detail, { cause: error });
  };
  const signal = (phase: string, signal: "SIGTERM" | "SIGKILL") => {
    const target = group ?? (safePid(proc.pid) ? proc.pid : undefined);
    if (!target) return observeCleanup(phase, "signal", signal, target, new Error("MCP process unavailable"));
    try {
      process.kill(target, signal);
    } catch (error) {
      if (!isGone(error)) observeCleanup(phase, "signal", signal, target, error);
    }
  };
  let rejectDeadline!: (error: Error) => void;
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  const timer = setTimeout(() => {
    const error = fail(new Error("MCP deadline exceeded"));
    closed = true;
    signal("deadline", "SIGTERM");
    rejectDeadline(error);
  }, opts.timeoutMs);
  const remaining = () => Math.max(0, deadlineAt - Date.now());
  const bounded = async (promise: Promise<unknown>, ms = 250) =>
    Promise.race([promise.then(() => true, () => false), sleep(ms).then(() => false)]);
  const groupGone = async (phase: string, ms = 250) => {
    if (!group) return true;
    const until = Date.now() + ms;
    while (true) {
      try {
        (opts.groupProbe ?? ((target) => process.kill(target, 0)))(group);
      } catch (error) {
        if (isGone(error)) return true;
        observeCleanup(phase, "probe", undefined, group, error);
      }
      if (Date.now() >= until) return false;
      await sleep(Math.min(10, until - Date.now()));
    }
  };
  const stdoutReader = proc.stdout.getReader();
  const stderrReader = proc.stderr.getReader();
  const read = async (reader: typeof stdoutReader, keep: boolean) => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        const buffer = Buffer.from(value);
        bytes += buffer.length;
        if (bytes > opts.maxOutputBytes) {
          fail(new Error("process output exceeded limit"));
          signal("output-limit", "SIGKILL");
          return;
        }
        if (keep) stdout.push(buffer);
      }
    } catch (error) {
      fail(error);
    } finally {
      reader.releaseLock();
    }
  };
  const readers = Promise.all([read(stdoutReader, true), read(stderrReader, false)]);
  let exited = false;
  let exitCode: number | undefined;
  const exit = proc.exited.then(
    (code) => {
      exited = true;
      exitCode = code;
    },
    () => { exited = true; },
  );
  const waitFor = async (id: number, initialize = false, start = 0): Promise<unknown> => {
    while (true) {
      if (failure) throw failure;
      if (remaining() <= 0) throw fail(new Error("MCP deadline exceeded"));
      const response = responseFor(Buffer.concat(stdout).subarray(start), id);
      if (response) return validateResponse(response, id, initialize);
      if (exited) {
        await bounded(readers, Math.min(50, remaining()));
        const drained = responseFor(Buffer.concat(stdout).subarray(start), id);
        if (drained) return validateResponse(drained, id, initialize);
        throw fail(new Error(`MCP child exited before response (exit code ${exitCode ?? "unknown"})`));
      }
      await Promise.race([sleep(Math.min(10, remaining())), exit]);
    }
  };
  const send = async (id: number, message: unknown, initialize = false): Promise<unknown> => {
    if (closed) throw new Error("MCP session closed");
    if (active) throw new Error("MCP calls must not overlap");
    active = true;
    try {
      const response = waitFor(id, initialize, Buffer.concat(stdout).length);
      proc.stdin.write(frame(message));
      return await Promise.race([response, deadline]);
    } finally { active = false; }
  };
  let operationError: unknown;
  let value: T | undefined;
  let callback: Promise<T> | undefined;
  try {
    await send(1, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "revu", version: "0" } } }, true);
    proc.stdin.write(frame({ jsonrpc: "2.0", method: "notifications/initialized" }));
    callback = work(async (name, args) => {
      const id = nextId++;
      return send(id, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    }, remaining);
    void callback.catch(() => undefined);
    value = await Promise.race([callback, deadline]);
  } catch (error) {
    operationError = error;
  } finally {
    clearTimeout(timer);
    closed = true;
    if (callback) void bounded(callback);
    try { proc.stdin.end(); } catch {}
    signal("term", "SIGTERM");
    leaderReaped = await bounded(exit);
    let groupAbsent = await groupGone("term-grace");
    if (group && !groupAbsent) {
      signal("kill", "SIGKILL");
      groupAbsent = await groupGone("kill-grace");
    }
    if (!leaderReaped && !group) signal("kill", "SIGKILL");
    leaderReaped ||= await bounded(exit);
    const readersCancelled = await Promise.all([bounded(stdoutReader.cancel()), bounded(stderrReader.cancel())]);
    const readersSettled = await bounded(readers);
    const readersCleaned = readersCancelled.every(Boolean) || readersSettled;
    if (!groupAbsent || !leaderReaped || !readersCleaned) {
      cleanupIncomplete = true;
      cleanupError ??= new Error("MCP cleanup incomplete");
    }
  }
  if (operationError) throw operationError;
  if (failure) throw failure;
  if (cleanupIncomplete && cleanupError) throw cleanupError;
  return value as T;
}

function frame(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}
function responseFor(bytes: Buffer, id: number): Record<string, unknown> | undefined {
  return messages(bytes).find((message) => message.id === id);
}
function validateResponse(message: Record<string, unknown>, id: number, initialize: boolean): unknown {
  if (message.jsonrpc !== "2.0" || message.id !== id) throw new Error("MCP response envelope malformed");
  const result = Object.hasOwn(message, "result");
  const error = Object.hasOwn(message, "error");
  if (result === error) throw new Error("MCP response envelope malformed");
  if (error) throw new Error(`MCP error: ${bounded(JSON.stringify(message.error))}`);
  if (initialize && (!message.result || typeof message.result !== "object"))
    throw new Error("MCP initialize result malformed");
  if (
    message.result &&
    typeof message.result === "object" &&
    (message.result as { isError?: unknown }).isError === true
  )
    throw new Error("MCP outer response isError");
  return message.result;
}
function messages(bytes: Buffer): Record<string, unknown>[] {
  if (bytes.includes("Content-Length:")) return parseFrames(bytes);
  const output: Record<string, unknown>[] = [];
  for (const line of bytes.toString("utf8").split(/\r?\n/))
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) output.push(value);
    } catch {}
  return output;
}
function parseFrames(bytes: Buffer): Record<string, unknown>[] {
  const output: Record<string, unknown>[] = [];
  const separator = Buffer.from("\r\n\r\n");
  let index = 0;
  while (index < bytes.length) {
    const prefix = bytes.indexOf("Content-Length:", index);
    if (prefix < 0) break;
    const header = bytes.indexOf(separator, prefix);
    if (header < 0) break;
    const length = /Content-Length: (\d+)/i.exec(bytes.subarray(prefix, header).toString("ascii"));
    if (!length?.[1]) throw new Error("malformed MCP content length");
    const start = header + separator.length;
    const end = start + Number(length[1]);
    if (end > bytes.length) break;
    const value = JSON.parse(bytes.subarray(start, end).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("MCP response envelope malformed");
    output.push(value);
    index = end;
  }
  return output;
}

function safePid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid;
}
function isGone(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ESRCH";
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
function cleanProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return sanitizedGitEnv(env);
}

function detectArgs(input: ReviewInput): Record<string, string> {
  return input.mode === "staged"
    ? { scope: "staged" }
    : { scope: "compare", base_ref: input.base_sha, repo: input.repo, worktree: input.cwd };
}

const LIST_REPOS_PAGE_LIMIT = 200;
const MAX_LIST_REPOS_PAGES = 16;
async function listRepositories(call: McpCall): Promise<unknown> {
  const repositories: { path: string; lastCommit?: string | undefined }[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_LIST_REPOS_PAGES; page++) {
    const result = await call("list_repos", { limit: LIST_REPOS_PAGE_LIMIT, offset });
    const parsed = reposSchema.safeParse(JSON.parse(jsonPrefix(extractText(result))));
    if (!parsed.success) throw new Error("GitNexus repository inventory malformed");
    repositories.push(...parsed.data.repositories);
    const pagination = parsed.data.pagination;
    if (!pagination)
      return {
        content: [{ type: "text", text: JSON.stringify({ repositories, pagination: { hasMore: false } }) }],
      };
    if (typeof pagination.hasMore !== "boolean") throw new Error("GitNexus repository inventory malformed");
    if (!pagination.hasMore)
      return {
        content: [{ type: "text", text: JSON.stringify({ repositories, pagination: { hasMore: false } }) }],
      };
    const nextOffset = pagination.nextOffset;
    if (
      typeof nextOffset !== "number" ||
      !Number.isInteger(nextOffset) ||
      nextOffset < 0 ||
      nextOffset <= offset
    )
      throw new Error("GitNexus repository inventory cursor malformed");
    offset = nextOffset;
  }
  throw new Error("GitNexus repository inventory page limit exceeded");
}

function repositoryProvenance(
  result: unknown,
  repo: string,
  head: string,
  headDescription = "repo HEAD",
): { exact: boolean; reason: string } {
  try {
    const parsed = reposSchema.safeParse(JSON.parse(jsonPrefix(extractText(result))));
    if (!parsed.success) return { exact: false, reason: "GitNexus repository inventory malformed" };
    if (parsed.data.pagination?.hasMore)
      return { exact: false, reason: "GitNexus repository inventory incomplete" };
    const repositories = parsed.data.repositories.filter((item) => item.path === repo);
    if (repositories.length !== 1)
      return {
        exact: false,
        reason: repositories.length
          ? "GitNexus repository registration ambiguous"
          : "GitNexus repository is not registered",
      };
    if (repositories[0]?.lastCommit !== head)
      return { exact: false, reason: `GitNexus index does not match ${headDescription}` };
    return { exact: true, reason: "" };
  } catch {
    return { exact: false, reason: "GitNexus repository inventory malformed" };
  }
}

async function worktreeProvenance(
  input: ReviewInput,
  timeoutMs: number,
): Promise<{ exact: boolean; reason: string }> {
  const head = await gitHead(input.cwd, timeoutMs);
  if (!head) return { exact: false, reason: "GitNexus worktree HEAD unavailable" };
  return head === input.head_sha
    ? { exact: true, reason: "" }
    : { exact: false, reason: "GitNexus worktree HEAD does not match review head" };
}
async function gitHead(cwd: string, timeoutMs: number): Promise<string | undefined> {
  const result = await runProcess(["git", "-C", cwd, "rev-parse", "HEAD"], {
    cwd,
    env: cleanProcessEnv(Bun.env),
    timeoutMs: Math.min(timeoutMs, 5_000),
    maxBytes: 128,
  });
  return !result.timedOut && result.exitCode === 0 ? result.stdout.trim() : undefined;
}

export function decodeBounded(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {}
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  try {
    for (const byte of bytes) chunks.push(decoder.decode(Uint8Array.of(byte), { stream: true }));
    chunks.push(decoder.decode());
  } catch {}
  return chunks.join("");
}

type NormalizedSymbol = { uid?: string; file: string; name: string; kind: string; line?: number };
type Discovery = {
  candidates: NormalizedSymbol[];
  notes: string[];
  trusted: boolean;
  exact: boolean;
};

function mapDetectChanges(
  result: unknown,
  input: ReviewInput,
  provenance: { exact: boolean; reason: string },
): Discovery {
  const text = extractText(result);
  const parsed = detectSchema.safeParse(JSON.parse(jsonPrefix(text)));
  if (!parsed.success) throw new Error("GitNexus detect_changes envelope malformed");
  const data = parsed.data;
  if (data.isError === true || typeof data.error === "string")
    throw new Error(String(data.error ?? "GitNexus detect_changes error"));
  const symbols = data.changed_symbols ?? data.changedSymbols ?? data.symbols;
  if (!symbols) throw new Error("GitNexus detect_changes missing changed_symbols");

  const scope = new Set(input.changed_files.map(normalizePath).filter(isRepoRelativePath));
  const normalized = symbols.map(normalizeSymbol);
  const malformed = normalized.filter((item): item is undefined => item === undefined).length;
  const recognized = normalized.filter((item): item is NormalizedSymbol => item !== undefined);
  const inScope = recognized.filter((item) => scope.has(item.file));
  const ignored = recognized.length - inScope.length;
  const unique = dedupe(inScope);
  const omitted = Math.max(0, unique.length - 32);
  const candidates = unique.slice(0, 32);
  const covered = new Set(inScope.map((item) => item.file));
  const uncovered = [...scope].filter((file) => !covered.has(file));
  const exact =
    provenance.exact &&
    data.partial !== true &&
    data.truncated !== true &&
    malformed === 0 &&
    ignored === 0 &&
    omitted === 0 &&
    uncovered.length === 0;
  const notes: string[] = [];
  if (!provenance.exact) notes.push(provenance.reason);
  if (data.partial === true) notes.push("GitNexus result partial");
  if (data.truncated === true) notes.push("GitNexus result truncated");
  notes.push(
    `GitNexus discovery: discovered=${symbols.length} attempted=${candidates.length} omitted=${omitted} ignored-out-of-scope=${ignored} malformed=${malformed}`,
  );
  notes.push(`GitNexus coverage: covered=${listed(covered)} uncovered=${listed(uncovered)}`);
  return {
    candidates,
    notes,
    trusted: provenance.exact,
    exact,
  };
}

async function enrichDiscovery(
  discovery: Discovery,
  call: McpCall,
  remaining: () => number,
  repo: string,
  escalateFanIn: number,
  remember?: (callers: ImpactCallerEvidence) => void,
  graphCompletenessOnly = false,
): Promise<RiskReport> {
  if (!discovery.trusted) {
    remember?.({
      kind: "locations",
      discoveryExact: discovery.exact,
      symbols: discovery.candidates.map((candidate) => ({
        file: candidate.file,
        symbol: candidate.name,
        sites: [],
        truncated: true,
        missing: true,
        note: "impact unavailable",
      })),
    });
    return {
      status: "partial",
      notes: [
        ...discovery.notes,
        `GitNexus impact: attempted=0 completed=0 degraded=${discovery.candidates.length}`,
      ],
      entries: discovery.candidates.map((candidate) => ({
        file: candidate.file,
        symbol: candidate.name,
        fan_in: -1,
        flows: [],
        has_test: "unknown",
        priority: "medium",
      })),
      summary: `${discovery.candidates.length} changed symbols`,
    };
  }
  let attempted = 0;
  let completed = 0;
  let degraded = 0;
  let skipped = 0;
  const entries: RiskEntry[] = [];
  const callers: CallerEvidence["symbols"] = [];
  for (const candidate of discovery.candidates) {
    const deadlineSkipped = skipped > 0 || remaining() < IMPACT_DEADLINE_MARGIN_MS;
    if (deadlineSkipped) skipped++;
    if (!deadlineSkipped) {
      attempted++;
      const response = await call("impact", impactArgs(candidate, repo));
      try {
        const impact = mapImpact(response, candidate, escalateFanIn);
        entries.push(impact.entry);
        const caller = impact.exact
          ? impactCallerEvidence(response, candidate)
          : {
              file: candidate.file,
              symbol: candidate.name,
              sites: [],
              truncated: true,
              missing: true,
              note: "impact inexact",
            };
        callers.push(caller);
        if (impact.exact && (graphCompletenessOnly || !caller.truncated)) completed++;
        else degraded++;
        continue;
      } catch {
        // Malformed impact evidence degrades only this candidate.
      }
    }
    entries.push({
      file: candidate.file,
      symbol: candidate.name,
      fan_in: -1,
      flows: [],
      has_test: "unknown",
      priority: "medium",
    });
    callers.push({
      file: candidate.file,
      symbol: candidate.name,
      sites: [],
      truncated: true,
      missing: true,
      note: deadlineSkipped ? "impact skipped: session deadline" : "impact unavailable",
    });
    degraded++;
  }
  const notes = [
    ...discovery.notes,
    `GitNexus impact: attempted=${attempted} completed=${completed} degraded=${degraded}`,
    ...(skipped ? [`GitNexus impact: skipped=${skipped} (session deadline)`] : []),
  ];
  remember?.({ kind: "locations", discoveryExact: discovery.exact, symbols: callers });
  return {
    status: discovery.exact && degraded === 0 ? "ok" : "partial",
    notes,
    entries,
    summary: `${entries.length} changed symbols`,
  };
}

function impactArgs(candidate: NormalizedSymbol, repo: string): Record<string, unknown> {
  return {
    ...(candidate.uid
      ? { target_uid: candidate.uid }
      : { target: candidate.name, file_path: candidate.file, kind: candidate.kind, line: candidate.line }),
    direction: "upstream",
    mode: "callgraph",
    relationTypes: ["CALLS"],
    includeTests: false,
    maxDepth: 3,
    limit: 100,
    repo,
  };
}

function mapImpact(
  result: unknown,
  candidate: NormalizedSymbol,
  escalateFanIn: number,
): { exact: boolean; entry: RiskEntry } {
  const data = impactData(result);
  const target = data.target;
  const match = Boolean(
    target &&
      typeof target === "object" &&
      (candidate.uid
        ? (target as { id?: unknown }).id === candidate.uid
        : (target as { name?: unknown }).name === candidate.name &&
          (target as { filePath?: unknown }).filePath === candidate.file &&
          (target as { type?: unknown }).type === candidate.kind),
  );
  const risk = typeof data.risk === "string" ? data.risk : "UNKNOWN";
  const direct = numberAt(data, ["summary", "direct"]);
  const depthOne = numberAt(data, ["byDepthCounts", "1"]);
  const directExact = isSafeCount(direct) && isSafeCount(depthOne) && direct === depthOne;
  const flows = processFlows(data.affected_processes);
  const exact =
    match &&
    data.epistemic === "exact" &&
    data.partial !== true &&
    data.truncated !== true &&
    risk !== "UNKNOWN" &&
    directExact &&
    flows.exact;
  const fan_in = exact ? direct : -1;
  const high =
    exact && (risk === "HIGH" || risk === "CRITICAL" || fan_in >= escalateFanIn || flows.values.length >= 3);
  return {
    exact,
    entry: {
      file: candidate.file,
      symbol: candidate.name,
      fan_in,
      flows: flows.values,
      has_test: "unknown" as const,
      priority: high ? "high" : exact && risk === "LOW" ? "low" : "medium",
    },
  };
}

function impactData(result: unknown): Record<string, unknown> {
  return JSON.parse(jsonPrefix(extractText(result))) as Record<string, unknown>;
}

function numberAt(value: unknown, path: string[]): number | undefined {
  let current: unknown = value;
  for (const key of path)
    current = current && typeof current === "object" ? (current as Record<string, unknown>)[key] : undefined;
  return typeof current === "number" ? current : undefined;
}
function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function processFlows(value: unknown): { values: string[]; exact: boolean } {
  if (!Array.isArray(value)) return { values: [], exact: false };
  const seen = new Set<string>();
  const values: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return { values, exact: false };
    const data = item as { id?: unknown; label?: unknown; name?: unknown };
    const flow =
      typeof data.label === "string" ? data.label : typeof data.name === "string" ? data.name : undefined;
    const key = typeof data.id === "string" ? `id:${data.id}` : flow ? `name:${flow}` : undefined;
    if (!flow || !key) return { values, exact: false };
    if (!seen.has(key)) {
      seen.add(key);
      values.push(flow);
    }
  }
  return { values, exact: true };
}

function normalizeSymbol(item: z.infer<typeof symbolSchema>): NormalizedSymbol | undefined {
  const file = normalizePath(
    typeof item.file === "string" ? item.file : typeof item.filePath === "string" ? item.filePath : "",
  );
  const name = typeof item.name === "string" ? item.name : typeof item.symbol === "string" ? item.symbol : "";
  const kind = typeof item.kind === "string" ? item.kind : typeof item.type === "string" ? item.type : "";
  const line = typeof item.line === "number" ? item.line : locationLine(item.location);
  const uid = typeof item.uid === "string" ? item.uid : typeof item.id === "string" ? item.id : undefined;
  const validLine = typeof line === "number" && Number.isInteger(line) && line >= 1;
  if (!isRepoRelativePath(file) || !name || !kind || (!uid && !validLine)) return undefined;
  const symbol: NormalizedSymbol = { file, name, kind };
  if (uid) symbol.uid = uid;
  if (validLine) symbol.line = line;
  return symbol;
}

function locationLine(value: unknown): unknown {
  return value && typeof value === "object" ? (value as { line?: unknown }).line : undefined;
}

function dedupe(symbols: NormalizedSymbol[]): NormalizedSymbol[] {
  const sorted = [...symbols].sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      (a.line ?? -1) - (b.line ?? -1) ||
      (a.uid ?? a.name).localeCompare(b.uid ?? b.name),
  );
  const seen = new Set<string>();
  return sorted.filter((item) => {
    const key = item.uid ?? `${item.file}\u0000${item.kind}\u0000${item.name}\u0000${item.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function listed(values: Iterable<string>): string {
  return [...values].sort().slice(0, 32).join(",") || "none";
}

function extractText(result: unknown): string {
  if (!result || typeof result !== "object") throw new Error("malformed MCP result");
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) throw new Error("malformed MCP content");
  const texts = content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? (part as { text?: unknown }).text
        : undefined,
    )
    .filter((v): v is string => typeof v === "string");
  if (texts.length !== 1) throw new Error("expected one MCP text content");
  return boundProviderText(texts[0] ?? "");
}

export { jsonPrefix } from "./gitnexus-response.ts";

function validPath(value: string): boolean {
  return value.length > 0 && !value.startsWith("/") && !value.split(/[\/]+/).includes("..");
}
function unavailable(note: string): RiskReport {
  return { status: "unavailable", notes: [note], entries: [], summary: "GitNexus unavailable" };
}
function bounded(value: string): string {
  return boundProviderText(value, 800);
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
