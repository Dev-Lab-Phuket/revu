// DESIGN stage 0. Lint/typecheck results as Finding[] with source="static".
// Tools with a toolchain read GitHub Actions results; host runs only single binaries.

import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";

import type { Finding, ReviewInput } from "../types.ts";
import { GhVcsProvider } from "../vcs/gh.ts";
import type { VcsProvider } from "../vcs/provider.ts";
import { runBuiltinStaticChecks } from "./static/builtin.ts";
import { type OsvTransport, runOsvLockfileCheck } from "./static/osv.ts";
import { parseCheckRunAnnotations, parseStaticOutput } from "./static/parsers.ts";
import { commandFor, parseDownloadedArtifact, runCommand } from "./static/process.ts";

export type StaticRunnerKind = "ci" | "host" | "mise" | "docker";
export const CHECK_RUN_NOT_FOUND_DETAIL = "no matching check run";

export interface StaticToolConfig {
  name: string;
  runner: StaticRunnerKind;
  /** host/mise/docker: command with `{files}` placeholder. */
  cmd?: string | undefined;
  /** docker: image. */
  image?: string | undefined;
  /** ci: "artifact" | "annotations". */
  source?: "artifact" | "annotations" | undefined;
  /** ci artifact: name passed to `gh run download -n`. */
  artifact?: string | undefined;
  /** ci artifact: parser id, e.g. "rubocop-json", "eslint-json", "sarif". */
  format?: string | undefined;
  /** ci annotations: check-run name. */
  check?: string | undefined;
}

export interface StaticResult {
  tool: string;
  status: "ok" | "skipped" | "pending" | "failed";
  detail?: string;
  findings: Finding[];
  /** §21-generated coverage row; never inferred from tool name. */
  builtin?: true;
}

export interface StaticRunner {
  readonly kind: StaticRunnerKind;
  run(tool: StaticToolConfig, input: ReviewInput): Promise<StaticResult>;
}

export interface StaticStageOptions {
  checks?: {
    configSyntax?: boolean;
    config_syntax?: boolean;
    secrets?: boolean;
    osvPackages?: readonly string[];
    osv_packages?: readonly string[];
  };
  osvTransport?: OsvTransport;
  signal?: AbortSignal;
  /** Built-ins inspect the unfiltered prepared input; configured tools retain positional input. */
  builtinInput?: ReviewInput;
}
export interface StaticCheckProjection {
  tool: string;
  status: StaticResult["status"];
  detail?: string;
  findings_n: number;
}

export async function runStaticStage(
  configs: StaticToolConfig[],
  input: ReviewInput,
  runner: (kind: StaticRunnerKind) => StaticRunner = runnerFor,
  options: StaticStageOptions = {},
): Promise<StaticResult[]> {
  options.signal?.throwIfAborted();
  const checks = options.checks ?? {};
  const builtinInput = options.builtinInput ?? input;
  if (!builtinInput.changed_files.length && !builtinInput.hunks.length)
    return Promise.all(
      configs.map(async (tool): Promise<StaticResult> => {
        try {
          return await runner(tool.runner).run(tool, input);
        } catch (error) {
          return { tool: tool.name, status: "failed", detail: bound(message(error)), findings: [] };
        }
      }),
    );
  const native = await isolateBuiltin(
    () =>
      runBuiltinStaticChecks(builtinInput, {
        configSyntax: checks.configSyntax ?? checks.config_syntax ?? true,
        secrets: checks.secrets ?? true,
      }),
    "config-syntax",
    "secrets",
    options.signal,
  );
  const osv = await isolateBuiltin(
    () =>
      runOsvLockfileCheck(builtinInput, checks.osvPackages ?? checks.osv_packages ?? [], {
        ...(options.osvTransport ? { transport: options.osvTransport } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    "osv",
    undefined,
    options.signal,
  );
  const coverage = await typescriptCoverage(configs, builtinInput);
  const configured = await Promise.all(
    configs.map(async (tool): Promise<StaticResult> => {
      try {
        return await runner(tool.runner).run(tool, input);
      } catch (error) {
        return { tool: tool.name, status: "failed", detail: bound(message(error)), findings: [] };
      }
    }),
  );
  return [...native, ...osv, ...coverage, ...configured];
}

export function hasFailedBuiltin(results: readonly StaticResult[]): boolean {
  return results.some((result) => result.builtin === true && result.status === "failed");
}

export function projectStaticChecks(results: readonly StaticResult[]): StaticCheckProjection[] {
  const rows = results.slice(0, 100).map((result) => project(result));
  if (results.length > 100)
    rows.splice(99, 1, {
      tool: "static-checks",
      status: "failed",
      detail: `${results.length - 99} rows omitted`,
      findings_n: 0,
    });
  while (new TextEncoder().encode(JSON.stringify(rows)).byteLength > 64 * 1024) {
    const row = rows.find((item) => item.detail);
    if (!row) break;
    // biome-ignore lint/performance/noDelete: exact optional property must be absent.
    delete row.detail;
  }
  return rows;
}

function project(result: StaticResult): StaticCheckProjection {
  const row: StaticCheckProjection = {
    tool: result.tool.slice(0, 100),
    status: result.status,
    findings_n: result.findings.length,
  };
  if (result.builtin && result.detail) row.detail = result.detail.slice(0, 500);
  return row;
}

async function isolateBuiltin(
  run: () => Promise<StaticResult | StaticResult[]>,
  tool: string,
  fallback: string | undefined,
  signal?: AbortSignal,
): Promise<StaticResult[]> {
  signal?.throwIfAborted();
  try {
    const results = await run();
    signal?.throwIfAborted();
    return (Array.isArray(results) ? results : [results]).map((result) => ({ ...result, builtin: true }));
  } catch (error) {
    signal?.throwIfAborted();
    return [failedBuiltin(tool), ...(fallback ? [failedBuiltin(fallback)] : [])].map((result) => ({
      ...result,
      detail: bound(message(error)),
    }));
  }
}

async function typescriptCoverage(configs: StaticToolConfig[], input: ReviewInput): Promise<StaticResult[]> {
  if (!(await typescriptApplicable(input))) return [];
  const names = new Set(configs.map((tool) => tool.name));
  return ["tsc", "biome"]
    .filter((name) => !names.has(name))
    .map((tool) => ({
      tool,
      status: "skipped",
      detail: `configure a trusted static tool named ${tool}`,
      findings: [],
      builtin: true,
    }));
}

async function typescriptApplicable(input: ReviewInput): Promise<boolean> {
  if (input.changed_files.some((path) => /\.(?:ts|tsx|mts|cts)$/i.test(path))) return true;
  try {
    const root = await realpath(input.cwd);
    const target = resolve(root, "tsconfig.json");
    const stat = await lstat(target);
    return stat.isFile() && !stat.isSymbolicLink() && (await realpath(target)) === target;
  } catch {
    return false;
  }
}
function failedBuiltin(tool: string): StaticResult {
  return { tool, status: "failed", detail: "builtin check failed", findings: [], builtin: true };
}

export function runnerFor(kind: StaticRunnerKind): StaticRunner {
  return kind === "ci" ? new CiStaticRunner() : new ProcessStaticRunner(kind);
}

export class ProcessStaticRunner implements StaticRunner {
  readonly kind: StaticRunnerKind;

  constructor(kind: Exclude<StaticRunnerKind, "ci">) {
    this.kind = kind;
  }

  async run(tool: StaticToolConfig, input: ReviewInput): Promise<StaticResult> {
    const argv = await commandFor(tool, input);
    if (!argv) return skipped(tool, "missing command or image");
    const result = await runCommand(argv, input.cwd, staticEnv());
    if (result.timedOut) return { tool: tool.name, status: "failed", detail: "timed out", findings: [] };
    try {
      const findings = parseStaticOutput(tool.name, tool.format, result.stdout, input.cwd);
      if (result.exitCode !== 0 && findings.length === 0)
        return {
          tool: tool.name,
          status: "failed",
          detail: bound(result.stderr || result.stdout || `exited ${result.exitCode}`),
          findings: [],
        };
      const detail = result.exitCode === 0 ? undefined : `exited ${result.exitCode}`;
      return detail
        ? { tool: tool.name, status: "ok", detail, findings }
        : { tool: tool.name, status: "ok", findings };
    } catch (error) {
      if (result.exitCode !== 0)
        return {
          tool: tool.name,
          status: "failed",
          detail: bound(message(error) || result.stderr),
          findings: [],
        };
      return { tool: tool.name, status: "failed", detail: message(error), findings: [] };
    }
  }
}

export class CiStaticRunner implements StaticRunner {
  readonly kind = "ci";

  constructor(
    private readonly vcs: VcsProvider = new GhVcsProvider(),
    private readonly repoSlug?: string,
  ) {}

  async run(tool: StaticToolConfig, input: ReviewInput): Promise<StaticResult> {
    if (input.mode !== "pr") return skipped(tool, "ci static is only available in pr mode");
    const repo = this.repoSlug ?? input.repo;
    if (!/^[^/]+\/[^/]+$/.test(repo))
      return { tool: tool.name, status: "failed", detail: "invalid ci repo slug", findings: [] };
    if (tool.source === "artifact") return artifactFindings(tool, input, this.vcs, repo);
    if (tool.source === "annotations") return annotationFindings(tool, input, this.vcs, repo);
    return skipped(tool, "missing ci source");
  }
}

async function annotationFindings(
  tool: StaticToolConfig,
  input: ReviewInput,
  vcs: VcsProvider,
  repo: string,
): Promise<StaticResult> {
  if (!tool.check) return skipped(tool, "missing check name");
  try {
    const result = await vcs.checkRunAnnotations(repo, input.head_sha, tool.check);
    if (result.status === "missing") return skipped(tool, CHECK_RUN_NOT_FOUND_DETAIL);
    if (result.status === "pending") return { tool: tool.name, status: "pending", findings: [] };
    const findings = parseCheckRunAnnotations(tool.name, result.annotations, input.cwd);
    if (result.status === "failed")
      return { tool: tool.name, status: "failed", detail: "check run failed or incomplete", findings };
    return { tool: tool.name, status: "ok", findings };
  } catch (error) {
    return { tool: tool.name, status: "failed", detail: bound(message(error)), findings: [] };
  }
}

async function artifactFindings(
  tool: StaticToolConfig,
  input: ReviewInput,
  vcs: VcsProvider,
  repo: string,
): Promise<StaticResult> {
  const name = tool.artifact ?? `revu-static-${tool.name}`;
  try {
    const result = await parseDownloadedArtifact(tool, input, (dest) =>
      vcs.downloadArtifact(repo, input.head_sha, name, dest),
    );
    return { tool: tool.name, ...result };
  } catch (error) {
    return { tool: tool.name, status: "failed", detail: bound(message(error)), findings: [] };
  }
}

function skipped(tool: StaticToolConfig, detail: string): StaticResult {
  return { tool: tool.name, status: "skipped", detail, findings: [] };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function bound(value: string): string {
  return value.length > 1_000 ? `${value.slice(0, 1_000)}…` : value;
}
function staticEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) if (Bun.env[key]) env[key] = Bun.env[key];
  return env;
}
