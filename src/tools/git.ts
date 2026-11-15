import { isAbsolute } from "node:path";
import picomatch from "picomatch";
import { z } from "zod";
import { sanitizedGitEnv } from "../child-env.ts";
import { BUDGET_EXHAUSTED } from "./budget.ts";
import { canonicalWorktreeRoot } from "./path.ts";
import { runProcess as runBoundedProcess } from "./process.ts";
import type { ToolDefinition } from "./types.ts";

const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
const gitSchema = z.object({ subcommand: z.string().min(1), args: z.array(z.string()) });
type GitInput = z.infer<typeof gitSchema>;
type ToolError = { ok: false; error: string };
export type GitResult = ToolError | { ok: true; output: string; truncated: boolean; notice?: string };
export interface GitProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated?: boolean;
  killedForOutput?: boolean;
}
export type GitProcessRunner = (
  argv: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal | undefined;
    timeoutMs: number;
  },
) => Promise<GitProcessResult>;

export function createGitTool(
  gitAllow: readonly string[],
  runProcess: GitProcessRunner = spawn,
): ToolDefinition<GitInput, GitResult | typeof BUDGET_EXHAUSTED> {
  return {
    name: "git",
    schema: gitSchema,
    weight: () => 1,
    run: async (input, ctx) => {
      const parsed = gitSchema.safeParse(input);
      if (!parsed.success) {
        if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
        ctx.evidence.record("git", input, "error");
        return { ok: false, error: "invalid input" };
      }
      if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
      try {
        if (!gitAllow.includes(parsed.data.subcommand)) throw new Error("git subcommand is not allowed");
        validateArgs(parsed.data.subcommand, parsed.data.args);
        if (ctx.signal?.aborted) throw new Error("aborted");
        const root = await canonicalWorktreeRoot(ctx.root);
        const options = {
          cwd: root,
          env: sanitizedGitEnv(),
          signal: ctx.signal,
          timeoutMs: TIMEOUT_MS,
        };
        validatePathspecs(parsed.data.subcommand, parsed.data.args, ctx.ignore);
        if (ctx.ignore.length && ["diff", "show"].includes(parsed.data.subcommand)) {
          const preflight = await runProcess(
            ["git", parsed.data.subcommand, ...gitArgs(parsed.data.subcommand, parsed.data.args, true)],
            options,
          );
          if (preflight.exitCode !== 0 || preflight.truncated || ignoredPath(preflight.stdout, ctx.ignore))
            throw new Error("git preflight failed");
        }
        const result = await runProcess(
          ["git", parsed.data.subcommand, ...gitArgs(parsed.data.subcommand, parsed.data.args)],
          options,
        );
        if (result.exitCode !== 0 && !result.killedForOutput) throw new Error("git failed");
        const output = result.stdout;
        const truncated = result.truncated === true || result.killedForOutput === true;
        ctx.evidence.record("git", parsed.data, "completed", gitDetail(parsed.data.args));
        return {
          ok: true,
          output,
          truncated,
          ...(truncated ? { notice: `Output truncated after ${MAX_BYTES} bytes.` } : {}),
        };
      } catch (error) {
        ctx.evidence.record("git", parsed.data, "error", gitDetail(parsed.data.args));
        return {
          ok: false,
          error:
            ctx.signal?.aborted || (error instanceof Error && error.message === "aborted")
              ? "aborted"
              : "git failed",
        };
      }
    },
  };
}

function validateArgs(subcommand: string, args: readonly string[]): void {
  let separator = -1;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === undefined) throw new Error("invalid git arguments");
    if (value === "--") {
      if (separator >= 0) throw new Error("invalid git arguments");
      separator = index;
      continue;
    }
    if (separator >= 0) {
      if (!safePath(value)) throw new Error("unsafe git pathspec");
      continue;
    }
    if (value.startsWith("-")) {
      if (!safeOption(subcommand, value, args[index + 1])) throw new Error("unsafe git option");
      if (value === "-n" || value === "-L") index++;
    } else if (!safeRef(value)) throw new Error("unsafe git ref");
  }
}

function validatePathspecs(subcommand: string, args: readonly string[], ignore: readonly string[]): void {
  const separator = args.indexOf("--");
  const pathspecs = separator < 0 ? [] : args.slice(separator + 1);
  if (subcommand === "blame" && pathspecs.length !== 1) throw new Error("blame requires one pathspec");
  if (pathspecs.some((pathspec) => ignoredPath(pathspec, ignore))) throw new Error("ignored git pathspec");
}

function gitArgs(subcommand: string, args: readonly string[], nameOnly = false): string[] {
  const separator = args.indexOf("--");
  const before = separator < 0 ? args : args.slice(0, separator);
  const after = separator < 0 ? [] : args.slice(separator);
  const safety = ["diff", "show", "log"].includes(subcommand) ? ["--no-ext-diff", "--no-textconv"] : [];
  const listing = nameOnly
    ? ["--name-only", "-z", ...(subcommand === "show" || subcommand === "log" ? ["--format="] : [])]
    : [];
  return [...before, ...safety, ...listing, ...after];
}

function ignoredPath(output: string, ignore: readonly string[]): boolean {
  const matches = picomatch([...ignore], { dot: true, strictBrackets: true });
  return output.split("\0").some((path) => path && matches(path));
}
function safeOption(command: string, option: string, next?: string): boolean {
  if (["--no-color", "--color=never", "--stat", "--name-only", "--name-status"].includes(option)) return true;
  if (command === "diff")
    return (
      option === "--cached" ||
      option === "--staged" ||
      /^-U\d+$/.test(option) ||
      /^--unified=\d+$/.test(option)
    );
  if (command === "log" || command === "show")
    return (
      option === "--oneline" ||
      /^--max-count=\d+$/.test(option) ||
      /^--format=[^\0]{1,200}$/.test(option) ||
      (option === "-n" && /^\d+$/.test(next ?? ""))
    );
  return (
    command === "blame" &&
    (option === "--porcelain" ||
      option === "--line-porcelain" ||
      (option === "-L" && /^\d+(,\d+)?$/.test(next ?? "")))
  );
}
function safeRef(value: string): boolean {
  return (
    (/^[A-Za-z0-9][A-Za-z0-9._/@-]*(?:\.{2,3}[A-Za-z0-9][A-Za-z0-9._/@-]*)?$/.test(value) ||
      /^HEAD(?:[~^]\d*)+$/.test(value)) &&
    !value.includes("@{")
  );
}

function safePath(value: string): boolean {
  return (
    !!value &&
    !hasControl(value) &&
    !/[:*?\[\]{}!]/.test(value) &&
    !isAbsolute(value) &&
    !value.includes("\\") &&
    !value.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")
  );
}
function gitDetail(args: readonly string[]): { path?: string } | undefined {
  const separator = args.indexOf("--");
  const path = args[separator + 1];
  return separator >= 0 && path && safePath(path) ? { path } : undefined;
}
async function spawn(argv: string[], options: Parameters<GitProcessRunner>[1]): Promise<GitProcessResult> {
  return runBoundedProcess(argv, { ...options, maxOutputBytes: MAX_BYTES });
}

function hasControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });
}
