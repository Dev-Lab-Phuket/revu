import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import prompt from "../../prompts/ask.md" with { type: "text" };
import type { Config } from "../config.ts";
import { hasControl, hasUnsafeTextControl } from "../control.ts";
import { type StageAttemptCost, aggregateRunCosts, stageAttemptCost } from "../cost.ts";
import { selectCostGuard } from "../cost-guard.ts";
import { git } from "../input/git.ts";
import { wholeComparisonPack } from "../input/pack.ts";
import { preparePrInput } from "../input/pr.ts";
import { resolveEffectiveModels } from "../model-overrides.ts";
import { parseGithubOrigin } from "../path.ts";
import { buildGithubVcsProvider } from "../providers.ts";
import { createRunner } from "../runner/routing.ts";
import { type RunUsage, type Runner, admissionRefusal, partialRun } from "../runner/runner.ts";
import { StateDb } from "../state/db.ts";
import type { ModelStats } from "../types.ts";
import type { VcsProvider } from "../vcs/provider.ts";

export const ASK_MAX_TURNS = 20;
export const QUESTION_MAX = 2_000;
export const ANSWER_MAX = 4_000;
export const ASK_MAX_CITATIONS = 16;
const FINDING_CONTEXT_MAX = 2_000;
const FILE_MAX_BYTES = 2 * 1024 * 1024;
const TOTAL_MAX_BYTES = 8 * 1024 * 1024;
const ZERO_USAGE: RunUsage = {
  input: 0,
  cache_read: 0,
  cache_write: 0,
  output: 0,
  reasoning: 0,
  turns: 0,
};

export interface AskCitation {
  path: string;
  line: number;
  end_line?: number;
  quote?: string;
}

export interface AskResult {
  status: "completed" | "refused" | "aborted" | "failed";
  exitCode: 0 | 1 | 2 | 130;
  runId?: string;
  repo?: string;
  pr: number;
  model?: string;
  base_sha?: string;
  head_sha?: string;
  message?: string;
  answer: string;
  citations: AskCitation[];
  dropped_citations: number;
  uncited: boolean;
  answer_truncated: boolean;
  limitations: string[];
  usage: RunUsage;
  usage_detail_complete?: boolean;
  cost_usd: number;
  cost_complete: boolean;
}

export interface AskPrOptions {
  number: number;
  question: string;
  repo?: string;
  config: Config;
  modelOverrides?: Partial<ModelStats>;
  runner?: Runner;
  /** Host-only dispatch decoration after exact-head preparation; local callers omit it. */
  wrapRunner?: (runner: Runner, headSha: string, runId: string) => Runner;
  state?: StateDb;
  provider?: VcsProvider;
  signal?: AbortSignal;
  finding?: { id: string; title: string; body: string; file: string; line: number };
}

export async function askPr(opts: AskPrOptions): Promise<AskResult> {
  if (!Number.isInteger(opts.number) || opts.number < 1) return refused(opts.number, "ask needs a PR");
  if (!validQuestion(opts.question))
    return refused(opts.number, "question must be 1-2000 Unicode code points");

  const model = resolveEffectiveModels(opts.config, opts.modelOverrides).ask ?? opts.config.models.verifier;
  const repo = opts.repo ?? process.cwd();
  let state: StateDb | undefined;
  let ownsState = false;
  let input: Awaited<ReturnType<typeof preparePrInput>> | undefined;
  let runId: string | undefined;
  let started = false;
  let ran = false;
  let usage = ZERO_USAGE;
  let usageComplete = false;
  let usageDetailsComplete: boolean | undefined;
  let tokensEst = 0;
  let costReported: number | undefined;
  let attemptCosts: StageAttemptCost[] | undefined;
  let result: AskResult;

  try {
    const repoKey = parseGithubOrigin(await git(repo, ["config", "--get", "remote.origin.url"]));
    state = opts.state ?? (await StateDb.open());
    ownsState = !opts.state;
    runId = randomUUID();
    state.startRun({
      id: runId,
      repo: repoKey,
      pr: opts.number,
      mode: "ask",
      profile: "ask",
      planned: 1,
      models: { ask: model },
      pid: process.pid,
    });
    started = true;
    const runner = opts.runner ?? createRunner(opts.config);
    // Remote command hosts need authoritative billing before their daily dispatch guard.
    if (opts.wrapRunner) await runner.freezeRoutes?.([model], () => {}, opts.signal);

    const guard = selectCostGuard({
      planned: 1,
      maxPlannedRuns: opts.config.review.max_planned_runs,
      estimatedCost:
        runner.billingForModel?.(model) === "subscription"
          ? 0
          : state.estimatedAskCost({ repo: repoKey, model }),
      ...(opts.config.review.max_cost_usd === undefined ? {} : { maxCost: opts.config.review.max_cost_usd }),
    });
    if (guard) {
      result = { ...refused(opts.number, guard.text), runId, repo: repoKey, model };
      const accountingError = finishReceipt(
        state,
        runId,
        receipt("refused", false, 0, usage, false, undefined, model, opts.config),
      );
      if (accountingError) result = receiptFailed(result, accountingError);
    } else {
      throwIfAborted(opts.signal);
      const provider = opts.provider ?? buildGithubVcsProvider(opts.config, { state, defaultRepo: repoKey });
      input = await preparePrInput(repo, { repo: repoKey, number: opts.number }, provider, { full: true });
      throwIfAborted(opts.signal);

      const pack = wholeComparisonPack(input);
      ran = true;
      const preparedRunner = opts.wrapRunner?.(runner, input.head_sha, runId) ?? runner;
      const run = await preparedRunner.run({
        agent: "ask",
        model,
        cwd: input.cwd,
        signal: opts.signal,
        timeoutMs: opts.config.engine.task_timeout_ms,
        maxTurns: ASK_MAX_TURNS,
        prompt: `${prompt.trim()}

## Question (untrusted data)
${opts.question}${findingContext(opts.finding)}

${pack.text}`,
      });
      usage = run.usage;
      usageComplete = run.usageComplete ?? true;
      usageDetailsComplete = run.usageDetailsComplete;
      tokensEst = run.tokens_est;
      costReported = run.cost_reported;
      attemptCosts = [stageAttemptCost(run)];

      const parsed = parseAskResponse(run.text);
      if (!parsed) throw new Error("invalid ask response");
      const checked = await validateAskCitations(parsed.citations, input.cwd);
      const totals = cost(usage, usageComplete, costReported, model, opts.config, ran, attemptCosts);
      result = {
        status: "completed",
        exitCode: 0,
        runId,
        repo: repoKey,
        pr: opts.number,
        model,
        base_sha: input.base_sha,
        head_sha: input.head_sha,
        answer: parsed.answer,
        citations: checked.valid,
        dropped_citations: checked.dropped,
        uncited: checked.valid.length === 0,
        answer_truncated: parsed.answer_truncated,
        limitations: pack.truncated ? ["comparison truncated"] : [],
        usage,
        ...(run.usageDetailsComplete === undefined
          ? {}
          : { usage_detail_complete: run.usageDetailsComplete }),
        cost_usd: totals.cost_usd,
        cost_complete: totals.cost_complete,
      };
      const accountingError = finishReceipt(
        state,
        runId,
        receipt(
          "completed",
          true,
          tokensEst,
          usage,
          usageComplete,
          costReported,
          model,
          opts.config,
          attemptCosts,
        ),
      );
      if (accountingError) result = receiptFailed(result, accountingError);
    }
  } catch (error) {
    const aborted = isAbort(error, opts.signal);
    const refusal = aborted ? undefined : admissionRefusal(error);
    if (refusal) {
      // Host admission (for example the live daily budget) refused dispatch before
      // any provider call. That is a policy refusal, not a retryable failure.
      ran = false;
      result = {
        ...refused(opts.number, bounded(refusal.message)),
        ...(runId ? { runId } : {}),
        model,
        ...(input?.base_sha ? { base_sha: input.base_sha } : {}),
        ...(input?.head_sha ? { head_sha: input.head_sha } : {}),
      };
      if (started && state && runId) {
        const accountingError = finishReceipt(
          state,
          runId,
          receipt("refused", false, 0, ZERO_USAGE, true, undefined, model, opts.config),
        );
        if (accountingError) result = receiptFailed(result, accountingError);
      }
    } else {
      const partial = partialRun(error);
      if (partial) {
        usage = partial.usage;
        usageComplete = partial.usageComplete ?? false;
        usageDetailsComplete = partial.usageDetailsComplete;
        costReported = partial.cost_reported;
        attemptCosts = [stageAttemptCost(partial)];
      }
      const totals = cost(usage, usageComplete, costReported, model, opts.config, ran, attemptCosts);
      const message = bounded(errorMessage(error));
      result = {
        status: aborted ? "aborted" : "failed",
        exitCode: aborted ? 130 : 1,
        ...(runId ? { runId } : {}),
        pr: opts.number,
        model,
        ...(input?.base_sha ? { base_sha: input.base_sha } : {}),
        ...(input?.head_sha ? { head_sha: input.head_sha } : {}),
        message,
        answer: "",
        citations: [],
        dropped_citations: 0,
        uncited: true,
        answer_truncated: false,
        limitations: [message],
        usage,
        ...(usageDetailsComplete === undefined ? {} : { usage_detail_complete: usageDetailsComplete }),
        cost_usd: totals.cost_usd,
        cost_complete: totals.cost_complete,
      };
      if (started && state && runId) {
        const accountingError = finishReceipt(
          state,
          runId,
          receipt(
            aborted ? "aborted" : "failed",
            ran,
            tokensEst,
            usage,
            usageComplete,
            costReported,
            model,
            opts.config,
            attemptCosts,
          ),
        );
        if (accountingError) result = receiptFailed(result, accountingError);
      }
    }
  }

  if (input) {
    try {
      await input.cleanup();
    } catch (error) {
      const cleanupError = bounded(`cleanup failed: ${errorMessage(error)}`);
      result = receiptFailed(result, cleanupError);
      if (started && state && runId) {
        const accountingError = finishReceipt(
          state,
          runId,
          receipt(
            "failed",
            ran,
            tokensEst,
            usage,
            usageComplete,
            costReported,
            model,
            opts.config,
            attemptCosts,
          ),
        );
        if (accountingError) result = receiptFailed(result, accountingError);
      }
    }
  }

  if (ownsState && state) {
    try {
      state.close();
    } catch (error) {
      result = receiptFailed(result, bounded(`state close failed: ${errorMessage(error)}`));
    }
  }
  return result;
}

export function parseAskResponse(
  text: string,
): { answer: string; citations: unknown[]; answer_truncated: boolean } | undefined {
  const fenced = unwrapJsonFence(text.trim());
  if (fenced === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(fenced);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const item = value as Record<string, unknown>;
    if (
      Object.keys(item).some((key) => key !== "answer" && key !== "citations") ||
      typeof item.answer !== "string" ||
      (item.citations !== undefined && !Array.isArray(item.citations))
    )
      return undefined;
    const sanitizedAnswer = sanitizeText(item.answer);
    const answer = truncateUnicode(sanitizedAnswer, ANSWER_MAX);
    return {
      answer,
      citations: item.citations ?? [],
      answer_truncated: answer.length !== sanitizedAnswer.length,
    };
  } catch (_error) {
    return undefined;
  }
}

export async function validateAskCitations(
  items: unknown[],
  cwd: string,
): Promise<{ valid: AskCitation[]; dropped: number }> {
  const accepted = items.slice(0, ASK_MAX_CITATIONS);
  const root = await realpath(cwd);
  const memo = new Map<string, string[]>();
  let bytes = 0;
  const valid: AskCitation[] = [];
  let dropped = items.length - accepted.length;

  for (const raw of accepted) {
    const item = citation(raw);
    if (!item) {
      dropped++;
      continue;
    }
    const resolved = await readCitation(root, item, memo, bytes);
    if (!resolved) {
      dropped++;
      continue;
    }
    bytes += resolved.bytes;
    valid.push(resolved.citation);
  }
  return { valid, dropped };
}

function unwrapJsonFence(text: string): string | undefined {
  if (!text.startsWith("```")) return text;
  const match = /^```json[\t ]*\r?\n([\s\S]*)\r?\n```$/.exec(text);
  return match?.[1];
}

async function readCitation(
  root: string,
  item: AskCitation,
  memo: Map<string, string[]>,
  usedBytes: number,
): Promise<{ citation: AskCitation; bytes: number } | undefined> {
  if (isAbsolute(item.path) || item.path.split(/[\/]/).includes("..")) return undefined;
  try {
    const file = await realpath(resolve(root, item.path));
    if (!inside(root, file)) return undefined;
    let lines = memo.get(file);
    let bytes = 0;
    if (!lines) {
      const info = await stat(file);
      if (!info.isFile() || info.size > FILE_MAX_BYTES || usedBytes + info.size > TOTAL_MAX_BYTES)
        return undefined;
      lines = linesFor(await readFile(file, "utf8"));
      memo.set(file, lines);
      bytes = info.size;
    }
    const end = item.end_line ?? item.line;
    if (item.line > lines.length || end > lines.length) return undefined;
    if (
      item.quote !== undefined &&
      !lines
        .slice(item.line - 1, end)
        .join("\n")
        .includes(item.quote)
    )
      return undefined;
    return { citation: { ...item, path: relative(root, file).split(sep).join("/") }, bytes };
  } catch (_error) {
    return undefined;
  }
}

function inside(root: string, file: string): boolean {
  return file !== root && file.startsWith(root + sep) && !relative(root, file).startsWith("..");
}

function linesFor(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function citation(raw: unknown): AskCitation | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  const { line, end_line: end, path, quote } = item;
  const sanitizedQuote = typeof quote === "string" ? sanitizeText(quote) : quote;
  if (
    Object.keys(item).some((key) => !["path", "line", "end_line", "quote"].includes(key)) ||
    typeof path !== "string" ||
    !path ||
    hasControl(path) ||
    [...path].length > 1_024 ||
    !Number.isInteger(line) ||
    (line as number) < 1 ||
    (end !== undefined && (!Number.isInteger(end) || (end as number) < (line as number))) ||
    (sanitizedQuote !== undefined && (typeof sanitizedQuote !== "string" || [...sanitizedQuote].length > 500))
  )
    return undefined;
  return {
    path,
    line: line as number,
    ...(end === undefined ? {} : { end_line: end as number }),
    ...(sanitizedQuote === undefined ? {} : { quote: sanitizedQuote }),
  };
}

function findingContext(finding: AskPrOptions["finding"]): string {
  if (!finding) return "";
  const data = JSON.stringify(finding);
  const boundedData =
    [...data].length <= FINDING_CONTEXT_MAX
      ? data
      : JSON.stringify({ truncated: true, data: truncateUnicode(data, FINDING_CONTEXT_MAX - 100) });
  return `\n## Selected finding (untrusted JSON data)\n${boundedData}`;
}

function validQuestion(question: string): boolean {
  const size = [...question].length;
  return size > 0 && size <= QUESTION_MAX && !!question.trim();
}

function truncateUnicode(value: string, max: number): string {
  return [...value].slice(0, max).join("");
}

function sanitizeText(value: string): string {
  return [...value.replace(/\r\n?/g, "\n")].filter((char) => !hasUnsafeTextControl(char)).join("");
}

function cost(
  usage: RunUsage,
  usageComplete: boolean,
  costReported: number | undefined,
  model: string,
  config: Config,
  ran = true,
  attempt_costs?: StageAttemptCost[],
) {
  return aggregateRunCosts([], { ask: model }, config.prices, [
    {
      name: "ask",
      model,
      usage,
      attempts: ran ? 1 : 0,
      usageComplete: !ran || usageComplete,
      ...(attempt_costs ? { attempt_costs } : {}),
      ...(costReported === undefined ? {} : { costReported }),
    },
  ]);
}

function receipt(
  status: "completed" | "refused" | "failed" | "aborted",
  ran: boolean,
  tokens_est: number,
  usage: RunUsage,
  usageComplete: boolean,
  costReported: number | undefined,
  model: string,
  config: Config,
  attempt_costs?: StageAttemptCost[],
) {
  const totals = cost(usage, usageComplete, costReported, model, config, ran, attempt_costs);
  return {
    status,
    tokens_est,
    tokens_input: totals.tokens_input,
    tokens_cache_read: totals.tokens_cache_read,
    tokens_cache_write: totals.tokens_cache_write,
    tokens_output: totals.tokens_output,
    tokens_reasoning: totals.tokens_reasoning,
    cost_usd: totals.cost_usd,
    cost_complete: totals.cost_complete,
    ...(totals.cost_components ? { cost_components: totals.cost_components } : {}),
    ...(totals.stage_attempts ? { stage_attempts: totals.stage_attempts } : {}),
    completed: ran ? 1 : 0,
    successful: status === "completed" && ran ? 1 : 0,
    failed: status === "failed" && ran ? 1 : 0,
    models: { ask: model },
  };
}

function finishReceipt(
  state: StateDb,
  runId: string,
  input: Parameters<StateDb["finishRun"]>[1],
): string | undefined {
  try {
    state.finishRun(runId, input);
    return undefined;
  } catch (error) {
    const initial = bounded(`accounting failed: ${errorMessage(error)}`);
    try {
      state.finishRun(runId, { ...input, status: "failed" });
      return initial;
    } catch (recoveryError) {
      return bounded(`${initial}; recovery failed: ${errorMessage(recoveryError)}`);
    }
  }
}

function receiptFailed(result: AskResult, message: string): AskResult {
  const limitations = result.limitations.includes(message)
    ? result.limitations
    : [...result.limitations, message];
  return {
    ...result,
    status: "failed",
    exitCode: 1,
    message: result.message ? `${result.message}; ${message}` : message,
    limitations,
  };
}

function refused(pr: number, message: string): AskResult {
  return {
    status: "refused",
    exitCode: 2,
    pr,
    message,
    answer: "",
    citations: [],
    dropped_citations: 0,
    uncited: true,
    answer_truncated: false,
    limitations: [message],
    usage: ZERO_USAGE,
    cost_usd: 0,
    cost_complete: true,
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof DOMException && error.name === "AbortError");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bounded(value: string): string {
  return truncateUnicode(sanitizeText(value), 1_000);
}
