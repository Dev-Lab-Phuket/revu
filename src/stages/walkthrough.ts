import prompt from "../../prompts/walkthrough.md" with { type: "text" };
import { type StageAttemptCost, captureStageCosts, reportedCostAccumulator } from "../cost.ts";
import { type RunResult, type Runner, fatalRunCode, partialRun } from "../runner/runner.ts";
import type { ReviewInput } from "../types.ts";

export interface WalkthroughRow {
  path: string;
  change: string;
  reason: string;
}
export interface WalkthroughResult {
  attempt_costs?: StageAttemptCost[];
  rows?: WalkthroughRow[];
  usage: RunResult["usage"];
  tokens_est: number;
  attempts: number;
  usageComplete: boolean;
  cost_reported?: number;
  note?: string;
}
const zero = (): RunResult["usage"] => ({
  input: 0,
  cache_read: 0,
  cache_write: 0,
  output: 0,
  reasoning: 0,
  turns: 0,
});
export function parseWalkthrough(text: string, input: ReviewInput): WalkthroughRow[] | undefined {
  const raw = text.trim();
  const fenced = raw.match(/^```json\s*([\s\S]*?)```$/);
  try {
    const value: unknown = JSON.parse(fenced?.[1] ?? raw);
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).length !== 1 ||
      !("rows" in value)
    )
      return;
    const rows = (value as { rows?: unknown }).rows;
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 50) return;
    const paths = new Set(input.changed_files);
    const seen = new Set<string>();
    const clean = (v: unknown, cap: number) =>
      typeof v === "string"
        ? v
            // biome-ignore lint/suspicious/noControlCharactersInRegex: strips controls from model output.
            .replace(/[\x00-\x1f\x7f]+/g, " ")
            .trim()
            .slice(0, cap)
        : "";
    const out = rows.map((row) => {
      if (
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        Object.keys(row).sort().join(",") !== "change,path,reason"
      )
        throw new Error();
      const { path, change, reason } = row as Record<string, unknown>;
      const item = { path: clean(path, 10_000), change: clean(change, 200), reason: clean(reason, 200) };
      if (!item.path || !item.change || !item.reason || !paths.has(item.path) || seen.has(item.path))
        throw new Error();
      seen.add(item.path);
      return item;
    });
    return out.sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    return;
  }
}
export async function runWalkthrough(
  ...args: Parameters<typeof runWalkthroughInner>
): Promise<WalkthroughResult> {
  const [input, runner, model, comparison, options] = args;
  return captureStageCosts(
    runner,
    (tracked) => runWalkthroughInner(input, tracked, model, comparison, options),
    partialRun,
  );
}

async function runWalkthroughInner(
  input: ReviewInput,
  runner: Runner,
  model: string,
  comparison: string,
  options: { signal?: AbortSignal | undefined; timeoutMs: number },
): Promise<WalkthroughResult> {
  const cost = reportedCostAccumulator();
  try {
    const result = await runner.run({
      agent: "verifier",
      model,
      cwd: input.cwd,
      prompt: `${prompt.trim()}\n\n${comparison}`,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxTurns: 6,
    });
    cost.add(result.cost_reported);
    const rows = parseWalkthrough(result.text, input);
    return {
      usage: result.usage,
      tokens_est: result.tokens_est,
      attempts: 1,
      usageComplete: result.usageComplete !== false,
      ...(rows ? { rows } : { note: "walkthrough omitted: invalid response" }),
      ...(cost.cost_reported === undefined ? {} : { cost_reported: cost.cost_reported }),
    };
  } catch (error) {
    const partial = partialRun(error);
    if (options.signal?.aborted || fatalRunCode(error)) throw error;
    cost.add(partial?.cost_reported);
    return {
      usage: partial?.usage ?? zero(),
      tokens_est: 0,
      attempts: 1,
      usageComplete: false,
      ...(cost.cost_reported === undefined ? {} : { cost_reported: cost.cost_reported }),
      note: `walkthrough omitted: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
