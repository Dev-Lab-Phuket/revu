import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { sanitizedChildEnv } from "../child-env.ts";
import type { CallerEvidence } from "../input/chunk.ts";
import type { ReviewInput, RiskEntry, RiskReport } from "../types.ts";
import { linkedConsumers } from "./linked.ts";
import { type ContextProvider, boundProviderText } from "./provider.ts";

type CommandRunner = (
  cwd: string,
  argv: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;
const maxEntries = 100;
const rgConcurrency = 4;

function riskReportKey(input: ReviewInput): string {
  const hunks = input.hunks.map(({ file, text, new_start, new_lines, added_lines }) => ({
    file,
    text,
    new_start,
    new_lines,
    added_lines,
  }));
  return JSON.stringify({
    cwd: input.cwd,
    base_sha: input.base_sha,
    head_sha: input.head_sha,
    changed_files: cleanFiles(input.changed_files),
    hunks,
  });
}

export class GitContextProvider implements ContextProvider {
  readonly name = "git";
  private readonly riskReports = new Map<string, Promise<RiskReport>>();
  // Resolved internal command failures are memoized only for this provider lifetime.
  private readonly testFileReports = new Map<string, Promise<string[]>>();
  constructor(private readonly run: CommandRunner = runCommand) {}

  toolHints(): string {
    return "Git provider hints: cheapest first: signatures, lines:N-M, and search each cost 1 weighted read unit; full-file reads cost 3. Use provider excerpts for changed-file context, read-only git commands for diff/log/blame/show, and keep searches targeted to changed files and symbols.";
  }

  linkedConsumers(input: ReviewInput, linked: readonly string[], signal?: AbortSignal) {
    return linkedConsumers(input, linked, signal);
  }

  async callerEvidence(
    input: ReviewInput,
    files: readonly string[],
    opts: { maxSymbols: number; maxSitesPerSymbol: number; maxBytes: number; signal?: AbortSignal },
  ): Promise<CallerEvidence> {
    const testChunk = files.every(isTestPath);
    const changedFiles = cleanFiles(input.changed_files);
    const riskInput =
      changedFiles.length > 0 && changedFiles.length <= maxEntries
        ? input
        : {
            ...input,
            changed_files: cleanFiles([...files]),
            hunks: input.hunks.filter((hunk) => files.includes(hunk.file)),
          };
    const riskEntries = await this.riskReport(riskInput)
      .then((report) => report.entries)
      .catch(() => []);
    const allSymbols = callerSymbols(input, files, riskEntries);
    const evidence: CallerEvidence["symbols"] = [];
    let bytes = 0;
    const coverageComplete =
      (input as CallerSymbolInput).caller_symbols_complete !== false &&
      hunkCoverageComplete(input.hunks, files);
    for (const { file, symbol, line: declarationLine, note } of allSymbols.slice(0, opts.maxSymbols)) {
      const unknownLine = declarationLine < 1;
      if (note) {
        evidence.push({ file, symbol, sites: [], truncated: false, missing: true, note });
        continue;
      }
      opts.signal?.throwIfAborted();
      const result = await safeRun(this.run, input.cwd, ["git", "grep", "-n", "-w", "-F", symbol, "--", "."]);
      if (result.code > 1) {
        evidence.push({
          file,
          symbol,
          sites: [],
          truncated: false,
          missing: true,
          note: "git grep unavailable",
        });
        continue;
      }
      const raw = result.code === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
      if (raw.length > 50) {
        evidence.push({ file, symbol, sites: [], truncated: false, missing: true, note: "ambiguous name" });
        continue;
      }
      const eligible = raw
        .map((row) => ({ row, match: /^(.*?):(\d+):(.*)$/.exec(row) }))
        .filter(({ match }) => {
          const path = match?.[1] ?? "";
          const line = Number(match?.[2]);
          return (
            validRel(path) &&
            (unknownLine ? path !== file : path !== file || line !== declarationLine) &&
            (testChunk || !isTestPath(path))
          );
        })
        .sort(
          (a, b) =>
            (a.match?.[1] ?? "").localeCompare(b.match?.[1] ?? "") ||
            Number(a.match?.[2]) - Number(b.match?.[2]),
        );
      const sites: CallerEvidence["symbols"][number]["sites"] = [];
      let truncated = false;
      for (const { match } of eligible) {
        if (sites.length >= opts.maxSitesPerSymbol) {
          truncated = true;
          break;
        }
        const path = match?.[1];
        const line = Number(match?.[2]);
        if (!path || !Number.isSafeInteger(line) || line < 1) continue;
        const excerpt = await this.excerpt(input.cwd, path, line, 8).catch(() => undefined);
        if (!excerpt) continue;
        if (bytes + Buffer.byteLength(excerpt) > opts.maxBytes) {
          truncated = true;
          break;
        }
        bytes += Buffer.byteLength(excerpt);
        sites.push({ file: path, line, excerpt });
      }
      evidence.push({
        file,
        symbol,
        sites,
        truncated: truncated || unknownLine || !coverageComplete,
        missing: sites.length === 0 || unknownLine,
        ...(unknownLine ? { note: "declaration location unavailable" } : {}),
      });
    }
    evidence.push(
      ...allSymbols.slice(opts.maxSymbols).map(({ file, symbol }) => ({
        file,
        symbol,
        sites: [],
        truncated: true,
        missing: true,
        note: "symbol limit",
      })),
    );
    if (!allSymbols.length) return { status: "unavailable", symbols: [] };
    return {
      status: evidence.some((item) => item.missing || item.truncated) ? "partial" : "ok",
      symbols: evidence,
    };
  }

  riskReport(input: ReviewInput): Promise<RiskReport> {
    const key = riskReportKey(input);
    const cached = this.riskReports.get(key);
    if (cached) return cached;
    const report = this.buildRiskReport(input);
    this.riskReports.set(key, report);
    void report.catch(() => {
      if (this.riskReports.get(key) === report) this.riskReports.delete(key);
    });
    return report;
  }

  private async buildRiskReport(input: ReviewInput): Promise<RiskReport> {
    const notes: string[] = [];
    if (!validAbs(input.cwd)) return unavailable("git worktree must be absolute");
    let diffFiles = cleanFiles(input.changed_files).slice(0, maxEntries);
    if (diffFiles.length === 0) {
      const res = await safeRun(this.run, input.cwd, [
        "git",
        "diff",
        "--name-only",
        input.base_sha,
        input.head_sha,
      ]);
      if (res.code === 0) diffFiles = cleanFiles(res.stdout.split(/\r?\n/));
      else notes.push(`git diff unavailable: ${bound(res.stderr || res.stdout)}`);
    }
    const tests = await this.testFiles(input.cwd);
    const entries = await mapLimited(diffFiles, rgConcurrency, async (file): Promise<RiskEntry> => {
      const symbol = symbolFor(file, input.hunks.find((h) => h.file === file)?.text);
      const grep = await safeRun(this.run, input.cwd, [
        "rg",
        "--fixed-strings",
        "--glob",
        "!test/**",
        "--glob",
        "!tests/**",
        "--glob",
        "!spec/**",
        "--",
        symbol,
        ".",
      ]);
      if (grep.code > 1)
        notes.push(`caller search unavailable for ${symbol}: ${bound(grep.stderr || grep.stdout)}`);
      const callers =
        grep.code === 0
          ? grep.stdout.split(/\r?\n/).filter((l) => l && !l.startsWith(`${file}:`)).length
          : -1;
      return {
        file,
        symbol,
        fan_in: -1,
        flows: [],
        has_test: hasNamedTest(file, tests) ? "yes" : "no",
        priority: callers > 0 ? "medium" : "low",
      };
    });
    entries.sort((a, b) => a.file.localeCompare(b.file) || a.symbol.localeCompare(b.symbol));
    return {
      status: "partial",
      entries,
      summary: `${entries.length} changed files; fan-in unknown without index`,
      notes: [...notes, "priorities are grep heuristics; escalation not eligible"],
    };
  }

  async excerpt(cwd: string, file: string, line: number, radius = 3): Promise<string> {
    if (!validRel(file) || !Number.isInteger(line) || line < 1)
      throw new Error(`invalid location: ${file}:${line}`);
    const lines = (await Bun.file(join(cwd, file)).text()).split(/\r?\n/);
    const start = Math.max(1, line - radius);
    return boundProviderText(
      lines
        .slice(start - 1, line + radius)
        .map((text, i) => `${start + i}: ${text}`)
        .join("\n"),
    );
  }

  async check(cwd: string): Promise<{ ok: boolean; detail: string }> {
    if (!validAbs(cwd)) return { ok: false, detail: "cwd must be absolute" };
    const git = await safeRun(this.run, cwd, ["git", "rev-parse", "--is-inside-work-tree"]);
    if (git.code !== 0) return { ok: false, detail: "git unavailable" };
    const rg = await safeRun(this.run, cwd, ["rg", "--version"]);
    return { ok: true, detail: rg.code === 0 ? "git and rg available" : "git available; rg unavailable" };
  }

  private testFiles(cwd: string): Promise<string[]> {
    const cached = this.testFileReports.get(cwd);
    if (cached) return cached;
    const report = discoverTestFiles(cwd).catch(() => []);
    this.testFileReports.set(cwd, report);
    return report;
  }
}

async function runCommand(
  cwd: string,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, { cwd, env: sanitizedChildEnv(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}
async function safeRun(run: CommandRunner, cwd: string, argv: string[]) {
  try {
    return await run(cwd, argv);
  } catch (error) {
    return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}
function cleanFiles(files: string[]): string[] {
  return [...new Set(files.filter(validRel))].sort();
}
function symbolFor(file: string, diff?: string): string {
  const match = diff?.match(
    /^[+ ](?:export\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/m,
  );
  return (
    match?.[1] ??
    file
      .split("/")
      .at(-1)
      ?.replace(/\.[^.]+$/, "") ??
    file
  );
}
async function discoverTestFiles(cwd: string): Promise<string[]> {
  const out: string[] = [];
  await walk(cwd, "", out).catch(() => undefined);
  return out;
}

type CallerSymbol = { file: string; symbol: string; line: number; note?: string };
type CallerSymbolInput = ReviewInput & { caller_symbols?: CallerSymbol[]; caller_symbols_complete?: boolean };

function callerSymbols(
  input: ReviewInput,
  files: readonly string[],
  riskEntries: readonly RiskEntry[],
): CallerSymbol[] {
  const wanted = new Set(files);
  const priority = { high: 0, medium: 1, low: 2 };
  const selected = new Map<string, CallerSymbol>();
  const add = (item: CallerSymbol) => {
    const key = `${item.file}:${item.symbol}`;
    if (wanted.has(item.file) && item.symbol && !selected.has(key)) selected.set(key, item);
  };
  for (const item of (input as CallerSymbolInput).caller_symbols ?? []) add(item);
  for (const hunk of input.hunks) for (const item of hunkCallerSymbols(hunk)) add(item);
  const entries = riskEntries.filter(
    (entry) => wanted.has(entry.file) && /^[A-Za-z_$][\w$]*$/.test(entry.symbol),
  );
  entries.sort(
    (a, b) =>
      priority[a.priority] - priority[b.priority] ||
      `${a.file}:${a.symbol}`.localeCompare(`${b.file}:${b.symbol}`),
  );
  for (const entry of entries) add({ file: entry.file, symbol: entry.symbol, line: 0 });
  return [...selected.values()];
}

function hunkCallerSymbols(hunk: ReviewInput["hunks"][number]): CallerSymbol[] {
  const symbols: CallerSymbol[] = [];
  let line = hunk.new_start;
  for (const row of hunk.text.split(/\r?\n/)) {
    if (row.startsWith("+")) {
      const match = /^\+\s*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(
        row,
      );
      if (match?.[1]) symbols.push({ file: hunk.file, symbol: match[1], line });
      else if (/^\+\s*export\b/.test(row))
        symbols.push({
          file: hunk.file,
          symbol: "<unsupported export>",
          line,
          note: "unsupported export form",
        });
    }
    if (row && !row.startsWith("@@") && !row.startsWith("-") && !row.startsWith("\\")) line++;
  }
  return symbols;
}

function hunkCoverageComplete(hunks: ReviewInput["hunks"], files: readonly string[]): boolean {
  const wanted = new Set(files);
  return hunks
    .filter((hunk) => wanted.has(hunk.file))
    .every((hunk) =>
      hunk.text
        .split(/\r?\n/)
        .every(
          (row) =>
            !/^[+-]/.test(row) ||
            /^\+\s*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+[A-Za-z_$][\w$]*/.test(row),
        ),
    );
}

export function hasUnaccountedGitNexusHunkRows(
  hunks: ReviewInput["hunks"],
  files: readonly string[],
): boolean {
  const wanted = new Set(files);
  const supported = /^\+\s*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+[A-Za-z_$][\w$]*/;
  return hunks
    .filter((hunk) => wanted.has(hunk.file))
    .some((hunk) =>
      hunk.text
        .split(/\r?\n/)
        .some((row) => /^-\s*export\b/.test(row) || (/^\+\s*export\b/.test(row) && !supported.test(row))),
    );
}
function isTestPath(path: string): boolean {
  return /(^|\/)(test|tests|spec)(\/|$)|[._-](test|spec)\./.test(path);
}
async function walk(root: string, dir: string, out: string[]): Promise<void> {
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    if ([".git", "node_modules"].includes(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walk(root, rel, out);
    else if (/([._-](test|spec)\.)|^(test|tests|spec)\//.test(rel)) out.push(rel);
  }
}
function hasNamedTest(file: string, tests: string[]): boolean {
  const base = file
    .split("/")
    .at(-1)
    ?.replace(/\.[^.]+$/, "");
  const dir = file.split("/").slice(0, -1).join("/");
  return (
    !!base &&
    tests.some((t) => {
      const name = t
        .split("/")
        .at(-1)
        ?.replace(/\.[^.]+$/, "");
      return (
        name === base ||
        name === `${base}.test` ||
        name === `${base}.spec` ||
        Boolean(dir && t.startsWith(`${dir}/`) && /[._-](test|spec)\./.test(t))
      );
    })
  );
}
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += limit)
    out.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  return out;
}
function validRel(value: string): boolean {
  return !!value && !value.startsWith("/") && !value.startsWith("~") && !value.split(/[\\/]+/).includes("..");
}
function validAbs(value: string): boolean {
  return value.startsWith("/");
}
function unavailable(note: string): RiskReport {
  return { status: "unavailable", entries: [], summary: "git context unavailable", notes: [note] };
}
function bound(value: string): string {
  return boundProviderText(value, 200);
}
