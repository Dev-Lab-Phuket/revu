import { type AskResult, askPr } from "../ask/service.ts";
import type { Config } from "../config.ts";
import {
  JsonEventSink,
  MAX_OUTPUT_EVENT_BYTES,
  type OutputEvent,
  type OutputFormat,
  outputEventSize,
  validateOutputEvent,
} from "../output/protocol.ts";
import { runSignalLifecycle } from "../runner/process.ts";
import type { ModelStats } from "../types.ts";

export interface AskJsonOutput {
  status: AskResult["status"];
  run_id: string;
  repo?: string;
  pr?: number;
  model?: string;
  base_sha?: string;
  head_sha?: string;
  answer: string;
  citations: AskResult["citations"];
  dropped_citations: number;
  uncited: boolean;
  answer_truncated: boolean;
  limitations: string[];
  usage: AskResult["usage"];
  usage_detail_complete?: boolean;
  cost_usd: number;
  cost_complete: boolean;
  message?: string;
  exit_code: AskResult["exitCode"];
}

type AskInput = {
  number: number;
  question: string;
  repo?: string;
  config: Config;
  modelOverrides?: Partial<ModelStats>;
  outputFormat: OutputFormat;
  stdout: (text: string) => void;
  signal?: AbortSignal;
};

export async function runAskCommand(input: AskInput): Promise<number> {
  if (!validPr(input.number)) {
    const result = refused(input.number);
    writeAsk(result, input.outputFormat, input.stdout);
    return result.exitCode;
  }
  let result: AskResult;
  const lifecycle = input.signal ? undefined : runSignalLifecycle();
  const signal = input.signal ?? lifecycle?.signal;
  try {
    const ask = askPr({ ...input, ...(signal ? { signal } : {}) });
    result = lifecycle ? await lifecycle.finalize(ask) : await ask;
  } catch {
    result = failed(input.number);
  }
  try {
    writeAsk(result, input.outputFormat, input.stdout);
    return result.exitCode;
  } catch {
    const fallback = failed(input.number);
    try {
      writeAsk(fallback, input.outputFormat, input.stdout);
    } catch {}
    return fallback.exitCode;
  }
}

export function askJson(result: AskResult): AskJsonOutput {
  return {
    status: result.status,
    run_id: result.runId ?? "ask",
    ...(result.repo === undefined ? {} : { repo: result.repo }),
    ...(validPr(result.pr) ? { pr: result.pr } : {}),
    ...(result.model === undefined ? {} : { model: result.model }),
    ...(result.base_sha === undefined ? {} : { base_sha: result.base_sha }),
    ...(result.head_sha === undefined ? {} : { head_sha: result.head_sha }),
    answer: result.answer,
    citations: result.citations,
    dropped_citations: result.dropped_citations,
    uncited: result.uncited,
    answer_truncated: result.answer_truncated,
    limitations: result.limitations,
    usage: result.usage,
    ...(result.usage_detail_complete === undefined
      ? {}
      : { usage_detail_complete: result.usage_detail_complete }),
    cost_usd: result.cost_usd,
    cost_complete: result.cost_complete,
    ...(result.message === undefined ? {} : { message: result.message }),
    exit_code: result.exitCode,
  };
}

export function writeAsk(result: AskResult, format: OutputFormat, stdout: (text: string) => void): void {
  const output = askJson(result);
  if (format === "text") {
    stdout(askText(output));
    return;
  }
  if (format === "json") {
    stdout(JSON.stringify(output));
    return;
  }
  const event: Extract<OutputEvent, { type: "ask.completed" }> = {
    ...output,
    type: "ask.completed",
    ts: new Date().toISOString(),
  };
  validateOutputEvent(event);
  if (outputEventSize(event) > MAX_OUTPUT_EVENT_BYTES) throw new Error("ask output event too large");
  new JsonEventSink({ runId: output.run_id, write: stdout }).emit(event);
}

function askText(output: AskJsonOutput): string {
  const lines =
    output.status === "completed"
      ? [output.answer]
      : [`Ask ${output.status}: ${output.message ?? output.limitations[0] ?? "unavailable"}`];
  if (output.citations.length) lines.push("Citations:", ...output.citations.map(citationText));
  if (output.head_sha) lines.push(`Head: ${output.head_sha}`);
  if (output.limitations.length) lines.push(`Limitations: ${output.limitations.join("; ")}`);
  const { input, cache_read, cache_write, output: outputTokens, reasoning, turns } = output.usage;
  lines.push(
    output.usage_detail_complete === false
      ? `Usage: prompt=${input + cache_read} completion=${outputTokens + reasoning} cache_read=unavailable reasoning=unavailable turns=${turns}; configured-price cost conservative, not an exact invoice`
      : `Usage: input=${input} cache_read=${cache_read} cache_write=${cache_write} output=${outputTokens} reasoning=${reasoning} turns=${turns}`,
  );
  lines.push(`Cost: $${output.cost_usd.toFixed(6)} (${output.cost_complete ? "complete" : "incomplete"})`);
  return lines.filter(Boolean).join("\n");
}

function citationText(citation: AskResult["citations"][number]): string {
  const range =
    citation.end_line === undefined || citation.end_line === citation.line
      ? `${citation.path}:${citation.line}`
      : `${citation.path}:${citation.line}-${citation.end_line}`;
  return citation.quote === undefined ? `- ${range}` : `- ${range} — ${citation.quote}`;
}

function validPr(pr: number): boolean {
  return Number.isInteger(pr) && pr >= 1;
}

function refused(pr: number): AskResult {
  return {
    ...failed(pr),
    status: "refused",
    exitCode: 2,
    message: "ask needs a PR",
    limitations: ["ask needs a PR"],
  };
}

function failed(pr: number): AskResult {
  return {
    status: "failed",
    exitCode: 1,
    pr,
    message: "ask output failed",
    answer: "",
    citations: [],
    dropped_citations: 0,
    uncited: true,
    answer_truncated: false,
    limitations: ["ask output failed"],
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    cost_usd: 0,
    cost_complete: false,
  };
}
