import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { z } from "zod";
import { decodeBounded, withMcpSession } from "../context/gitnexus.ts";
import { jsonPrefix } from "../context/gitnexus-response.ts";
import { BUDGET_EXHAUSTED } from "./budget.ts";
import { canonicalWorktreeRoot, resolveToolPath } from "./path.ts";
import type { ToolContext, ToolDefinition } from "./types.ts";

const MAX_SYMBOL_LENGTH = 200;
const MAX_REPO_IDENTITY_LENGTH = 256;
const MAX_RESULT_BYTES = 16 * 1024;
const SESSION_TIMEOUT_MS = 45_000;
const SESSION_OUTPUT_BYTES = 128 * 1024;

const fileSchema = z.string().min(1).max(512);
const impactSchema = z
  .object({
    symbol: z.string().min(1).max(MAX_SYMBOL_LENGTH),
    file: fileSchema.optional(),
    direction: z.enum(["upstream", "downstream"]).default("upstream"),
    depth: z.number().int().min(1).max(3).default(2),
  })
  .strict();
const contextSchema = z
  .object({
    name: z.string().min(1).max(MAX_SYMBOL_LENGTH),
    file: fileSchema.optional(),
  })
  .strict();

type ImpactInput = z.input<typeof impactSchema>;
type ParsedImpactInput = z.output<typeof impactSchema>;
type ContextInput = z.input<typeof contextSchema>;
type ParsedContextInput = z.output<typeof contextSchema>;
type ToolError = { ok: false; error: string };
type GitNexusResult = { ok: true; result: string } | ToolError;

export const gitnexusImpact: ToolDefinition<ImpactInput, GitNexusResult | typeof BUDGET_EXHAUSTED> = {
  name: "gitnexus_impact",
  schema: impactSchema,
  weight: () => 1,
  run: async (input, ctx) => {
    const parsed = impactSchema.safeParse(input);
    if (!parsed.success) return invalidInput("gitnexus_impact", input, ctx);
    return runImpact(parsed.data, ctx);
  },
};

export const gitnexusContext: ToolDefinition<ContextInput, GitNexusResult | typeof BUDGET_EXHAUSTED> = {
  name: "gitnexus_context",
  schema: contextSchema,
  weight: () => 1,
  run: async (input, ctx) => {
    const parsed = contextSchema.safeParse(input);
    if (!parsed.success) return invalidInput("gitnexus_context", input, ctx);
    return runContext(parsed.data, ctx);
  },
};

function invalidInput(name: string, input: unknown, ctx: ToolContext): ToolError | typeof BUDGET_EXHAUSTED {
  if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
  ctx.evidence.record(name, input, "error");
  return { ok: false, error: "invalid input" };
}

async function runImpact(
  input: ParsedImpactInput,
  ctx: ToolContext,
): Promise<GitNexusResult | typeof BUDGET_EXHAUSTED> {
  if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
  let detail: { symbol: string; path?: string } = { symbol: input.symbol };
  try {
    const root = await canonicalWorktreeRoot(ctx.root);
    const trusted = await trustedGitNexus(ctx, root);
    detail = await detailFor(input.symbol, input.file, root, ctx.ignore);
    throwIfAborted(ctx.signal);
    const result = await callGitNexus(
      "impact",
      {
        target: input.symbol,
        direction: input.direction,
        maxDepth: input.depth,
        limit: 20,
        summaryOnly: true,
        ...(detail.path ? { file_path: detail.path } : {}),
      },
      trusted,
      ctx.signal,
    );
    ctx.evidence.record("gitnexus_impact", input, "completed", detail);
    return { ok: true, result };
  } catch (error) {
    ctx.evidence.record("gitnexus_impact", input, "error", detail);
    return failure(error, ctx.signal, "gitnexus impact failed");
  }
}

async function runContext(
  input: ParsedContextInput,
  ctx: ToolContext,
): Promise<GitNexusResult | typeof BUDGET_EXHAUSTED> {
  if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
  let detail: { symbol: string; path?: string } = { symbol: input.name };
  try {
    const root = await canonicalWorktreeRoot(ctx.root);
    const trusted = await trustedGitNexus(ctx, root);
    detail = await detailFor(input.name, input.file, root, ctx.ignore);
    throwIfAborted(ctx.signal);
    const result = await callGitNexus(
      "context",
      {
        name: input.name,
        include_content: false,
        ...(detail.path ? { file_path: detail.path } : {}),
      },
      trusted,
      ctx.signal,
    );
    ctx.evidence.record("gitnexus_context", input, "completed", detail);
    return { ok: true, result };
  } catch (error) {
    ctx.evidence.record("gitnexus_context", input, "error", detail);
    return failure(error, ctx.signal, "gitnexus context failed");
  }
}

async function detailFor(symbol: string, file: string | undefined, root: string, ignore: readonly string[]) {
  return {
    symbol,
    ...(file ? { path: (await resolveToolPath(root, file, ignore)).path } : {}),
  };
}

type TrustedGitNexus = NonNullable<ToolContext["gitnexus"]>;

async function trustedGitNexus(ctx: ToolContext, root: string): Promise<TrustedGitNexus> {
  const config = ctx.gitnexus;
  if (config?.binding) {
    if (!config.binding.isUsable()) throw new Error("GitNexus snapshot unavailable");
    return config;
  }
  if (
    !config ||
    !isAbsolute(config.launcher) ||
    !isAbsolute(config.cwd) ||
    config.repo.length === 0 ||
    config.repo.length > MAX_REPO_IDENTITY_LENGTH
  )
    throw new Error("GitNexus trusted configuration unavailable");
  const [launcher, cwd] = await Promise.all([realpath(config.launcher), realpath(config.cwd)]);
  const [launcherStat, cwdStat] = await Promise.all([stat(launcher), stat(cwd)]);
  if (!launcherStat.isFile() || !cwdStat.isDirectory() || isWithin(root, launcher) || isWithin(root, cwd))
    throw new Error("GitNexus trusted configuration unavailable");
  return { launcher, cwd, repo: config.repo };
}

function isWithin(root: string, path: string): boolean {
  const pathFromRoot = relative(root, path);
  return (
    pathFromRoot === "" ||
    (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== ".." && !isAbsolute(pathFromRoot))
  );
}

async function callGitNexus(
  name: "impact" | "context",
  args: Record<string, unknown>,
  trusted: TrustedGitNexus,
  signal?: AbortSignal,
): Promise<string> {
  if (trusted.binding) {
    if (!trusted.binding.isUsable()) throw new Error("GitNexus snapshot unavailable");
    return trusted.binding.withSession(async (call) => normalizeResult(await call(name, args)), {
      ...(signal ? { signal } : {}),
      timeoutMs: SESSION_TIMEOUT_MS,
      maxOutputBytes: SESSION_OUTPUT_BYTES,
    });
  }
  return withMcpSession(
    {
      argv: ["node", trusted.launcher, "mcp"],
      cwd: trusted.cwd,
      timeoutMs: SESSION_TIMEOUT_MS,
      maxOutputBytes: SESSION_OUTPUT_BYTES,
    },
    async (call) => normalizeResult(await abortable(call(name, { ...args, repo: trusted.repo }), signal)),
  );
}

async function abortable<T>(value: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return value;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void value
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort))
      .catch(() => undefined);
  });
}

function normalizeResult(value: unknown): string {
  const content = value && typeof value === "object" ? (value as { content?: unknown }).content : undefined;
  if (!Array.isArray(content) || content.length !== 1) throw new Error("malformed GitNexus response");
  const item = content[0];
  if (
    !item ||
    typeof item !== "object" ||
    (item as { type?: unknown }).type !== "text" ||
    typeof (item as { text?: unknown }).text !== "string"
  )
    throw new Error("malformed GitNexus response");
  const bytes = Buffer.from((item as { text: string }).text);
  if (bytes.length > MAX_RESULT_BYTES) throw new Error("GitNexus response exceeded limit");
  try {
    return JSON.stringify(normalizeJson(JSON.parse(jsonPrefix(decodeBounded(bytes)))));
  } catch {
    throw new Error("malformed GitNexus response");
  }
}

function normalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalizeJson);
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, normalizeJson((value as Record<string, unknown>)[key])]),
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("aborted");
}

function failure(error: unknown, signal: AbortSignal | undefined, generic: string): ToolError {
  if (signal?.aborted || (error instanceof Error && error.message === "aborted"))
    return { ok: false, error: "aborted" };
  return { ok: false, error: generic };
}
