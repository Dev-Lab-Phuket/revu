import { isRepoRelativePath } from "../path.ts";
import { type ProcessResult, runProcess } from "../runner/process.ts";
import type { ReviewInput } from "../types.ts";

export const LINKED_MAX_REPOS = 8;
export const LINKED_MAX_SYMBOLS = 25;
export const LINKED_MAX_CONSUMERS_PER_REPO = 20;
export const LINKED_MAX_CONSUMERS = 60;
export const LINKED_MAX_DIAGNOSTICS = 10;
export const LINKED_MAX_MATCHES_PER_SYMBOL = 5;
export const LINKED_RENDER_MAX_BYTES = 8_000;
export const LINKED_SEARCH_MAX_BYTES = 256_000;
export const LINKED_TIMEOUT_MS = 5_000;

export type LinkedStatus = "ok" | "partial" | "unavailable" | "skipped";
export interface LinkedProvenance {
  repo: string;
  branch: string;
  commit: string;
  index: "git-text";
  dirty: boolean;
}
export interface LinkedConsumer {
  repo: string;
  symbol: string;
  file: string;
  line: number;
}
export interface LinkedEvidence {
  status: LinkedStatus;
  exact: false;
  symbols: string[];
  consumers: LinkedConsumer[];
  provenance: LinkedProvenance[];
  diagnostics: string[];
  truncated: boolean;
}
export type LinkedCommandRunner = (
  cwd: string,
  argv: string[],
  signal?: AbortSignal,
) => Promise<ProcessResult>;
export interface LinkedTargets {
  symbols: string[];
  diagnostics: string[];
  truncated: boolean;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const SCHEMA_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SCHEMA_STOPWORDS = new Set([
  "data",
  "item",
  "items",
  "value",
  "values",
  "name",
  "names",
  "type",
  "types",
  "id",
  "ids",
  "key",
  "keys",
  "user",
  "users",
  "event",
  "events",
  "log",
  "logs",
  "test",
  "tests",
  "temp",
  "tmp",
  "main",
  "index",
  "config",
  "status",
  "state",
  "count",
  "total",
  "node",
  "edge",
  "meta",
  "info",
  "list",
  "table",
  "schema",
  "record",
  "records",
  "credential",
  "credentials",
  "password",
  "secret",
  "token",
]);
const EXPORT =
  /^[ +\-]\s*export\s+(?:(?:declare|default)\s+)?(?:(?:async|abstract)\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
const EXPORT_LIST = /^[ +\-]\s*export\s+(?:type\s+)?{([^}]+)}/;
const EXPORT_NAMESPACE_ALIAS = /^[ +\-]\s*export\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\b/;
const EXPORT_GLOBAL_NAMESPACE = /^[ +\-]\s*export\s+as\s+namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
const EXPORT_NAMESPACE = /^[ +\-]\s*export\s+(?:declare\s+)?namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
const SQL_DDL =
  /^\s*(?:CREATE|ALTER|DROP)\s+(?:(?:MATERIALIZED\s+)?(?:TABLE|TYPE|VIEW))\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([^\s]+)/i;
const RAILS_DDL =
  /^\s*(?:create_table|drop_table|rename_table|add_column|remove_column)\s*\(?\s*(?::([A-Za-z_][A-Za-z0-9_]*)|[\x22\x27]([A-Za-z_][A-Za-z0-9_]*)[\x22\x27])/;
const GRAPHQL_DDL =
  /^\s*(?:extend\s+)?(?:type|input|interface|enum|union|scalar)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

export function collectLinkedTargets(input: ReviewInput): LinkedTargets {
  const api = new Set<string>();
  const schema = new Set<string>();
  for (const hunk of [...input.hunks].sort(
    (a, b) => a.file.localeCompare(b.file) || a.new_start - b.new_start,
  )) {
    const lowerPath = hunk.file.toLowerCase();
    const sql =
      lowerPath.endsWith(".sql") ||
      hunk.file
        .split("/")
        .some((part) => ["migration", "migrations", "migrate"].includes(part.toLowerCase()));
    const graphql = lowerPath.endsWith(".graphql") || lowerPath.endsWith(".gql");
    for (const line of hunk.text.split("\n")) {
      const declaration = EXPORT.exec(line)?.[1];
      if (declaration && IDENTIFIER.test(declaration)) api.add(declaration);
      for (const namespaceTarget of [
        EXPORT_NAMESPACE_ALIAS.exec(line)?.[1],
        EXPORT_GLOBAL_NAMESPACE.exec(line)?.[1],
        EXPORT_NAMESPACE.exec(line)?.[1],
      ])
        if (namespaceTarget && IDENTIFIER.test(namespaceTarget)) api.add(namespaceTarget);
      const list = EXPORT_LIST.exec(line)?.[1];
      if (list) {
        for (const part of list.split(",")) {
          const words = part.trim().replaceAll("\t", " ").split(" ").filter(Boolean);
          if (words[0]?.toLowerCase() === "type") words.shift();
          const alias = words.findIndex((word) => word.toLowerCase() === "as");
          const name = alias === -1 ? words[0] : words[alias + 1];
          if (name && IDENTIFIER.test(name)) api.add(name);
        }
      }
      const body = " +-".includes(line[0] ?? "") ? line.slice(1) : undefined;
      if (!body) continue;
      if (sql) addSqlTargets(schema, body);
      if (graphql) addSchemaTarget(schema, GRAPHQL_DDL.exec(body)?.[1]);
    }
  }
  const apiTokens = [...api].sort();
  const schemaTokens = [...schema].sort();
  const all = new Set([...apiTokens, ...schemaTokens]);
  const selected = new Set([...apiTokens.slice(0, 13), ...schemaTokens.slice(0, 12)]);
  for (const token of [...apiTokens, ...schemaTokens]) {
    if (selected.size >= LINKED_MAX_SYMBOLS) break;
    selected.add(token);
  }
  const symbols = [...selected].sort();
  if (all.size <= LINKED_MAX_SYMBOLS) return { symbols, diagnostics: [], truncated: false };
  return { symbols, diagnostics: [`symbol cap reached: ${LINKED_MAX_SYMBOLS}`], truncated: true };
}

function addSqlTargets(targets: Set<string>, body: string): void {
  const ddl = SQL_DDL.exec(body)?.[1];
  if (ddl) {
    const name = ddl
      .split(".")
      .at(-1)
      ?.replaceAll('"', "")
      .replaceAll(String.fromCharCode(96), "")
      .replaceAll("[", "")
      .replaceAll("]", "");
    addSchemaTarget(targets, name);
  }
  const rails = RAILS_DDL.exec(body);
  addSchemaTarget(targets, rails?.[1] ?? rails?.[2]);
}
function addSchemaTarget(targets: Set<string>, value: string | undefined): void {
  if (
    value &&
    value.length >= 4 &&
    SCHEMA_IDENTIFIER.test(value) &&
    !SCHEMA_STOPWORDS.has(value.toLowerCase())
  )
    targets.add(value);
}

export async function linkedConsumers(
  input: ReviewInput,
  linked: readonly string[],
  signal?: AbortSignal,
  injectedRunner: LinkedCommandRunner = command,
): Promise<LinkedEvidence> {
  throwIfAborted(signal);
  const targets = collectLinkedTargets(input);
  if (targets.symbols.length === 0)
    return {
      status: "skipped",
      exact: false,
      symbols: [],
      consumers: [],
      provenance: [],
      diagnostics: [],
      truncated: targets.truncated,
    };
  const diagnostics = [...targets.diagnostics];
  let truncated = targets.truncated;
  const repos = linked.slice(0, LINKED_MAX_REPOS);
  if (linked.length > repos.length) {
    diagnostics.push(`repository cap reached: ${LINKED_MAX_REPOS}`);
    truncated = true;
  }
  const consumers: LinkedConsumer[] = [];
  const provenance: LinkedProvenance[] = [];
  let degraded = false;
  for (const repo of repos) {
    throwIfAborted(signal);
    const result = await inspectRepo(repo, targets.symbols, signal, injectedRunner);
    diagnostics.push(...result.diagnostics);
    degraded ||= result.degraded;
    truncated ||= result.truncated;
    if (result.provenance) provenance.push(result.provenance);
    for (const consumer of result.consumers) {
      if (
        consumers.filter((entry) => entry.repo === repo).length >= LINKED_MAX_CONSUMERS_PER_REPO ||
        consumers.length >= LINKED_MAX_CONSUMERS
      ) {
        truncated = true;
        continue;
      }
      consumers.push(consumer);
    }
  }
  consumers.sort(compareConsumer);
  provenance.sort((a, b) => a.repo.localeCompare(b.repo));
  const bounded = boundDiagnostics(diagnostics);
  if (bounded.more) truncated = true;
  const status: LinkedStatus =
    provenance.length === 0
      ? "unavailable"
      : !degraded && !truncated && provenance.length === repos.length
        ? "ok"
        : "partial";
  return {
    status,
    exact: false,
    symbols: targets.symbols,
    consumers,
    provenance,
    diagnostics: bounded.diagnostics,
    truncated,
  };
}

async function inspectRepo(
  repo: string,
  symbols: string[],
  signal: AbortSignal | undefined,
  run: LinkedCommandRunner,
): Promise<{
  provenance?: LinkedProvenance;
  consumers: LinkedConsumer[];
  diagnostics: string[];
  degraded: boolean;
  truncated: boolean;
}> {
  const diagnostics: string[] = [];
  const git = await execute(run, repo, ["git", "rev-parse", "--is-inside-work-tree"], signal);
  if (git.exitCode !== 0 || git.stdout.trim() !== "true")
    return unavailable(repo, `git worktree unavailable: ${detail(git)}`);
  const [head, branch, dirty] = await Promise.all([
    execute(run, repo, ["git", "rev-parse", "HEAD"], signal),
    execute(run, repo, ["git", "branch", "--show-current"], signal),
    execute(run, repo, ["git", "status", "--porcelain"], signal),
  ]);
  if (head.exitCode !== 0 || !/^[0-9a-f]{40}$/i.test(head.stdout.trim()))
    return unavailable(repo, `git HEAD unavailable: ${detail(head)}`);
  if (branch.exitCode !== 0) return unavailable(repo, `git branch unavailable: ${detail(branch)}`);
  if (dirty.exitCode !== 0) return unavailable(repo, `git status unavailable: ${detail(dirty)}`);
  const isDirty = dirty.stdout.trim().length > 0;
  if (isDirty) diagnostics.push(`${repo}: dirty worktree; lower-bound evidence`);
  const search = await execute(run, repo, rgArgs(symbols), signal);
  if (search.timedOut) return unavailable(repo, "search timed out");
  if (search.exitCode > 1) return unavailable(repo, `search unavailable: ${detail(search)}`);
  const searchTruncated = Buffer.byteLength(search.stdout, "utf8") >= LINKED_SEARCH_MAX_BYTES;
  if (searchTruncated) diagnostics.push(`${repo}: search output truncated; lower-bound evidence`);
  if (search.exitCode === 1)
    diagnostics.push(`${repo}: no textual match; lower-bound evidence, not proof of no consumer`);
  const parsed =
    search.exitCode === 0
      ? parseConsumers(repo, symbols, search.stdout, diagnostics)
      : { consumers: [], truncated: false };
  const truncated = searchTruncated || parsed.truncated;
  return {
    provenance: {
      repo,
      branch: branch.stdout.trim() === "HEAD" ? "" : branch.stdout.trim(),
      commit: head.stdout.trim(),
      index: "git-text",
      dirty: isDirty,
    },
    consumers: parsed.consumers,
    diagnostics,
    degraded: isDirty || truncated,
    truncated,
  };
}

function rgArgs(symbols: string[]): string[] {
  const args = ["rg", "--fixed-strings", "--word-regexp", "--with-filename", "--line-number", "--no-heading"];
  for (const glob of ["!.git/**", "!node_modules/**", "!test/**", "!tests/**", "!spec/**"])
    args.push("--glob", glob);
  for (const symbol of symbols) args.push("-e", symbol);
  return [...args, "--", "."];
}

function parseConsumers(
  repo: string,
  symbols: string[],
  stdout: string,
  diagnostics: string[],
): { consumers: LinkedConsumer[]; truncated: boolean } {
  const seen = new Set<string>();
  const consumers: LinkedConsumer[] = [];
  for (const row of stdout.split(/\r?\n/)) {
    const match = /^(.+?):(\d+):(.*)$/.exec(row);
    if (!match) continue;
    const [, file, number, text] = match;
    if (!file || !number || !text || !isRepoRelativePath(file)) {
      diagnostics.push(`${repo}: dropped unsafe search path`);
      continue;
    }
    const line = Number(number);
    for (const symbol of symbols) {
      if (!hasIdentifier(text, symbol)) continue;
      const key = `${symbol}\0${file}\0${String(line)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      consumers.push({ repo, symbol, file, line });
    }
  }
  const capped = new Set<string>();
  const perSymbol = new Map<string, number>();
  const limited = consumers.sort(compareConsumer).filter((consumer) => {
    const count = perSymbol.get(consumer.symbol) ?? 0;
    if (count >= LINKED_MAX_MATCHES_PER_SYMBOL) {
      capped.add(consumer.symbol);
      return false;
    }
    perSymbol.set(consumer.symbol, count + 1);
    return true;
  });
  for (const symbol of capped)
    diagnostics.push(`${repo}: ${symbol} consumer matches capped/truncated; lower-bound evidence`);
  return { consumers: limited, truncated: capped.size > 0 };

  function hasIdentifier(text: string, candidate: string): boolean {
    let index = text.indexOf(candidate);
    while (index !== -1) {
      const before = text[index - 1];
      const after = text[index + candidate.length];
      if (!isIdentifierPart(before) && !isIdentifierPart(after)) return true;
      index = text.indexOf(candidate, index + candidate.length);
    }
    return false;
  }
  function isIdentifierPart(value: string | undefined): boolean {
    return value !== undefined && /[A-Za-z0-9_$]/.test(value);
  }
}

async function execute(
  run: LinkedCommandRunner,
  cwd: string,
  argv: string[],
  signal?: AbortSignal,
): Promise<ProcessResult> {
  throwIfAborted(signal);
  try {
    const result = await run(cwd, argv, signal);
    throwIfAborted(signal);
    return result;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      timedOut: false,
    };
  }
}
function command(cwd: string, argv: string[], signal?: AbortSignal): Promise<ProcessResult> {
  return runProcess(argv, {
    cwd,
    timeoutMs: LINKED_TIMEOUT_MS,
    maxBytes: LINKED_SEARCH_MAX_BYTES,
    ...(signal ? { signal } : {}),
  });
}
function unavailable(repo: string, diagnostic: string) {
  return { consumers: [], diagnostics: [`${repo}: ${diagnostic}`], degraded: true, truncated: false };
}
function detail(result: ProcessResult): string {
  return result.timedOut ? "timed out" : (result.stderr || result.stdout || `exit ${result.exitCode}`).trim();
}
function compareConsumer(a: LinkedConsumer, b: LinkedConsumer): number {
  return (
    a.repo.localeCompare(b.repo) ||
    a.symbol.localeCompare(b.symbol) ||
    a.file.localeCompare(b.file) ||
    a.line - b.line
  );
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason;
}
function boundDiagnostics(values: string[]): { diagnostics: string[]; more: boolean } {
  const sorted = [...new Set(values)].sort();
  if (sorted.length <= LINKED_MAX_DIAGNOSTICS) return { diagnostics: sorted, more: false };
  const kept = sorted.slice(0, LINKED_MAX_DIAGNOSTICS - 1);
  return { diagnostics: [...kept, `${String(sorted.length - kept.length)} more`], more: true };
}
