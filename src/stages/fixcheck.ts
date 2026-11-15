import { randomUUID } from "node:crypto";
import verifyFixPrompt from "../../prompts/verify-fix.md" with { type: "text" };
import { type StageAttemptCost, captureStageCosts, reportedCostAccumulator } from "../cost.ts";
import { type LineMapResult, mapBlobToBlob, mapOldToNew } from "../diff/map.ts";
import { findingFromThread, isRevuAuthored } from "../feedback/threads.ts";
import { isGitObjectId, listGitTreeBlobs } from "../input/git.ts";
import type { MemoryProvider } from "../memory/provider.ts";
import {
  type RunResult,
  type RunTelemetry,
  type Runner,
  fatalRunCode,
  partialRun,
} from "../runner/runner.ts";
import type { FeedbackState, StateDb } from "../state/db.ts";
import type { Finding, TaskCounts } from "../types.ts";
import {
  type PrRef,
  type ReviewThread,
  type VcsProvider,
  isResolvePermissionError,
  stripAgentPrompt,
} from "../vcs/provider.ts";
import {
  type DocumentationContributor,
  type DocumentationInventoryResult,
  documentationCandidateDigest,
  documentationPromptProjection,
  documentationReceiptDigest,
  qualifyDocumentation,
} from "./documentation.ts";
import { extractFencedJson } from "./json-fence.ts";
import { type VerifyVerdict, documentationUpdate, validateDocumentationVerdicts } from "./verify.ts";

type VerdictStatus = "fixed" | "still_present" | "moved" | "unsure";
export interface FixCheckCandidate {
  finding: FeedbackState;
  thread: ReviewThread;
  path: string;
  line: number;
  newPath: string;
  newLine: number;
  description: string;
  newBlob?: string;
}
export interface FixCheckOutcome {
  fingerprint: string;
  status: "unchanged" | "fixed" | "still_present" | "moved" | "unsure" | "skipped";
  reason?: string;
  file?: string;
  line?: number;
}
export interface FixCheckStageResult {
  attempt_costs?: StageAttemptCost[];
  fixed: number;
  still_open: number;
  unsure: number;
  fix_checks: number;
  tokens_est: number;
  cached_input_tokens: number;
  steps: number;
  attempts: number;
  usage: RunResult["usage"];
  usageComplete: boolean;
  cost_reported?: number;
  outcomes: FixCheckOutcome[];
  diagnostics: string[];
  documentation: DocumentationInventoryResult | undefined;
  documentation_assessments: number;
  documentation_task_diagnostics: string[];
  task_counts: TaskCounts;
}

class FixCheckFailure extends Error {
  constructor(
    readonly partial: FixCheckStageResult,
    cause: unknown,
    aborted: boolean,
  ) {
    super(msg(cause), { cause });
    this.name = aborted ? "AbortError" : "FixCheckFailure";
    this.partial = snapshot(partial) as FixCheckStageResult;
  }
}

/** Extract fix-check evidence from this invocation's failure wrapper. */
export function partialFixCheck(error: unknown): FixCheckStageResult | undefined {
  return error instanceof FixCheckFailure ? error.partial : undefined;
}

class FixCheckBatchAbort extends Error {
  constructor(
    readonly partial: VerifyResult,
    cause: unknown,
  ) {
    super(msg(cause), { cause });
  }
}
export interface FixCheckOptions {
  repoPath: string;
  repo: string;
  prNumber: number;
  oldSha: string;
  newSha: string;
  provider: VcsProvider;
  ref: PrRef;
  state: StateDb;
  runner: Runner;
  model: string;
  shouldApplyEffects: boolean;
  /** Execution dispatch fence, rechecked immediately before remote comment/thread writes. */
  onBeforePost?: (() => void) | undefined;
  memory?: MemoryProvider | undefined;
  expectedBotLogin?: string | undefined;
  /** Internal stage-level feedback lease owner. */
  effectOwner?: string | undefined;
  signal?: AbortSignal | undefined;
  openFindings?: FeedbackState[];
  currentHeadBlobs?: ReadonlyMap<string, string>;
  /** Recheck open findings even when their observed file content is unchanged. */
  fresh?: boolean | undefined;
  telemetry?: RunTelemetry | undefined;
  /** Optional untrusted Lane-A inventory; only qualified rationale may apply. */
  documentation?: DocumentationInventoryResult | undefined;
  /** Disable model fix verification without bypassing pending effects or mapping. */
  verify?: boolean | undefined;
}

/** Number of model batches remaining after pure blob-identity shortcuts. */
export function plannedFixCheckModelTasks(
  open: readonly FeedbackState[],
  currentHeadBlobs?: ReadonlyMap<string, string>,
): number {
  const changed = open.filter((finding) => {
    if (finding.fix_pending_effect) return false;
    const blob = finding.current_blob;
    const path = finding.current_path ?? finding.file;
    return !isGitObjectId(blob) || currentHeadBlobs?.get(path) !== blob;
  });
  return Math.ceil(changed.length / 5);
}
type EffectContext = { threads: Map<string, ReviewThread>; refreshed: boolean; available: boolean };

function effectContext(threads: ReviewThread[], available: boolean): EffectContext {
  return {
    threads: new Map(threads.map((thread) => [thread.fingerprint ?? thread.id, thread])),
    refreshed: false,
    available,
  };
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object") {
    for (const child of Object.values(value as object)) deepFreeze(child);
    Object.freeze(value);
  }
  return value as Readonly<T>;
}

function snapshot<T>(value: T): Readonly<T> {
  return deepFreeze(structuredClone(value));
}

export type PreparedFixCheckCandidate = Readonly<{
  fingerprint: string;
  finding: Readonly<Finding>;
  state: Readonly<FeedbackState>;
  thread: Readonly<ReviewThread>;
  task_id: string;
  path: string;
  line: number;
  new_path: string;
  new_line: number;
  new_blob?: string;
  description: string;
  old_excerpt: string;
  new_excerpt: string;
  next_start: number;
  next_end: number;
  pending?: PreparedPending;
}>;

type PreparedPending = Readonly<{
  action: "fixed:reply" | "fixed:resolve" | "still_present:reply";
  sha: string;
  stale: boolean;
  trusted_marker?: boolean;
}>;

type PreparedFixCheckDeterministic = Readonly<{
  fingerprint: string;
  state: Readonly<FeedbackState>;
  outcome: Readonly<FixCheckOutcome>;
  deferred_effect_kind?: string;
  new_blob?: string;
  pending?: PreparedPending;
}>;

export type PreparedFixCheck = Readonly<{
  candidates: readonly PreparedFixCheckCandidate[];
  batches: readonly (readonly PreparedFixCheckCandidate[])[];
  snapshots: readonly Readonly<Finding>[];
  contributors: readonly DocumentationContributor[];
  deterministic_outcomes: readonly PreparedFixCheckDeterministic[];
  threads: readonly Readonly<ReviewThread>[];
  threads_available: boolean;
  diagnostics: readonly string[];
  documentation: DocumentationInventoryResult | undefined;
  preparation_failure?: FixCheckStageResult;
}>;

export async function prepareFixCheck(opts: FixCheckOptions): Promise<PreparedFixCheck> {
  const open = opts.openFindings ?? opts.state.listOpenFindings(opts.repo, opts.prNumber);
  const deterministic: PreparedFixCheckDeterministic[] = [];
  const preparationOutcomes: FixCheckOutcome[] = [];
  const candidates: PreparedFixCheckCandidate[] = [];
  const diagnostics: string[] = [];
  const pendingByFingerprint = new Map<string, PreparedPending>();
  const plan = (state: FeedbackState, outcome: FixCheckOutcome, newBlob?: string): void => {
    const pending = pendingByFingerprint.get(state.fingerprint);
    deterministic.push(
      snapshot({
        fingerprint: state.fingerprint,
        state: snapshot(state),
        outcome: snapshot(outcome),
        ...(state.fix_pending_effect ? { deferred_effect_kind: state.fix_pending_effect } : {}),
        ...(pending ? { pending } : {}),
        ...(isGitObjectId(newBlob) ? { new_blob: newBlob } : {}),
      }),
    );
  };
  if (opts.verify === false) {
    for (const finding of open)
      plan(finding, {
        fingerprint: finding.fingerprint,
        status: "unsure",
        reason: "fix verification disabled",
        file: finding.current_path ?? finding.file,
        line: finding.current_line ?? finding.line,
      });
    return freezePrepared(candidates, deterministic, diagnostics, opts.documentation, [], false);
  }
  if (!open.length)
    return freezePrepared(candidates, deterministic, diagnostics, opts.documentation, [], false);
  let listed: Awaited<ReturnType<VcsProvider["listThreads"]>>;
  try {
    throwIfAborted(opts.signal);
    listed = await opts.provider.listThreads(opts.ref);
    throwIfAborted(opts.signal);
  } catch (error) {
    if (opts.signal?.aborted || isAbort(error)) throw abortError();
    return freezePrepared(
      [],
      [],
      [],
      opts.documentation,
      [],
      false,
      total(
        open.map((finding) => skip(finding, "thread status unavailable")),
        0,
        undefined,
        ["fix-check preparation failed: thread listing unavailable"],
        opts.documentation,
      ),
    );
  }
  const threads = (listed.threads ?? []).map((thread) => snapshot(thread));
  const byFingerprint = new Map(threads.map((thread) => [thread.fingerprint ?? thread.id, thread]));
  for (const finding of open) {
    const thread = byFingerprint.get(finding.fingerprint);
    if (!thread) {
      plan(
        finding,
        skip(
          finding,
          listed?.status === "partial"
            ? "thread status unavailable"
            : "no correlated thread found by fingerprint",
        ),
      );
      continue;
    }
    if (humanNewerThanRevu(thread, opts.expectedBotLogin)) {
      plan(finding, skip(finding, "human reply pending feedback sync"));
      continue;
    }
    const pending = pendingEffect(finding.fix_pending_effect, opts.newSha);
    if (pending) pendingByFingerprint.set(finding.fingerprint, pending);
    if (
      thread.resolved &&
      (!pending ||
        pending.stale ||
        !pending.action.startsWith("fixed:") ||
        (pending.action === "fixed:reply" && !hasFixedAcknowledgement(thread, opts.expectedBotLogin)))
    ) {
      plan(finding, skip(finding, "thread already resolved"));
      continue;
    }
    const path = finding.current_path ?? finding.file;
    const line = finding.current_line ?? finding.line;
    if (pending?.stale) {
      plan(finding, skip(finding, "stale pending effect; verification deferred"));
      continue;
    }
    if (pending?.action === "fixed:reply" || pending?.action === "fixed:resolve") {
      plan(finding, {
        fingerprint: finding.fingerprint,
        status: "fixed",
        reason: "resuming pending fixed effect",
        file: path,
        line,
      });
      continue;
    }
    if (
      pending?.action === "still_present:reply" &&
      hasStillPresentMarker(thread, finding.fingerprint, opts.expectedBotLogin)
    ) {
      pendingByFingerprint.set(finding.fingerprint, snapshot({ ...pending, trusted_marker: true }));
      plan(finding, {
        fingerprint: finding.fingerprint,
        status: "still_present",
        reason: "pending reply already posted",
      });
      continue;
    }
    const oldBlob = finding.current_blob;
    const currentBlob =
      opts.currentHeadBlobs?.get(path) ??
      (isGitObjectId(oldBlob)
        ? (await listGitTreeBlobs(opts.repoPath, opts.newSha, new Set([path])))?.get(path)
        : undefined);
    let map: LineMapResult;
    if (isGitObjectId(oldBlob) && isGitObjectId(currentBlob)) {
      map =
        oldBlob === currentBlob
          ? {
              status: "unchanged",
              newPath: path,
              mapLine: (oldLine: number) => ({ line: oldLine, status: "unchanged" }),
            }
          : await mapBlobToBlob(opts.repoPath, oldBlob, currentBlob);
    } else map = await mapOldToNew(opts.repoPath, finding.current_sha ?? opts.oldSha, opts.newSha, path);
    if (map.status === "unknown") {
      plan(
        finding,
        {
          fingerprint: finding.fingerprint,
          status: "unsure",
          reason: "diff mapping unavailable",
          file: path,
          line,
        },
        currentBlob,
      );
      continue;
    }
    if (map.status === "deleted") {
      plan(
        finding,
        {
          fingerprint: finding.fingerprint,
          status: "fixed",
          reason: "flagged code removed",
          file: map.newPath ?? path,
        },
        currentBlob,
      );
      continue;
    }
    const loc = map.mapLine(line);
    const newPath = map.newPath ?? path;
    const newBlob = opts.currentHeadBlobs?.get(newPath) ?? (newPath === path ? currentBlob : undefined);
    if (!opts.fresh && map.status === "unchanged" && (loc.status === "unchanged" || loc.status === "moved")) {
      plan(
        finding,
        { fingerprint: finding.fingerprint, status: loc.status, file: newPath, line: loc.line },
        newBlob,
      );
      continue;
    }
    const description = originalDescription(thread);
    if (!description) {
      plan(
        finding,
        {
          fingerprint: finding.fingerprint,
          status: "unsure",
          reason: "original finding text unavailable",
          file: newPath,
          line: loc.line,
        },
        newBlob,
      );
      continue;
    }
    const before = preparationOutcomes.length;
    const ready = await excerpts(
      opts,
      [
        {
          finding,
          thread,
          path,
          line,
          newPath,
          newLine: loc.line,
          description,
          ...(isGitObjectId(newBlob) ? { newBlob } : {}),
        },
      ],
      preparationOutcomes,
    );
    if (!ready[0]) {
      const outcome = preparationOutcomes[before];
      if (outcome) plan(finding, outcome, newBlob);
      continue;
    }
    const item = ready[0];
    const findingSnapshot = snapshot({
      ...findingFrom(thread, finding),
      id: finding.fingerprint,
      fingerprint: finding.fingerprint,
    });
    candidates.push(
      snapshot({
        fingerprint: finding.fingerprint,
        finding: findingSnapshot,
        state: snapshot(finding),
        thread,
        task_id: `fix:${finding.fingerprint}`,
        path,
        line,
        new_path: newPath,
        new_line: loc.line,
        ...(isGitObjectId(newBlob) ? { new_blob: newBlob } : {}),
        ...(pending ? { pending } : {}),
        description,
        old_excerpt: item.old,
        new_excerpt: item.next,
        next_start: item.nextStart,
        next_end: item.nextEnd,
      }),
    );
  }
  return freezePrepared(
    candidates,
    deterministic,
    diagnostics,
    opts.documentation,
    threads,
    listed?.status === "ok",
  );
}

export async function executePreparedFixCheck(
  ...args: Parameters<typeof executePreparedFixCheckInner>
): Promise<FixCheckStageResult> {
  const [opts, prepared] = args;
  return captureStageCosts(
    opts.runner,
    (runner) => executePreparedFixCheckInner({ ...opts, runner }, prepared),
    partialFixCheck,
    (error, attempts) =>
      error instanceof FixCheckFailure && attempts.length
        ? new FixCheckFailure(
            { ...error.partial, attempt_costs: attempts },
            error.cause,
            error.name === "AbortError",
          )
        : error,
  );
}

async function executePreparedFixCheckInner(
  opts: FixCheckOptions,
  prepared: PreparedFixCheck,
): Promise<FixCheckStageResult> {
  throwIfAborted(opts.signal);
  if (prepared.preparation_failure) return prepared.preparation_failure;
  let finalDocumentation = prepared.documentation ?? opts.documentation;
  const out: FixCheckOutcome[] = [];
  const finished = new Set<string>();
  let checks = 0;
  let tokens_est = 0;
  let cached_input_tokens = 0;
  let steps = 0;
  let attempts = 0;
  let usage = zeroUsage();
  let usageComplete = true;
  const cost = reportedCostAccumulator();
  const diagnostics = [...prepared.diagnostics];
  const task_counts: TaskCounts = {
    planned: prepared.batches.length,
    completed: 0,
    successful: 0,
    failed: 0,
  };
  const snapshotResult = (): FixCheckStageResult =>
    total(
      out,
      checks,
      {
        tokens_est,
        cached_input_tokens,
        steps,
        attempts,
        usage,
        usageComplete,
        ...(cost.cost_reported === undefined ? {} : { cost_reported: cost.cost_reported }),
      },
      diagnostics,
      finalDocumentation,
      task_counts,
    );
  if (!prepared.candidates.length && !prepared.deterministic_outcomes.length)
    return total([], 0, undefined, [], finalDocumentation, task_counts);
  if (opts.verify === false)
    return total(
      prepared.deterministic_outcomes.map((record) => record.outcome),
      0,
      undefined,
      [],
      finalDocumentation,
      task_counts,
    );
  const execute = async (opts: FixCheckOptions): Promise<FixCheckStageResult> => {
    const finish = (outcome: FixCheckOutcome): void => {
      if (finished.has(outcome.fingerprint))
        throw Error(`duplicate fix-check outcome: ${outcome.fingerprint}`);
      finished.add(outcome.fingerprint);
      out.push(outcome);
    };
    const effects = effectContext([...prepared.threads] as ReviewThread[], prepared.threads_available);
    const deferred: Array<{
      finding: FeedbackState;
      outcome: FixCheckOutcome;
      apply: () => Promise<boolean>;
    }> = [];
    const defer = (finding: FeedbackState, outcome: FixCheckOutcome, apply: () => Promise<boolean>): void => {
      deferred.push({ finding, outcome, apply });
    };
    const deterministic = new Set(prepared.deterministic_outcomes.map((record) => record.fingerprint));

    for (const record of prepared.deterministic_outcomes) {
      const outcome = record.outcome;
      const finding = opts.state.lookupFeedbackState({
        repo: opts.repo,
        pr: opts.prNumber,
        fingerprint: outcome.fingerprint,
      });
      if (!finding) {
        finish(skip(record.state, "finding state changed"));
        continue;
      }
      if (finding.outcome !== null && finding.outcome !== "open" && finding.outcome !== "question") {
        finish(skip(finding, "finding state changed"));
        continue;
      }
      if (record.pending?.trusted_marker && opts.shouldApplyEffects) {
        defer(finding, outcome, () =>
          notified(
            opts,
            finding,
            effects,
            record.pending?.action && record.pending.sha
              ? `${record.pending.action}@${record.pending.sha}`
              : undefined,
          ),
        );
        continue;
      }
      if (
        record.pending?.stale &&
        opts.shouldApplyEffects &&
        !(await clearPending(opts, finding, effects, record.pending))
      ) {
        finish(skip(finding, "feedback lease held, human reply, resolved thread, or finding state changed"));
        continue;
      }
      if (opts.shouldApplyEffects && outcome.status === "fixed")
        defer(finding, outcome, () =>
          fixed(
            opts,
            finding,
            outcome.reason ?? "flagged code removed",
            diagnostics,
            effects,
            record.pending,
          ),
        );
      else if (
        opts.shouldApplyEffects &&
        (outcome.status === "unchanged" || outcome.status === "moved") &&
        outcome.file &&
        outcome.line
      )
        defer(finding, outcome, () =>
          applyEffect(opts, finding, effects, async (fresh) =>
            locate(opts, fresh, outcome.file as string, outcome.line as number, record.new_blob),
          ),
        );
      else finish(outcome);
    }

    for (const frozen of prepared.batches) {
      if (opts.signal?.aborted) throw Error("fix check aborted");
      const batch: Ready[] = [];
      for (const item of frozen) {
        const finding = opts.state.lookupFeedbackState({
          repo: opts.repo,
          pr: opts.prNumber,
          fingerprint: item.fingerprint,
        });
        if (!finding) {
          finish(skip(item.state, "finding state changed", item.new_path, item.new_line));
          continue;
        }
        if (finding.outcome !== null && finding.outcome !== "open" && finding.outcome !== "question") {
          finish(skip(finding, "finding state changed", item.new_path, item.new_line));
          continue;
        }
        if (deterministic.has(item.fingerprint)) continue;
        if (
          item.pending?.stale &&
          opts.shouldApplyEffects &&
          !(await clearPending(opts, finding, effects, item.pending))
        ) {
          finish(
            skip(
              finding,
              "feedback lease held, human reply, resolved thread, or finding state changed",
              item.new_path,
              item.new_line,
            ),
          );
          continue;
        }
        if (finding.fix_pending_effect && !item.pending) {
          finish(skip(finding, "pending effect deferred", item.new_path, item.new_line));
          continue;
        }
        batch.push({
          finding,
          thread: item.thread as ReviewThread,
          path: item.path,
          line: item.line,
          newPath: item.new_path,
          newLine: item.new_line,
          description: item.description,
          ...(item.new_blob ? { newBlob: item.new_blob } : {}),
          old: item.old_excerpt,
          next: item.new_excerpt,
          nextStart: item.next_start,
          nextEnd: item.next_end,
        });
      }
      if (!batch.length) continue;
      checks++;
      const documentation = documentationBatch(finalDocumentation, batch);
      let result: VerifyResult;
      try {
        result = await verify(opts, batch, documentation);
      } catch (error) {
        if (!(error instanceof FixCheckBatchAbort)) throw error;
        result = error.partial;
        task_counts.completed++;
        task_counts.failed++;
        tokens_est += result.tokens_est;
        cached_input_tokens += result.cached_input_tokens;
        steps += result.steps;
        attempts += result.attempts;
        usage = addUsage(usage, result.usage);
        usageComplete &&= result.usageComplete;
        cost.add(result.cost_reported);
        throw new FixCheckFailure(snapshotResult(), error.cause, Boolean(opts.signal?.aborted));
      }
      tokens_est += result.tokens_est;
      cached_input_tokens += result.cached_input_tokens;
      steps += result.steps;
      attempts += result.attempts;
      usage = addUsage(usage, result.usage);
      usageComplete &&= result.usageComplete;
      cost.add(result.cost_reported);
      task_counts.completed++;
      if (!result.verdicts) task_counts.failed++;
      else task_counts.successful++;
      if (!result.verdicts) {
        for (const item of batch)
          finish(
            skip(item.finding, "model call failed or returned invalid output", item.newPath, item.newLine),
          );
        continue;
      }
      const conclusions = batch.flatMap((item) => {
        const verdict = result.verdicts?.get(item.finding.fingerprint);
        if (!verdict) return [];
        const line =
          valid(verdict.line) && verdict.line >= item.nextStart && verdict.line <= item.nextEnd
            ? verdict.line
            : item.newLine;
        return [
          {
            item,
            verdict,
            line,
            finding: {
              ...findingFrom(item.thread, item.finding),
              id: item.finding.fingerprint,
              fingerprint: item.finding.fingerprint,
              file: item.newPath,
              line,
            },
          },
        ];
      });
      if (documentation)
        finalDocumentation = mergeDocumentation(
          finalDocumentation,
          documentationUpdate(
            documentation,
            conclusions.map(({ finding }) => finding),
            conclusions.map(({ verdict, line }) => adaptedVerdict(verdict, line)),
          ),
        );
      for (const item of batch) {
        const verdict = result.verdicts.get(item.finding.fingerprint);
        if (!verdict) {
          finish(skip(item.finding, "model omitted candidate", item.newPath, item.newLine));
          continue;
        }
        const line =
          valid(verdict.line) && verdict.line >= item.nextStart && verdict.line <= item.nextEnd
            ? verdict.line
            : item.newLine;
        if (
          !qualifiesConclusion(
            finalDocumentation,
            item.finding,
            item.thread,
            verdict.status,
            verdict.reason,
            item.newPath,
            line,
          )
        ) {
          finish({
            fingerprint: item.finding.fingerprint,
            status: "unsure",
            reason: "documentation qualification unavailable",
            file: item.newPath,
            line,
          });
          continue;
        }
        const outcome = {
          fingerprint: item.finding.fingerprint,
          status: verdict.status,
          reason: verdict.reason,
          file: item.newPath,
          line,
        } satisfies FixCheckOutcome;
        if (opts.shouldApplyEffects && verdict.status === "fixed")
          defer(item.finding, outcome, () => fixed(opts, item.finding, verdict.reason, diagnostics, effects));
        else if (opts.shouldApplyEffects && verdict.status === "still_present")
          defer(item.finding, outcome, () =>
            present(
              opts,
              item.finding,
              verdict.reason,
              effects,
              item.newPath,
              line,
              item.newPath === item.path ? item.newBlob : undefined,
            ),
          );
        else if (opts.shouldApplyEffects && verdict.status === "moved")
          defer(item.finding, outcome, () =>
            applyEffect(opts, item.finding, effects, async (fresh) =>
              locate(opts, fresh, item.newPath, line, item.newPath === item.path ? item.newBlob : undefined),
            ),
          );
        else finish(outcome);
      }
    }
    for (const effect of deferred) {
      if (opts.signal?.aborted) throw Error("fix check aborted");
      try {
        if (await effect.apply()) finish(effect.outcome);
        else
          finish(
            skip(
              effect.finding,
              "feedback lease held, human reply, resolved thread, or finding state changed",
              effect.outcome.file,
              effect.outcome.line,
            ),
          );
      } catch (error) {
        throw new FixCheckFailure(snapshotResult(), error, Boolean(opts.signal?.aborted));
      }
    }
    return snapshotResult();
  };

  const guarded = async (): Promise<FixCheckStageResult> => {
    let primary: unknown;
    let releaseError: unknown;
    let stageResult: FixCheckStageResult | undefined;
    let owner: string | undefined;
    let active = opts;
    try {
      if (opts.shouldApplyEffects) {
        owner = ["fixcheck", randomUUID()].join(":");
        active = {
          ...opts,
          effectOwner: owner,
          shouldApplyEffects: opts.state.claimFeedback({ repo: opts.repo, pr: opts.prNumber, owner }),
        };
      }
      stageResult = await execute(active);
    } catch (error) {
      primary = error;
    } finally {
      if (owner && active.shouldApplyEffects) {
        try {
          opts.state.releaseFeedbackClaim({ repo: opts.repo, pr: opts.prNumber, owner });
        } catch (error) {
          releaseError = error;
        }
      }
    }
    if (primary) throw primary;
    if (releaseError) throw releaseError;
    if (!stageResult) throw Error("fix check produced no result");
    return stageResult;
  };
  try {
    return await guarded();
  } catch (error) {
    if (error instanceof FixCheckFailure) throw error;
    throw new FixCheckFailure(snapshotResult(), error, Boolean(opts.signal?.aborted));
  }
}

function freezePrepared(
  candidates: readonly PreparedFixCheckCandidate[],
  deterministic: readonly PreparedFixCheckDeterministic[],
  diagnostics: readonly string[],
  documentation: DocumentationInventoryResult | undefined,
  threads: readonly Readonly<ReviewThread>[],
  threadsAvailable: boolean,
  preparationFailure?: FixCheckStageResult,
): PreparedFixCheck {
  const frozenCandidates = Object.freeze([...candidates]);
  const batches: (readonly PreparedFixCheckCandidate[])[] = [];
  for (let index = 0; index < frozenCandidates.length; index += 5)
    batches.push(Object.freeze(frozenCandidates.slice(index, index + 5)));
  const contributors: DocumentationContributor[] = frozenCandidates.map(
    (candidate) =>
      snapshot({
        task_id: candidate.task_id,
        raw_id: candidate.finding.id,
        canonical_finding_id: candidate.finding.id,
        finding: candidate.finding,
        canonical_finding: candidate.finding,
      }) as DocumentationContributor,
  );
  return Object.freeze({
    candidates: frozenCandidates,
    batches: Object.freeze(batches),
    snapshots: Object.freeze(frozenCandidates.map((candidate) => candidate.finding)),
    contributors: Object.freeze(contributors),
    deterministic_outcomes: Object.freeze([...deterministic]),
    threads: Object.freeze([...threads]),
    threads_available: threadsAvailable,
    diagnostics: Object.freeze([...diagnostics]),
    documentation: documentation ? (snapshot(documentation) as DocumentationInventoryResult) : undefined,
    ...(preparationFailure
      ? { preparation_failure: snapshot(preparationFailure) as FixCheckStageResult }
      : {}),
  });
}

export async function runFixCheckStage(opts: FixCheckOptions): Promise<FixCheckStageResult> {
  return executePreparedFixCheck(opts, await prepareFixCheck(opts));
}
type Ready = FixCheckCandidate & { old: string; next: string; nextStart: number; nextEnd: number };
type Verdict = {
  id: string;
  status: VerdictStatus;
  line: number | null;
  reason: string;
  reason_source: "repository" | "documentation";
  evidence_claims: string[];
  documentation: unknown;
};
async function excerpts(
  o: FixCheckOptions,
  b: FixCheckCandidate[],
  out: FixCheckOutcome[],
): Promise<Ready[]> {
  if (!o.provider.originalRefExcerpt) {
    out.push(
      ...b.map((x) => ({
        fingerprint: x.finding.fingerprint,
        status: "unsure" as const,
        reason: "original excerpts unavailable",
        file: x.newPath,
        line: x.newLine,
      })),
    );
    return [];
  }
  const r: Ready[] = [];
  for (const x of b) {
    const [a, n] = await Promise.all([
      o.provider.originalRefExcerpt(o.ref, {
        sha: x.finding.current_sha ?? o.oldSha,
        path: x.path,
        original_line: x.line,
        repoPath: o.repoPath,
        radius: 15,
      }),
      o.provider.originalRefExcerpt(o.ref, {
        sha: o.newSha,
        path: x.newPath,
        original_line: x.newLine,
        repoPath: o.repoPath,
        radius: 15,
      }),
    ]);
    if (![a.status, n.status].every((s) => s === "ok" || s === "truncated")) {
      out.push({
        fingerprint: x.finding.fingerprint,
        status: "unsure",
        reason: "source excerpt unavailable",
        file: x.newPath,
        line: x.newLine,
      });
      continue;
    }
    r.push({ ...x, old: a.text, next: n.text, nextStart: n.start_line, nextEnd: n.end_line });
  }
  return r;
}
type VerifyResult = {
  verdicts: Map<string, Verdict> | undefined;
  tokens_est: number;
  cached_input_tokens: number;
  steps: number;
  attempts: number;
  usage: RunResult["usage"];
  usageComplete: boolean;
  cost_reported: number | undefined;
};
async function verify(
  o: FixCheckOptions,
  b: Ready[],
  documentation?: DocumentationInventoryResult,
): Promise<VerifyResult> {
  const p = fill(o, b, documentation);
  const cost = reportedCostAccumulator();
  const failed = (partial: ReturnType<typeof partialRun>, attempts: number): VerifyResult => {
    cost.add(partial?.cost_reported);
    return {
      verdicts: undefined,
      tokens_est: 0,
      cached_input_tokens: partial?.cached_input_tokens ?? 0,
      steps: partial?.steps ?? 0,
      attempts,
      usage: partial?.usage ?? zeroUsage(),
      usageComplete: partial?.usageComplete ?? false,
      cost_reported: cost.cost_reported,
    };
  };
  let first: Awaited<ReturnType<Runner["run"]>>;
  try {
    first = await o.runner.run({
      agent: "fix-verifier",
      model: o.model,
      cwd: o.repoPath,
      prompt: p,
      signal: o.signal,
      telemetry: o.telemetry,
    });
    cost.add(first.cost_reported);
  } catch (error) {
    const result = failed(partialRun(error), 1);
    if (o.signal?.aborted || fatalRunCode(error)) throw new FixCheckBatchAbort(result, error);
    return result;
  }
  try {
    return {
      verdicts: parse(first.text, b, documentation),
      tokens_est: first.tokens_est,
      cached_input_tokens: first.cached_input_tokens ?? 0,
      steps: first.steps,
      attempts: 1,
      usage: first.usage,
      usageComplete: first.usageComplete ?? true,
      cost_reported: cost.cost_reported,
    };
  } catch (error) {
    o.telemetry?.onRetry?.({ agent: "fix-verifier", attempt: 2, reason: msg(error) });
    try {
      const second = await o.runner.run({
        agent: "fix-verifier",
        model: o.model,
        cwd: o.repoPath,
        prompt: `${p}\nPrevious invalid output: ${first.text}\nReturn only one JSON array.`,
        signal: o.signal,
        telemetry: o.telemetry,
      });
      cost.add(second.cost_reported);
      try {
        return {
          verdicts: parse(second.text, b, documentation),
          tokens_est: first.tokens_est + second.tokens_est,
          cached_input_tokens: (first.cached_input_tokens ?? 0) + (second.cached_input_tokens ?? 0),
          steps: first.steps + second.steps,
          attempts: 2,
          usage: addUsage(first.usage, second.usage),
          usageComplete: (first.usageComplete ?? true) && (second.usageComplete ?? true),
          cost_reported: cost.cost_reported,
        };
      } catch {
        return {
          verdicts: undefined,
          tokens_est: first.tokens_est + second.tokens_est,
          cached_input_tokens: (first.cached_input_tokens ?? 0) + (second.cached_input_tokens ?? 0),
          steps: first.steps + second.steps,
          attempts: 2,
          usage: addUsage(first.usage, second.usage),
          usageComplete: (first.usageComplete ?? true) && (second.usageComplete ?? true),
          cost_reported: cost.cost_reported,
        };
      }
    } catch (secondError) {
      const partial = failed(partialRun(secondError), 2);
      const result = {
        ...partial,
        tokens_est: first.tokens_est,
        cached_input_tokens: (first.cached_input_tokens ?? 0) + partial.cached_input_tokens,
        steps: first.steps + partial.steps,
        usage: addUsage(first.usage, partial.usage),
        usageComplete: (first.usageComplete ?? true) && partial.usageComplete,
        cost_reported: cost.cost_reported,
      };
      if (o.signal?.aborted || fatalRunCode(secondError)) throw new FixCheckBatchAbort(result, secondError);
      return result;
    }
  }
}
function parse(
  text: string,
  batch: Ready[],
  documentation?: DocumentationInventoryResult,
): Map<string, Verdict> {
  const raw = text.trim();
  const json = raw.startsWith("[")
    ? raw
    : (extractFencedJson(raw) ??
      (!raw.includes("```json") ? extractFencedJson(raw.replace(/json\s*/, "```json\n")) : undefined) ??
      "");
  const values = JSON.parse(json) as unknown;
  if (!Array.isArray(values) || values.length !== batch.length) throw Error("invalid fix verifier coverage");
  const verdicts = values.map((value) => {
    if (
      !value ||
      typeof value !== "object" ||
      typeof value.id !== "string" ||
      !["fixed", "still_present", "moved", "unsure"].includes(value.status as string) ||
      typeof value.reason !== "string" ||
      !((value as { line?: unknown }).line === null || valid((value as { line?: unknown }).line)) ||
      !["repository", "documentation"].includes((value as { reason_source?: string }).reason_source ?? "") ||
      !Array.isArray((value as { evidence_claims?: unknown }).evidence_claims)
    )
      throw Error("invalid fix verifier verdict");
    return value as Verdict;
  });
  const byId = new Map<string, Verdict>();
  for (const verdict of verdicts) {
    if (byId.has(verdict.id)) throw Error("duplicate fix verifier id");
    byId.set(verdict.id, verdict);
  }
  if (batch.some((item) => !byId.has(item.finding.fingerprint))) throw Error("missing fix verifier id");
  if (documentation) {
    const covered = verdicts.filter((verdict) =>
      documentation.candidates.some((candidate) => candidate.canonical_finding_id === verdict.id),
    );
    for (const verdict of verdicts.filter((verdict) => !covered.includes(verdict)))
      if (
        verdict.documentation !== undefined &&
        (!Array.isArray(verdict.documentation) || verdict.documentation.length)
      )
        throw Error("unexpected documentation assessment");
    validateDocumentationVerdicts(
      covered.map((verdict) => adaptedVerdict(verdict, verdict.line ?? 1)),
      documentation,
    );
  }
  return byId;
}
function fill(o: FixCheckOptions, b: Ready[], documentation?: DocumentationInventoryResult): string {
  const v: Record<string, string> = {
    repo: o.repo,
    old_sha: o.oldSha,
    new_sha: o.newSha,
    candidates_json: JSON.stringify(
      b.map((x) => ({
        id: x.finding.fingerprint,
        title: x.description.split("\n")[0]?.slice(0, 80) || "Previously posted finding",
        body: x.description,
        rule_id: x.finding.rule_id ?? undefined,
        old_excerpt: x.old,
        new_excerpt: x.next,
        region_diff: `--- old\n+++ new\n-${x.old}\n+${x.next}`,
      })),
      null,
      2,
    ),
    documentation_json: JSON.stringify(
      documentationPromptProjection(documentation, new Set(b.map((item) => item.finding.fingerprint))),
      null,
      2,
    ),
  };
  return verifyFixPrompt.replace(/{{([a-z_]+)}}/g, (_, k) => v[k] ?? "");
}
function adaptedVerdict(verdict: Verdict, line: number): VerifyVerdict {
  return {
    id: verdict.id,
    verdict: verdict.status === "unsure" ? "unsure" : "real",
    line,
    reason: `${verdict.status}: ${verdict.reason}`,
    reason_source: verdict.reason_source,
    evidence_claims: verdict.evidence_claims,
    documentation: verdict.documentation,
  };
}
function documentationBatch(
  documentation: DocumentationInventoryResult | undefined,
  batch: readonly Ready[],
): DocumentationInventoryResult | undefined {
  if (!documentation) return undefined;
  const ids = new Set(batch.map((item) => item.finding.fingerprint));
  const candidates = documentation.candidates.filter(
    (candidate) =>
      ids.has(candidate.canonical_finding_id) &&
      candidate.finding.fingerprint === candidate.canonical_finding_id,
  );
  if (!candidates.length) return undefined;
  const claimIds = new Set(
    candidates.flatMap((candidate) => candidate.claims.map((claim) => claim.claim_id)),
  );
  return {
    ...documentation,
    candidates,
    claims: documentation.claims.filter((claim) => claimIds.has(claim.claim_id)),
    assessments: documentation.assessments.filter((assessment) => claimIds.has(assessment.claim_id)),
    links: documentation.links.filter((link) => claimIds.has(link.claim_id)),
    evidence: documentation.evidence.filter((evidence) =>
      documentation.links.some(
        (link) => claimIds.has(link.claim_id) && link.evidence_id === evidence.evidence_id,
      ),
    ),
  };
}
function mergeDocumentation(
  input: DocumentationInventoryResult | undefined,
  update: ReturnType<typeof documentationUpdate>,
): DocumentationInventoryResult | undefined {
  if (!input) return input;
  const candidates = new Map(
    update.candidates.map((candidate) => [`${candidate.candidate_id}\u0000${candidate.group_id}`, candidate]),
  );
  const claimIds = new Set(
    update.candidates.flatMap((candidate) => candidate.claims.map((claim) => claim.claim_id)),
  );
  return {
    ...input,
    candidates: input.candidates.map(
      (candidate) => candidates.get(`${candidate.candidate_id}\u0000${candidate.group_id}`) ?? candidate,
    ),
    assessments: [
      ...input.assessments.filter((assessment) => !claimIds.has(assessment.claim_id)),
      ...update.assessments,
    ],
  };
}
function qualifiesConclusion(
  documentation: DocumentationInventoryResult | undefined,
  f: FeedbackState,
  thread: ReviewThread,
  status: VerdictStatus,
  reason: string,
  file: string,
  line: number,
): boolean {
  if (!documentation) return true;
  const snapshot = {
    ...findingFrom(thread, f),
    id: f.fingerprint,
    fingerprint: f.fingerprint,
    file,
    line,
    verifier_reason: `${status}: ${reason}`,
    verdict: status === "unsure" ? ("unsure" as const) : ("real" as const),
  };
  const qualified = new Set(
    qualifyDocumentation(documentation).sidecars.map((sidecar) => sidecar.candidate_id),
  );
  return documentation.candidates.some(
    (candidate) =>
      qualified.has(candidate.candidate_id) &&
      candidate.canonical_finding_id === f.fingerprint &&
      candidate.finding.fingerprint === f.fingerprint &&
      candidate.finding.file === file &&
      candidate.finding.line === line &&
      candidate.digest === documentationCandidateDigest(snapshot) &&
      candidate.receipt_digest === documentationReceiptDigest(snapshot),
  );
}
async function fixed(
  o: FixCheckOptions,
  f: FeedbackState,
  r: string,
  diagnostics: string[],
  effects: EffectContext,
  pending?: PreparedPending,
): Promise<boolean> {
  const expectedPendingEffect = pending?.action.startsWith("fixed:") && `${pending.action}@${pending.sha}`;
  return applyEffect(
    o,
    f,
    effects,
    async (fresh, thread) => {
      o.state.setFixPendingEffect({
        repo: o.repo,
        pr: o.prNumber,
        fingerprint: fresh.fingerprint,
        effect: `fixed:reply@${o.newSha}`,
      });
      const acknowledgement = fixedAck(o.newSha, r);
      if (
        !fresh.fix_pending_effect?.startsWith("fixed:resolve@") &&
        !hasFixedAcknowledgement(thread, o.expectedBotLogin)
      ) {
        await o.provider.reply(
          o.ref,
          thread.id,
          acknowledgement,
          o.onBeforePost ? { beforeWrite: o.onBeforePost } : undefined,
        );
        markReplied(thread, acknowledgement);
      }
      o.state.setFixPendingEffect({
        repo: o.repo,
        pr: o.prNumber,
        fingerprint: fresh.fingerprint,
        effect: `fixed:resolve@${o.newSha}`,
      });
      if (!thread.resolved && (await resolveThread(o, thread))) manualResolution(diagnostics, thread.id);
      if (
        o.state.updateFindingOutcomeIfEligible({
          repo: o.repo,
          pr: o.prNumber,
          fingerprint: fresh.fingerprint,
          outcome: "fixed",
          from: ["open", "question"],
        })
      ) {
        try {
          await o.memory?.retainOutcome(o.repo, findingFrom(thread, fresh), "fixed");
        } catch {}
      }
      o.state.setFixPendingEffect({
        repo: o.repo,
        pr: o.prNumber,
        fingerprint: fresh.fingerprint,
        effect: null,
      });
    },
    {
      ...(expectedPendingEffect ? { expectedPendingEffect, expectedPending: "fixed" as const } : {}),
      ...(pending?.action === "fixed:resolve"
        ? { allowAlreadyResolved: () => true }
        : pending?.action === "fixed:reply"
          ? {
              allowAlreadyResolved: (thread: ReviewThread) =>
                hasFixedAcknowledgement(thread, o.expectedBotLogin),
            }
          : {}),
    },
  );
}

async function resolveThread(o: FixCheckOptions, thread: ReviewThread): Promise<boolean> {
  if (thread.viewer_can_resolve === false) return true;
  try {
    await o.provider.resolveThread(
      o.ref,
      thread.id,
      o.onBeforePost ? { beforeWrite: o.onBeforePost } : undefined,
    );
    thread.resolved = true;
    return false;
  } catch (error) {
    if (!isResolvePermissionError(error)) throw error;
    return true;
  }
}
function manualResolution(diagnostics: string[], threadId: string) {
  diagnostics.push(`acked, resolve manually: ${threadId}`);
}

function fixedAck(sha: string, reason: string): string {
  return `<!-- revu:ack -->\nFixed in ${sha}: ${reason}\nResolve manually if automatic resolution is unavailable or rejected.`;
}
const findingFrom = findingFromThread;
async function present(
  o: FixCheckOptions,
  f: FeedbackState,
  r: string,
  effects: EffectContext,
  path: string,
  line: number,
  currentBlob?: string,
): Promise<boolean> {
  return applyEffect(o, f, effects, async (fresh, thread) => {
    locate(o, fresh, path, line, currentBlob);
    if (fresh.fix_notified) return;
    o.state.setFixPendingEffect({
      repo: o.repo,
      pr: o.prNumber,
      fingerprint: fresh.fingerprint,
      effect: `still_present:reply@${o.newSha}`,
    });
    await o.provider.reply(
      o.ref,
      thread.id,
      `Changed in ${o.newSha} but the issue remains: ${r}\n\n<!-- revu:still-present:${fresh.fingerprint} -->`,
      o.onBeforePost ? { beforeWrite: o.onBeforePost } : undefined,
    );
    markReplied(thread, `<!-- revu:still-present:${fresh.fingerprint} -->`);
    o.state.setFixNotified({ repo: o.repo, pr: o.prNumber, fingerprint: fresh.fingerprint });
    o.state.setFixPendingEffect({
      repo: o.repo,
      pr: o.prNumber,
      fingerprint: fresh.fingerprint,
      effect: null,
    });
  });
}

async function notified(
  o: FixCheckOptions,
  f: FeedbackState,
  effects: EffectContext,
  expectedPendingEffect?: string,
): Promise<boolean> {
  return applyEffect(
    o,
    f,
    effects,
    async (fresh) => {
      o.state.setFixNotified({ repo: o.repo, pr: o.prNumber, fingerprint: fresh.fingerprint });
      o.state.setFixPendingEffect({
        repo: o.repo,
        pr: o.prNumber,
        fingerprint: fresh.fingerprint,
        effect: null,
      });
    },
    expectedPendingEffect ? { expectedPendingEffect } : {},
  );
}

async function applyEffect(
  o: FixCheckOptions,
  f: FeedbackState,
  effects: EffectContext,
  apply: (fresh: FeedbackState, thread: ReviewThread) => Promise<void>,
  options: {
    allowAlreadyResolved?: (thread: ReviewThread) => boolean;
    expectedPendingEffect?: string;
    expectedPending?: "fixed" | "stale";
  } = {},
): Promise<boolean> {
  if (!o.effectOwner || !o.state.renewFeedbackClaim({ repo: o.repo, pr: o.prNumber, owner: o.effectOwner }))
    return false;
  const listed = await o.provider.listThreads(o.ref);
  effects.refreshed = true;
  effects.available = listed.status === "ok";
  if (effects.available) effects.threads = effectContext(listed.threads, true).threads;
  const fresh = o.state.lookupFeedbackState({ repo: o.repo, pr: o.prNumber, fingerprint: f.fingerprint });
  const expected = options.expectedPendingEffect
    ? pendingEffect(options.expectedPendingEffect, o.newSha)
    : undefined;
  if (
    !fresh ||
    (fresh.outcome !== null && fresh.outcome !== "open" && fresh.outcome !== "question") ||
    (options.expectedPendingEffect && fresh.fix_pending_effect !== options.expectedPendingEffect) ||
    (options.expectedPending === "fixed" &&
      (!expected || expected.stale || !expected.action.startsWith("fixed:"))) ||
    (options.expectedPending === "stale" && !expected?.stale)
  )
    return false;
  const thread = effects.threads.get(f.fingerprint);
  if (
    !effects.available ||
    !thread ||
    humanNewerThanRevu(thread, o.expectedBotLogin) ||
    (!options.allowAlreadyResolved?.(thread) && thread.resolved)
  )
    return false;
  await apply(fresh, thread);
  return true;
}
function humanNewerThanRevu(thread: ReviewThread, expectedBotLogin?: string) {
  const revu = [...thread.comments]
    .filter((comment) => isRevuAuthored(comment, expectedBotLogin))
    .sort(commentOrder)
    .at(-1);
  return thread.comments.some(
    (comment) => !isRevuAuthored(comment, expectedBotLogin) && (!revu || commentOrder(revu, comment) < 0),
  );
}
function commentOrder(a: { created_at: string; id: string }, b: { created_at: string; id: string }) {
  return Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id);
}
function locate(o: FixCheckOptions, f: FeedbackState, p: string, l: number, current_blob?: string) {
  o.state.updateFixCheckLocation({
    repo: o.repo,
    pr: o.prNumber,
    fingerprint: f.fingerprint,
    current_path: p,
    current_line: l,
    current_sha: o.newSha,
    ...(isGitObjectId(current_blob) ? { current_blob } : {}),
  });
}

async function clearPending(
  o: FixCheckOptions,
  f: FeedbackState,
  effects: EffectContext,
  pending: PreparedPending,
): Promise<boolean> {
  return applyEffect(
    o,
    f,
    effects,
    async (fresh) => {
      o.state.setFixPendingEffect({
        repo: o.repo,
        pr: o.prNumber,
        fingerprint: fresh.fingerprint,
        effect: null,
      });
    },
    { expectedPendingEffect: `${pending.action}@${pending.sha}`, expectedPending: "stale" },
  );
}

function pendingEffect(effect: string | null, newSha: string): PreparedPending | undefined {
  const match = effect?.match(/^(fixed:reply|fixed:resolve|still_present:reply)@([0-9a-f]{40})$/);
  if (!match) return;
  const [, action, sha] = match;
  if (!action || !sha) return;
  return snapshot({ action: action as PreparedPending["action"], sha, stale: sha !== newSha });
}

function hasStillPresentMarker(
  thread: ReviewThread,
  fingerprint: string,
  expectedBotLogin?: string,
): boolean {
  const marker = `<!-- revu:still-present:${fingerprint} -->`;
  return thread.comments.some(
    (comment) => isRevuAuthored(comment, expectedBotLogin) && comment.body.includes(marker),
  );
}

function hasFixedAcknowledgement(thread: ReviewThread, expectedBotLogin?: string): boolean {
  return thread.comments.some(
    (comment) => isRevuAuthored(comment, expectedBotLogin) && comment.body.includes("<!-- revu:ack -->"),
  );
}

function markReplied(thread: ReviewThread, body: string) {
  if (thread.comments.some((comment) => comment.body.includes(body))) return;
  const last = thread.comments.at(-1);
  if (last)
    thread.comments.push({
      ...last,
      id: `${last.id}:revu`,
      author: "revu",
      author_is_bot: true,
      body,
      created_at: new Date().toISOString(),
    });
}
function valid(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}
function skip(
  f: FeedbackState,
  reason: string,
  file = f.current_path ?? f.file,
  line = f.current_line ?? f.line,
): FixCheckOutcome {
  return {
    fingerprint: f.fingerprint,
    status: "skipped",
    reason,
    file,
    line,
  };
}
function total(
  outcomes: FixCheckOutcome[],
  fix_checks: number,
  usage: Pick<
    FixCheckStageResult,
    "tokens_est" | "cached_input_tokens" | "steps" | "attempts" | "usage" | "usageComplete" | "cost_reported"
  > = {
    tokens_est: 0,
    cached_input_tokens: 0,
    steps: 0,
    attempts: 0,
    usage: zeroUsage(),
    usageComplete: true,
  },
  diagnostics: string[] = [],
  documentation?: DocumentationInventoryResult,
  task_counts: TaskCounts = { planned: 0, completed: 0, successful: 0, failed: 0 },
): FixCheckStageResult {
  const fixed = outcomes.filter((x) => x.status === "fixed").length;
  const unsure = outcomes.filter((x) => x.status === "unsure").length;
  const { cost_reported, ...accounting } = usage;
  return {
    fixed,
    still_open: outcomes.filter((x) => ["unchanged", "moved", "still_present", "skipped"].includes(x.status))
      .length,
    unsure,
    fix_checks,
    ...accounting,
    ...(cost_reported === undefined ? {} : { cost_reported }),
    usage: { ...usage.usage },
    outcomes: [...outcomes],
    diagnostics: [...diagnostics],
    documentation: documentation ? (snapshot(documentation) as DocumentationInventoryResult) : undefined,
    documentation_assessments: documentation?.assessments.length ?? 0,
    documentation_task_diagnostics: documentation?.suppression_reasons
      ? [...documentation.suppression_reasons]
      : [],
    task_counts: { ...task_counts },
  };
}

function zeroUsage(): RunResult["usage"] {
  return { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
}

function addUsage(a: RunResult["usage"], b: RunResult["usage"]): RunResult["usage"] {
  return {
    input: a.input + b.input,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    turns: a.turns + b.turns,
    ...((a.first_turn_cache_read ?? b.first_turn_cache_read) === undefined
      ? {}
      : { first_turn_cache_read: a.first_turn_cache_read ?? b.first_turn_cache_read }),
  };
}

function msg(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function abortError(): Error {
  const error = new Error("fix check aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function originalDescription(thread: ReviewThread): string | undefined {
  return (
    stripAgentPrompt(
      thread.comments.find((comment) => /<!--\s*revu:[0-9a-f]{40}\s*-->/i.test(comment.body))?.body ?? "",
    )
      .replace(/<!--\s*revu:[0-9a-f]{40}\s*-->/i, "")
      .trim() || undefined
  );
}
