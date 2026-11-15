import { createHash } from "node:crypto";
import prompt from "../../prompts/gate.md" with { type: "text" };
import {
  type StageAttemptCost,
  captureStageCosts,
  reportedCostAccumulator,
  stageAttemptCost,
} from "../cost.ts";
import {
  RunFailure,
  type RunFailureDiagnostic,
  type RunResult,
  type Runner,
  fatalRunCode,
  partialRun,
  taskRunFailure,
} from "../runner/runner.ts";
import type { RiskEntry } from "../types.ts";
import type { DecisionCoordinator } from "./decision-coordinator.ts";

export type GateTreatment = "full" | "light" | "skip";
export type GateMode = "off" | "shadow" | "on";
export type GateDecisionSource = "floor" | "memo" | "model" | "decision" | "unavailable";

export interface GateVerdict {
  repo: string;
  path: string;
  blob_id: string;
  model: string;
  prompt_hash: string;
  diff_hash: string;
  treatment: GateTreatment;
  reason: string;
  source: GateDecisionSource;
  decided_at: string;
}
export interface GateStore {
  lookupGateVerdict(
    input: Pick<GateVerdict, "repo" | "path" | "blob_id" | "model" | "prompt_hash" | "diff_hash">,
  ): Omit<GateVerdict, "source"> | null;
  upsertGateVerdict(input: GateVerdict): void;
}
export interface GateFile {
  path: string;
  blob_id?: string | undefined;
  diff_hash: string;
  classification: "source" | "test" | "mixed";
  added: number;
  removed: number;
  hunk_headers: string[];
  changed_lines: string[];
  total_changed_lines: number;
  truncated: boolean;
  risk: RiskEntry[];
  rule_ids: string[];
  security: boolean;
  open_finding: boolean;
  new_source: boolean;
}
export interface GateTaskCounts {
  planned: number;
  completed: number;
  successful: number;
  failed: number;
}
export interface GateBatchFailure extends RunFailureDiagnostic {
  stage: "gate";
  task_id: string;
  model: string;
}
export interface GateResult {
  failure?: GateBatchFailure;
  attempt_costs?: StageAttemptCost[];
  verdicts: GateVerdict[];
  planned: number;
  skipped: number;
  light: number;
  memo_hits: number;
  task_counts: GateTaskCounts;
  usage: RunResult["usage"];
  tokens_est: number;
  cost_reported?: number | undefined;
  usageComplete: boolean;
  diagnostics: string[];
}
/** Terminal stage failure retains all completed batches for CLI checkpoints. */
class GateFailure extends RunFailure {
  constructor(
    readonly result: GateResult,
    cause: unknown,
  ) {
    super(
      result.failure
        ? `gate stopped (${[result.failure.fatal_code, result.failure.transport_code, result.failure.protocol_origin, result.failure.protocol_event, result.failure.http_status].filter((value) => value !== undefined).join(", ")})`
        : "gate stopped",
      {
        usage: result.usage,
        steps: result.usage.turns,
        usageComplete: false,
        ...(result.cost_reported === undefined ? {} : { cost_reported: result.cost_reported }),
      },
      cause instanceof Error ? cause : undefined,
      fatalRunCode(cause),
    );
  }
}
export function partialGate(error: unknown): GateResult | undefined {
  return error instanceof GateFailure ? error.result : undefined;
}

export interface GateFilesInput {
  paths: string[];
  hunks: { file: string; text: string; added_lines: number[] }[];
  classifications: Record<string, "source" | "test" | "docs" | "config" | undefined>;
  blobs?: ReadonlyMap<string, string>;
  risk: RiskEntry[];
  rules: ReadonlyMap<string, { rule_id: string }[]>;
  securityPaths?: ReadonlySet<string>;
  openFindingPaths?: ReadonlySet<string>;
  newFiles?: ReadonlySet<string>;
}

const MAX_FILES = 40;
const MAX_BYTES = 60 * 1024;
const MAX_LINES = 60;
const PAYLOAD_TOO_LARGE = "gate payload exceeds byte limit";
export function gateFiles(input: GateFilesInput): GateFile[] {
  return input.paths.flatMap((path) => {
    const sourceClassification = input.classifications[path];
    if (sourceClassification === "docs" || sourceClassification === "config") return [];
    const classification: GateFile["classification"] = sourceClassification ?? "mixed";
    const hunks = input.hunks.filter((hunk) => hunk.file === path);
    const lines = hunks.flatMap((hunk) => hunk.text.split("\n"));
    const changed_lines = lines
      .filter((line) => line.startsWith("+") || line.startsWith("-"))
      .map((line) => line.slice(1));
    const blob_id = input.blobs?.get(path);
    const file = {
      path,
      ...(blob_id ? { blob_id } : {}),
      classification,
      added: new Set(hunks.flatMap((hunk) => hunk.added_lines)).size,
      removed: lines.filter((line) => line.startsWith("-")).length,
      hunk_headers: hunks.map((hunk) => hunk.text.split("\n")[0] ?? ""),
      changed_lines,
      total_changed_lines: changed_lines.length,
      truncated: changed_lines.length > MAX_LINES,
      risk: input.risk.filter((entry) => entry.file === path),
      rule_ids: (input.rules.get(path) ?? []).map((rule) => rule.rule_id),
      security: input.securityPaths?.has(path) ?? false,
      open_finding: input.openFindingPaths?.has(path) ?? false,
      new_source: classification === "source" && (input.newFiles?.has(path) ?? false),
    };
    return [{ ...file, diff_hash: gateDiffHash(file) }];
  });
}

export async function gatePrompt(): Promise<string> {
  return prompt;
}
export function gatePromptHash(prompt: string, signature: string): string {
  return createHash("sha256").update(prompt).update("\0").update(signature).digest("hex");
}

export function gateDiffHash(file: Omit<GateFile, "diff_hash">): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        path: file.path,
        classification: file.classification,
        added: file.added,
        removed: file.removed,
        hunk_headers: file.hunk_headers,
        changed_lines: file.changed_lines,
        total_changed_lines: file.total_changed_lines,
        truncated: file.truncated,
        risk: file.risk,
        rule_ids: file.rule_ids,
        security: file.security,
        open_finding: file.open_finding,
        new_source: file.new_source,
      }),
    )
    .digest("hex");
}
export function gateFloor(file: GateFile, prompt?: string): string | undefined {
  if (file.security) return "security path";
  if (file.risk.some((entry) => entry.priority === "high")) return "high risk";
  if (file.open_finding) return "open posted finding";
  if (file.removed > 0 && file.added === 0) return "removal-only file";
  if (file.new_source && file.added > 400) return "new source >400 added lines";
  if (prompt && Buffer.byteLength(render(prompt, [file])) > MAX_BYTES) return PAYLOAD_TOO_LARGE;
}

export interface GatePlan extends GateResult {
  batches: GateFile[][];
  prompt: string;
  prompt_hash: string | null;
  decisionRows: Map<string, string | null>;
}

export function emptyGatePlan(): GatePlan {
  return { ...emptyGateResult(), batches: [], prompt: "", prompt_hash: null, decisionRows: new Map() };
}

export function gateTreatments(
  verdicts: readonly GateVerdict[],
  reviewGate: boolean,
): Map<string, GateTreatment> {
  return new Map(
    verdicts
      .filter((verdict) => reviewGate || verdict.source === "decision")
      .map((verdict) => [verdict.path, verdict.treatment]),
  );
}

export function mergeGateTaskCounts(counts: GateTaskCounts, gate: GateResult): GateTaskCounts {
  return {
    planned: counts.planned + gate.task_counts.planned,
    completed: counts.completed + gate.task_counts.completed,
    successful: counts.successful + gate.task_counts.successful,
    failed: counts.failed + gate.task_counts.failed,
  };
}

export async function planGate(
  input: Omit<Parameters<typeof runGate>[0], "runner" | "cwd">,
): Promise<GatePlan> {
  const enabled = input.mode !== "off" || !!input.decision;
  if (!enabled || input.force || !["standard", "quick"].includes(input.profile)) return emptyGatePlan();
  const prompt = await gatePrompt();
  const prompt_hash = input.engineSignature ? gatePromptHash(prompt, input.engineSignature) : null;
  const verdicts: GateVerdict[] = [];
  const pending: GateFile[] = [];
  const decisionRows = new Map<string, string | null>();
  const diagnostics: string[] = [];
  let memo_hits = 0;
  let usageComplete = true;

  for (const file of input.files) {
    if (input.signal?.aborted) {
      verdicts.push(verdict(input, file, prompt_hash ?? "", "full", "gate unavailable", "unavailable"));
      usageComplete = false;
      continue;
    }
    const floor = gateFloor(file, prompt);
    if (floor) {
      verdicts.push(verdict(input, file, prompt_hash ?? "", "full", floor, "floor"));
      continue;
    }
    let memo: Omit<GateVerdict, "source"> | null = null;
    if (prompt_hash !== null && file.blob_id)
      try {
        memo = input.store.lookupGateVerdict({
          repo: input.repo,
          path: file.path,
          blob_id: file.blob_id,
          model: input.model,
          prompt_hash,
          diff_hash: file.diff_hash,
        });
      } catch {
        diagnostics.push(`Gate verdict memo not read: ${file.path.slice(0, 200)}`);
      }
    const memoTreatment = memo && reconcileTreatment(file, memo.treatment, "memo");
    const safeMemo =
      memo && memoTreatment
        ? verdict(
            input,
            file,
            prompt_hash ?? "",
            memoTreatment.treatment,
            memoTreatment.reason ?? memo.reason,
            "memo",
          )
        : undefined;
    if (safeMemo && safeMemo.treatment !== memo?.treatment && file.blob_id)
      try {
        input.store.upsertGateVerdict(safeMemo);
      } catch {
        diagnostics.push(`Gate verdict memo not persisted: ${safeMemo.path.slice(0, 200)}`);
      }
    if (safeMemo && input.decision?.effectiveMode("gate") === "active") {
      verdicts.push(safeMemo);
      memo_hits++;
      continue;
    }
    const decision = await input.decision?.ask("gate", file.path, payload(file), input.signal);
    if (input.signal?.aborted) {
      verdicts.push(verdict(input, file, prompt_hash ?? "", "full", "gate unavailable", "unavailable"));
      usageComplete = false;
      continue;
    }
    if (safeMemo) {
      verdicts.push(safeMemo);
      memo_hits++;
      input.decision?.label(decision?.rowId ?? null, safeMemo.treatment, "memo");
      continue;
    }
    const treatment = decisionTreatment(decision?.answer, input.decisionThreshold ?? 0.9);
    if (treatment && reconcileTreatment(file, treatment, "decision")) {
      verdicts.push(verdict(input, file, prompt_hash ?? "", treatment, "decision model", "decision"));
      input.decision?.markUsed(decision?.rowId ?? null);
      continue;
    }
    if (input.mode !== "off" && input.available !== false && prompt_hash !== null) {
      pending.push(file);
      decisionRows.set(file.path, decision?.rowId ?? null);
    } else verdicts.push(verdict(input, file, prompt_hash ?? "", "full", "gate unavailable", "unavailable"));
  }
  const planned = batches(pending, prompt);
  return {
    verdicts,
    planned: planned.length,
    skipped: verdicts.filter((item) => item.treatment === "skip").length,
    light: verdicts.filter((item) => item.treatment === "light").length,
    memo_hits,
    tokens_est: 0,
    cost_reported: undefined,
    usage: zeroUsage(),
    task_counts: { planned: planned.length, completed: 0, successful: 0, failed: 0 },
    usageComplete,
    batches: planned,
    prompt,
    prompt_hash,
    decisionRows,
    diagnostics,
  };
}

export async function executeGate(...args: Parameters<typeof executeGateInner>): Promise<GateResult> {
  const [plan, input] = args;
  return captureStageCosts(
    input.runner,
    (runner) => executeGateInner(plan, { ...input, runner }),
    partialGate,
  );
}

async function executeGateInner(
  plan: GatePlan,
  input: Pick<
    Parameters<typeof runGate>[0],
    "repo" | "cwd" | "model" | "runner" | "store" | "signal" | "decision"
  > & {
    onBatchComplete?: (event: {
      index: number;
      total: number;
      task_id: string;
      failure?: GateBatchFailure;
      usage: RunResult["usage"];
      tokens_est: number;
      usageComplete: boolean;
      /** Only this batch, never the cumulative stage accounting. */
      attempt_costs: StageAttemptCost[];
      failed: boolean;
    }) => void;
  },
): Promise<GateResult> {
  const verdicts = [...plan.verdicts];
  const usage = zeroUsage();
  let usageComplete = plan.usageComplete;
  let tokens_est = plan.tokens_est ?? 0;
  const diagnostics = [...plan.diagnostics];
  const reportedCost = reportedCostAccumulator();
  const task_counts: GateTaskCounts = { planned: plan.planned, completed: 0, successful: 0, failed: 0 };
  let failure: GateBatchFailure | undefined;
  const snapshot = (): GateResult => ({
    ...(failure ? { failure } : {}),
    verdicts,
    planned: plan.planned,
    task_counts,
    skipped: verdicts.filter((item) => item.treatment === "skip").length,
    light: verdicts.filter((item) => item.treatment === "light").length,
    memo_hits: plan.memo_hits,
    tokens_est,
    cost_reported: reportedCost.cost_reported,
    usage,
    usageComplete,
    diagnostics,
  });
  for (const [batchIndex, batch] of plan.batches.entries()) {
    if (input.signal?.aborted) {
      usageComplete = false;
      for (const file of batch)
        verdicts.push(
          verdict(input, file, plan.prompt_hash ?? "", "full", "gate unavailable", "unavailable"),
        );
      continue;
    }
    let rows: GateRow[] | undefined;
    const batchUsage = zeroUsage();
    let batchTokensEst = 0;
    let batchAttempt: StageAttemptCost;
    let failed = true;
    let classification: RunFailureDiagnostic = { reason_code: "invalid_response" };
    let batchFailure: GateBatchFailure | undefined;
    let fatalError: unknown;
    try {
      const result = await input.runner.run({
        agent: "gate",
        prompt: render(plan.prompt, batch),
        cwd: input.cwd,
        model: input.model,
        maxTurns: 1,
        signal: input.signal,
      });
      batchAttempt = stageAttemptCost(result, input.signal?.aborted);
      addUsage(usage, result.usage);
      addUsage(batchUsage, result.usage);
      reportedCost.add(result.cost_reported);
      tokens_est += result.tokens_est ?? 0;
      batchTokensEst += result.tokens_est ?? 0;
      task_counts.completed++;
      if (input.signal?.aborted) {
        classification = { reason_code: "aborted" };
        task_counts.failed++;
        usageComplete = false;
      } else {
        rows = parse(result.text, batch);
        if (result.usageComplete === false) rows = undefined;
        if (result.usageComplete === false) classification = { reason_code: "incomplete_usage" };
        if (rows && (result.usageComplete ?? true)) task_counts.successful++;
        if (rows && (result.usageComplete ?? true)) failed = false;
        else task_counts.failed++;
        usageComplete &&= result.usageComplete ?? true;
      }
    } catch (error) {
      if (fatalRunCode(error)) fatalError = error;
      classification = taskRunFailure(error, input.signal?.aborted);
      const partial = partialRun(error);
      batchAttempt = stageAttemptCost(partial, true);
      if (partial) addUsage(usage, partial.usage);
      if (partial) addUsage(batchUsage, partial.usage);
      reportedCost.add(partial?.cost_reported);
      task_counts.completed++;
      task_counts.failed++;
      usageComplete = false;
    }
    const task_id = `gate:${createHash("sha256")
      .update(
        JSON.stringify([
          "gate-batch-v1",
          input.repo,
          input.model,
          plan.prompt_hash,
          batchIndex,
          batch.map((file) => [file.path, file.blob_id ?? null, file.diff_hash]),
        ]),
      )
      .digest("hex")}`;
    if (failed) batchFailure = { stage: "gate", task_id, model: input.model, ...classification };
    if (fatalRunCode(fatalError)) failure = batchFailure;
    input.onBatchComplete?.({
      task_id,
      ...(batchFailure ? { failure: batchFailure } : {}),
      index: batchIndex + 1,
      total: plan.batches.length,
      usage: batchUsage,
      tokens_est: batchTokensEst,
      usageComplete: batchAttempt.usage_complete ?? false,
      attempt_costs: [batchAttempt],
      failed,
    });
    if (fatalRunCode(fatalError)) throw new GateFailure(snapshot(), fatalError);
    for (const file of batch) {
      const row = rows?.find((item) => item.path === file.path);
      const reconciled = row && reconcileTreatment(file, row.treatment, "model");
      let value: GateVerdict;
      if (row && reconciled)
        value = verdict(
          input,
          file,
          plan.prompt_hash ?? "",
          reconciled.treatment,
          reconciled.reason ?? row.reason,
          "model",
        );
      else value = verdict(input, file, plan.prompt_hash ?? "", "full", "gate unavailable", "unavailable");
      verdicts.push(value);
      if (row) input.decision?.label(plan.decisionRows.get(file.path) ?? null, value.treatment, "model");
      if (row && reconciled && file.blob_id && plan.prompt_hash !== null)
        try {
          input.store.upsertGateVerdict(value);
        } catch {
          diagnostics.push(`Gate verdict memo not persisted: ${value.path.slice(0, 200)}`);
        }
    }
  }
  return snapshot();
}

export async function runGate(input: {
  mode: GateMode;
  profile: string;
  force?: boolean;
  repo: string;
  cwd: string;
  model: string;
  files: GateFile[];
  runner: Runner;
  store: GateStore;
  signal?: AbortSignal;
  available?: boolean;
  engineSignature?: string | null;
  decision?: DecisionCoordinator;
  decisionThreshold?: number;
}): Promise<GateResult> {
  const plan = await planGate(input);
  return executeGate(plan, input);
}

type GateRow = { path: string; treatment: GateTreatment; reason: string };
function decisionTreatment(
  answer: { probs: Record<string, number> } | { p_true: number } | null | undefined,
  threshold: number,
): GateTreatment | undefined {
  if (!answer || !("probs" in answer)) return;
  const choices = Object.entries(answer.probs).filter(([choice]) =>
    ["full", "light", "skip"].includes(choice),
  );
  const top = choices.sort((a, b) => b[1] - a[1])[0];
  return top && choices.filter(([, confidence]) => confidence === top[1]).length === 1 && top[1] >= threshold
    ? (top[0] as GateTreatment)
    : undefined;
}

function reconcileTreatment(
  file: GateFile,
  treatment: GateTreatment,
  source: "decision" | "memo" | "model",
): { treatment: GateTreatment; reason?: string } | undefined {
  if (!file.truncated || treatment !== "skip") return { treatment };
  if (source === "decision") return;
  return { treatment: "full", reason: "skip not allowed on truncated diff" };
}
function emptyGateResult(): GateResult {
  return {
    verdicts: [],
    planned: 0,
    skipped: 0,
    light: 0,
    memo_hits: 0,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    tokens_est: 0,
    cost_reported: undefined,
    usage: zeroUsage(),
    usageComplete: true,
    diagnostics: [],
  };
}

function verdict(
  input: { repo: string; model: string },
  file: GateFile,
  prompt_hash: string,
  treatment: GateTreatment,
  reason: string,
  source: GateDecisionSource,
): GateVerdict {
  return {
    repo: input.repo,
    path: file.path,
    blob_id: file.blob_id ?? "",
    model: input.model,
    prompt_hash,
    diff_hash: file.diff_hash,
    treatment,
    reason: reason.slice(0, 120),
    source,
    decided_at: new Date().toISOString(),
  };
}
function batches(files: GateFile[], prompt: string): GateFile[][] {
  const output: GateFile[][] = [];
  let batch: GateFile[] = [];
  for (const file of files) {
    if (
      batch.length &&
      (batch.length === MAX_FILES || Buffer.byteLength(render(prompt, [...batch, file])) > MAX_BYTES)
    ) {
      output.push(batch);
      batch = [];
    }
    batch.push(file);
  }
  if (batch.length) output.push(batch);
  return output;
}
function payload(file: GateFile) {
  return {
    path: file.path,
    classification: file.classification,
    added: file.added,
    removed: file.removed,
    changed_line_count: file.total_changed_lines,
    total_changed_lines: file.total_changed_lines,
    truncated: file.truncated,
    hunk_headers: file.hunk_headers,
    changed_lines: file.changed_lines.slice(0, MAX_LINES),
    risk: file.risk,
    rule_ids: file.rule_ids,
  };
}
function render(prompt: string, files: GateFile[]): string {
  return `${prompt.trim()}\n\n${JSON.stringify(files.map(payload))}`;
}
function parse(text: string, files: GateFile[]): GateRow[] | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value) || value.length !== files.length) return;
    const paths = new Set(files.map((file) => file.path));
    const seen = new Set<string>();
    if (!value.every((row) => validRow(row, paths, seen))) return;
    return value as GateRow[];
  } catch {}
}
function validRow(row: unknown, paths: Set<string>, seen: Set<string>): row is GateRow {
  if (!row || typeof row !== "object" || Object.keys(row).length !== 3) return false;
  const item = row as Partial<GateRow>;
  if (typeof item.path !== "string" || !paths.has(item.path) || seen.has(item.path)) return false;
  if (!validReason(item.reason)) return false;
  if (!item.treatment || !["full", "light", "skip"].includes(item.treatment)) return false;
  seen.add(item.path);
  return true;
}
function validReason(reason: unknown): reason is string {
  return (
    typeof reason === "string" &&
    reason.length > 0 &&
    Buffer.byteLength(reason, "utf8") <= 120 &&
    ![...reason].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  );
}
function zeroUsage(): RunResult["usage"] {
  return { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
}
function addUsage(target: RunResult["usage"], source: RunResult["usage"]): void {
  for (const key of ["input", "cache_read", "cache_write", "output", "reasoning", "turns"] as const)
    target[key] += source[key];
}
