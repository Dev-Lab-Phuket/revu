import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import picomatch from "picomatch";
import { z } from "zod";
import { sanitizedChildEnv } from "../child-env.ts";
import { BUDGET_EXHAUSTED } from "./budget.ts";
import { canonicalWorktreeRoot, resolveToolPath } from "./path.ts";
import { runProcess } from "./process.ts";
import type { ToolDefinition } from "./types.ts";

const MAX_MATCHES = 100;
const MAX_PATHS = 200;
const MAX_VISITED_ENTRIES = 50_000;
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
const grepSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
  glob: z.string().min(1).optional(),
});
const globSchema = z.object({ pattern: z.string().min(1) });
const listSchema = z.object({ path: z.string().optional() });

type ToolError = { ok: false; error: string };
type GrepInput = z.infer<typeof grepSchema>;
type GlobInput = z.infer<typeof globSchema>;
type ListInput = z.infer<typeof listSchema>;
export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated?: boolean;
  killedForOutput?: boolean;
}
export type ProcessRunner = (
  argv: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal | undefined;
    timeoutMs: number;
  },
) => Promise<ProcessResult>;
export type GrepResult = ToolError | { ok: true; matches: string[]; truncated: boolean; notice?: string };
export type PathResult = ToolError | { ok: true; paths: string[]; truncated: boolean; notice?: string };

export function createSearchTools(runProcess: ProcessRunner = spawn): {
  grep: ToolDefinition<GrepInput, GrepResult | typeof BUDGET_EXHAUSTED>;
  glob: ToolDefinition<GlobInput, PathResult | typeof BUDGET_EXHAUSTED>;
  list: ToolDefinition<ListInput, PathResult | typeof BUDGET_EXHAUSTED>;
} {
  const grep: ToolDefinition<GrepInput, GrepResult | typeof BUDGET_EXHAUSTED> = {
    name: "grep",
    schema: grepSchema,
    weight: () => 1,
    run: async (input, ctx) => {
      const parsed = grepSchema.safeParse(input);
      if (!parsed.success) {
        if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
        ctx.evidence.record("grep", input, "error");
        return { ok: false, error: "invalid input" };
      }
      if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
      try {
        throwIfAborted(ctx.signal);
        const root = await canonicalWorktreeRoot(ctx.root);
        const target = parsed.data.path
          ? await resolveToolPath(root, parsed.data.path, ctx.ignore)
          : { path: ".", realPath: root };
        const exclusions = [".git/**", ...ctx.ignore].flatMap((pattern) => ["--glob", `!${pattern}`]);
        const argv = [
          "rg",
          "--json",
          "--no-config",
          "--hidden",
          "--context",
          "2",
          "--color",
          "never",
          ...(parsed.data.glob ? ["--glob", parsed.data.glob] : []),
          ...exclusions,
          "--",
          parsed.data.pattern,
          target.realPath,
        ];
        const process = await runProcess(argv, {
          cwd: root,
          env: sanitizedChildEnv(),
          signal: ctx.signal,
          timeoutMs: TIMEOUT_MS,
        });
        if (
          process.exitCode !== 0 &&
          (process.exitCode !== 1 || process.truncated) &&
          !process.killedForOutput
        )
          throw new Error("rg failed");
        const result = await grepOutput(process.stdout, root, ctx.ignore, ctx.signal);
        const truncated = result.truncated || process.truncated === true || process.killedForOutput === true;
        ctx.evidence.record(
          "grep",
          parsed.data,
          "completed",
          parsed.data.path ? { path: target.path } : undefined,
        );
        return {
          ...result,
          truncated,
          ...(truncated
            ? { notice: `Output truncated after ${MAX_MATCHES} matches or ${MAX_BYTES} bytes.` }
            : {}),
        };
      } catch (error) {
        ctx.evidence.record(
          "grep",
          parsed.data,
          "error",
          parsed.data.path ? { path: parsed.data.path } : undefined,
        );
        return failure(error, ctx.signal, "grep failed");
      }
    },
  };
  const paths = (
    name: "glob" | "list",
    schema: typeof globSchema | typeof listSchema,
    inputToPattern: (input: GlobInput | ListInput) => string,
    oneLevel: boolean,
  ): ToolDefinition<GlobInput | ListInput, PathResult | typeof BUDGET_EXHAUSTED> => ({
    name,
    schema: schema as unknown as z.ZodType<GlobInput | ListInput>,
    weight: () => 1,
    run: async (input, ctx) => {
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
        ctx.evidence.record(name, input, "error");
        return { ok: false, error: "invalid input" };
      }
      if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
      try {
        throwIfAborted(ctx.signal);
        const root = await canonicalWorktreeRoot(ctx.root);
        const listPath = (parsed.data as ListInput).path;
        const base =
          name === "list" && listPath
            ? await resolveToolPath(root, listPath, ctx.ignore)
            : { path: "", realPath: root };
        const values = await collectPaths(
          root,
          base.realPath,
          base.path,
          inputToPattern(parsed.data),
          ctx.ignore,
          oneLevel,
          ctx.signal,
        );
        ctx.evidence.record(name, parsed.data, "completed", base.path ? { path: base.path } : undefined);
        return values;
      } catch (error) {
        ctx.evidence.record(
          name,
          parsed.data,
          "error",
          name === "list" && (parsed.data as ListInput).path
            ? { path: (parsed.data as ListInput).path }
            : undefined,
        );
        return failure(error, ctx.signal, `${name} failed`);
      }
    },
  });
  return {
    grep,
    glob: paths(
      "glob",
      globSchema,
      (input) => (input as GlobInput).pattern,
      false,
    ) as unknown as ToolDefinition<GlobInput, PathResult | typeof BUDGET_EXHAUSTED>,
    list: paths("list", listSchema, () => "**", true) as unknown as ToolDefinition<
      ListInput,
      PathResult | typeof BUDGET_EXHAUSTED
    >,
  };
}

export const { grep, glob, list } = createSearchTools();

async function collectPaths(
  root: string,
  directory: string,
  directoryPath: string,
  pattern: string,
  ignore: readonly string[],
  oneLevel: boolean,
  signal?: AbortSignal,
): Promise<Extract<PathResult, { ok: true }>> {
  const matches = picomatch(pattern, { dot: true, strictBrackets: true });
  const ignored = ignore.length ? picomatch([...ignore], { dot: true, strictBrackets: true }) : () => false;
  const ignoredDirectory = (path: string, canonicalPath: string) =>
    ignored(`${path}/`) || ignored(`${canonicalPath}/`);
  const found: string[] = [];
  let visited = 0;
  let visitedCap = false;
  const visit = async (current: string, currentPath: string): Promise<void> => {
    throwIfAborted(signal);
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      throwIfAborted(signal);
      if (++visited > MAX_VISITED_ENTRIES) {
        visitedCap = true;
        return;
      }
      if (entry.name.toLowerCase() === ".git") continue;
      const path = currentPath ? join(currentPath, entry.name).split(sep).join("/") : entry.name;
      const real = await realpath(join(current, entry.name)).catch(() => undefined);
      const canonicalPath = real ? repoPath(root, real) : undefined;
      if (
        !real ||
        !canonicalPath ||
        isGitPath(canonicalPath) ||
        isGitPath(path) ||
        ignored(path) ||
        ignored(canonicalPath)
      )
        continue;
      if (matches(path)) found.push(path);
      if (
        !oneLevel &&
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        !ignoredDirectory(path, canonicalPath)
      )
        await visit(real, path);
      if (visitedCap) return;
    }
  };
  await visit(directory, directoryPath);
  found.sort();
  const truncated = found.length > MAX_PATHS || visitedCap;
  return {
    ok: true,
    paths: found.slice(0, MAX_PATHS),
    truncated,
    ...(truncated
      ? { notice: `Output truncated after ${MAX_PATHS} paths or ${MAX_VISITED_ENTRIES} visited entries.` }
      : {}),
  };
}

async function grepOutput(
  stdout: string,
  root: string,
  ignore: readonly string[],
  signal?: AbortSignal,
): Promise<Extract<GrepResult, { ok: true }>> {
  const lines: string[] = [];
  let matchCount = 0;
  let truncated = false;
  for (const raw of stdout.split("\n")) {
    throwIfAborted(signal);
    if (!raw) continue;
    let event: {
      type?: string;
      data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number };
    };
    try {
      event = JSON.parse(raw);
    } catch {
      continue;
    }
    if (event.type !== "match" && event.type !== "context") continue;
    if (event.type === "match" && ++matchCount > MAX_MATCHES) {
      truncated = true;
      break;
    }
    const rawPath = event.data?.path?.text;
    const path = rawPath ? await outputPath(root, rawPath, ignore) : undefined;
    if (!path) continue;
    const separator = event.type === "match" ? ":" : "-";
    const value = `${path}${separator}${event.data?.line_number ?? 0}${separator}${(event.data?.lines?.text ?? "").replace(/\n$/, "")}`;
    if (Buffer.byteLength(lines.join("\n")) + Buffer.byteLength(value) + 1 > MAX_BYTES) {
      truncated = true;
      break;
    }
    lines.push(value);
  }
  return {
    ok: true,
    matches: lines,
    truncated,
    ...(truncated ? { notice: `Output truncated after ${MAX_MATCHES} matches or ${MAX_BYTES} bytes.` } : {}),
  };
}

async function outputPath(
  root: string,
  path: string,
  ignore: readonly string[],
): Promise<string | undefined> {
  const real = await realpath(isAbsolute(path) ? path : join(root, path)).catch(() => undefined);
  const relativePath = real ? repoPath(root, real) : undefined;
  if (!relativePath || isGitPath(relativePath)) return undefined;
  return ignore.length && picomatch([...ignore], { dot: true, strictBrackets: true })(relativePath)
    ? undefined
    : relativePath;
}
function repoPath(root: string, path: string): string | undefined {
  const value = relative(root, path).split(sep).join("/");
  return !value || value === ".." || value.startsWith("../") || isAbsolute(value) ? undefined : value;
}
function isGitPath(path: string): boolean {
  return path.split("/").some((part) => part.toLowerCase() === ".git");
}
async function spawn(argv: string[], options: Parameters<ProcessRunner>[1]): Promise<ProcessResult> {
  const result = await runProcess(argv, { ...options, maxOutputBytes: MAX_BYTES * 2 });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    truncated: result.truncated,
    killedForOutput: result.killedForOutput,
  };
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("aborted");
}
function failure(error: unknown, signal: AbortSignal | undefined, message: string): ToolError {
  return {
    ok: false,
    error: signal?.aborted || (error instanceof Error && error.message === "aborted") ? "aborted" : message,
  };
}
