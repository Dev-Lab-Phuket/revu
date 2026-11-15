import { isAbsolute } from "node:path";
import fixPrompt from "../../prompts/fix.md" with { type: "text" };
import { hasControl, hasUnsafeTextControl } from "../control.ts";
import type { RunUsage, Runner, WriteScope } from "../runner/runner.ts";

export const FIXER_MAX_TURNS = 40;
export { fixPrompt };

export interface FixerRunMetadata {
  usage: RunUsage;
  steps: number;
  timed_out?: boolean;
  usageComplete?: boolean;
  finalized_after_cap?: boolean;
  billing?: "api" | "subscription";
}

export interface RunFixerOptions {
  runner: Runner;
  cwd: string;
  prompt: string;
  model?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  writeScope?: WriteScope;
}

export async function runFixer({
  runner,
  cwd,
  prompt,
  model,
  timeoutMs,
  signal,
  writeScope,
}: RunFixerOptions): Promise<FixerRunMetadata> {
  if (!isSafeCwd(cwd)) throw new Error("fixer cwd must be an absolute, non-empty path");
  if (!prompt.trim() || hasUnsafeTextControl(prompt))
    throw new Error("fixer prompt must be non-empty and safe");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("fixer timeout must be a positive integer");

  const result = await runner.run({
    agent: "fixer",
    cwd,
    prompt,
    ...(model === undefined ? {} : { model }),
    timeoutMs,
    maxTurns: FIXER_MAX_TURNS,
    ...(signal === undefined ? {} : { signal }),
    ...(writeScope === undefined ? {} : { writeScope }),
  });
  return {
    usage: result.usage,
    steps: result.steps,
    ...(result.timed_out === undefined ? {} : { timed_out: result.timed_out }),
    ...(result.usageComplete === undefined ? {} : { usageComplete: result.usageComplete }),
    ...(result.finalized_after_cap === undefined ? {} : { finalized_after_cap: result.finalized_after_cap }),
    ...(result.billing === undefined ? {} : { billing: result.billing }),
  };
}

function isSafeCwd(cwd: string): boolean {
  return !!cwd && cwd === cwd.trim() && isAbsolute(cwd) && !hasControl(cwd);
}
