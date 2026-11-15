import { randomUUID } from "node:crypto";
import { askPr } from "../ask/service.ts";
import type { Config, RepoConfig } from "../config.ts";
import type { CommandExecutorOptions } from "../feedback/command-executor.ts";
import { selectOpenThreadFindings } from "../feedback/finding.ts";
import { normalizeLogin as norm } from "../feedback/trust.ts";
import { runFixCommand } from "../fix/run.ts";
import { renderQuestionAnswer } from "../output/question.ts";
import { createRunner } from "../runner/routing.ts";
import type { Runner } from "../runner/runner.ts";
import type { StateDb } from "../state/db.ts";
import type { ModelStats } from "../types.ts";
import type { PrInfo, VcsProvider } from "../vcs/provider.ts";
import {
  CommandDispatchDeferredError,
  executionBudgetRequired,
  leaseOwnership,
} from "../webhook/lifecycle.ts";
import { admitDailyBudget, admittedRunner, dailyBudgetRunner, guardedRunner } from "./admitted-runner.ts";
import type { PollDeps } from "./poll.ts";
import { runPrReview } from "./pr.ts";

export interface CommandHostInput {
  config: Config;
  repo: RepoConfig;
  repoPath: string;
  pr: PrInfo;
  provider: VcsProvider;
  state: StateDb;
  deps?: PollDeps;
  /** Observe or fence execution after snapshot-bound runner construction. */
  wrapRunner?: (runner: Runner, preparedHead?: string) => Runner;
  /** Execution fence shared by model-backed and model-free review publication. */
  onBeforeReviewPost?: () => void;
  /** Worker adapter supplies its stronger service-owner/token dispatch transaction. */
  persistCommandDispatch?: (
    effect: import("../webhook/lifecycle.ts").DispatchEffect,
    preparedHead?: string,
  ) => void;
  canSpend?: CommandExecutorOptions["canSpend"];
  preflightReview?: CommandExecutorOptions["preflightReview"];
  expectedBotLogin?: string;
  replyAuthorLogin?: string;
  onDiagnostic?: (text: string) => void;
}

/** Execution-only seam. Receive-only intake must never construct this host. */
export function buildCommandHost(input: CommandHostInput) {
  const { config, repo, repoPath, pr, provider, state, expectedBotLogin, replyAuthorLogin } = input;
  const deps = input.deps ?? {};
  const reviewRunner = deps.review ?? runPrReview;
  const leaseDiagnostic = (text: string) =>
    input.onDiagnostic?.(text.length > 300 ? `${text.slice(0, 297)}...` : text);
  const routeBudgetOpen = input.canSpend;
  const decorateRunner = (
    base: Runner,
    excludeRunId?: string,
    onDispatch?: () => void,
    preparedHead?: string,
    guardCommand = false,
  ) => {
    const runner = input.wrapRunner ? input.wrapRunner(base, preparedHead) : base;
    // Outer → inner: live ownership → live budget → once-only dispatch →
    // worker fence → pr.ts execution hook → underlying Runner. Cost capture
    // wraps this stack at each stage and preserves zero-usage policy failures.
    const dispatched = onDispatch ? admittedRunner(runner, onDispatch) : runner;
    const limit = config.poll.max_daily_cost_usd;
    const budgeted =
      limit === undefined
        ? dispatched
        : dailyBudgetRunner(
            dispatched,
            () =>
              state.dailyRunCostAccounting({
                repo: pr.repo,
                now: deps.now?.() ?? new Date().toISOString(),
                ...(excludeRunId ? { excludeRunId } : {}),
              }),
            limit,
          );
    return guardedRunner(budgeted, () => guardExecutionOwnership(guardCommand));
  };
  const owner = randomUUID();
  let ownsLease = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const reviewAbort = new AbortController();
  const reviewSignal = deps.signal ? AbortSignal.any([deps.signal, reviewAbort.signal]) : reviewAbort.signal;
  let leaseLost = false;
  const renewReviewLease = leaseOwnership(
    () => state.renewPrReviewLease({ repo: pr.repo, pr: pr.number, owner }),
    (error) => {
      leaseLost = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      reviewAbort.abort(new Error("review lease lost"));
      leaseDiagnostic(
        error === undefined
          ? "review lease lost while review in flight"
          : `review lease renewal failed: ${message(error)}`,
      );
    },
  );
  let commandClaim: { comment_id: string; claim_token: string } | undefined;
  // Inspect the current list, not the captured repo. Delivery effects also use
  // this latch without requiring an execution lease or a still-claimed receipt.
  const ownsConfiguration = leaseOwnership(
    () => config.repos.some((current) => current.path === repo.path),
    () => reviewAbort.abort(new Error("repository configuration withdrawn")),
  );
  const configuredAtConstruction = config.repos.some((current) => current.path === repo.path);
  const ownsExecution = leaseOwnership(
    () => !reviewSignal.aborted && ownsLease && renewReviewLease(),
    () => reviewAbort.abort(new Error("review execution ownership lost")),
  );
  let ownsReceipt = leaseOwnership(() => true);
  const guardExecutionOwnership = (guardCommand = true) => {
    if (
      ((guardCommand || configuredAtConstruction) && !ownsConfiguration()) ||
      (guardCommand &&
      commandClaim &&
      state.getPrCommand({ repo: pr.repo, pr: pr.number, ...commandClaim })?.command === "question"
        ? reviewSignal.aborted || !ownsReceipt()
        : !ownsExecution()) ||
      (guardCommand && (!commandClaim || !ownsReceipt()))
    ) {
      reviewAbort.abort(new Error("command execution ownership lost"));
      reviewSignal.throwIfAborted();
    }
  };
  let reviewDispatched = false;
  let dispatchDeferred = false;
  const dispatchReview = (
    effect: import("../webhook/lifecycle.ts").DispatchEffect = "runner",
    excludeRunId?: string,
    preparedHead?: string,
  ) => {
    guardExecutionOwnership();
    if (reviewDispatched || !commandClaim) return;
    // Runner effects have route-aware admission in dailyBudgetRunner. A first
    // model-free review POST crosses the same X boundary without that decorator;
    // admit its live ledger before either host can persist dispatch/spend/attempt.
    if (effect === "review-post" && config.poll.max_daily_cost_usd !== undefined) {
      // The worker commits Runner dispatch in its stronger inner fence, so its
      // durable receipt (not this host's local latch) proves the first X passed.
      const receipt = state.getPrCommand({ repo: pr.repo, pr: pr.number, ...commandClaim });
      if (executionBudgetRequired(effect, !!receipt?.dispatched_at))
        admitDailyBudget(
          state.dailyRunCostAccounting({
            repo: pr.repo,
            now: deps.now?.() ?? new Date().toISOString(),
            ...(excludeRunId ? { excludeRunId } : {}),
          }),
          config.poll.max_daily_cost_usd,
        );
    }
    // The worker's Runner decorator performs its stronger CAS after budget/lease
    // admission, still outside pr.ts's innermost execution hook. Preserve its
    // typed deadline/ownership errors instead of wrapping them as admission errors.
    if (input.persistCommandDispatch && effect === "runner") return;
    if (input.persistCommandDispatch) input.persistCommandDispatch(effect, preparedHead);
    else if (
      !state.markPrCommandDispatched({
        repo: pr.repo,
        pr: pr.number,
        ...commandClaim,
        effect,
        ...(preparedHead ? { prepared_head: preparedHead } : {}),
        now: deps.now?.() ?? new Date().toISOString(),
      })
    ) {
      dispatchDeferred = true;
      throw new CommandDispatchDeferredError();
    }
    reviewDispatched = true;
  };
  const acquireReviewLease = () => {
    if (leaseLost || reviewSignal.aborted) return false;
    if (ownsLease) return true;
    try {
      ownsLease = state.acquirePrReviewLease({
        repo: pr.repo,
        pr: pr.number,
        owner,
        staleBefore: new Date(Date.now() - 10 * 60_000).toISOString(),
      });
      if (ownsLease) {
        heartbeat = setInterval(renewReviewLease, 60_000);
        heartbeat.unref?.();
      }
      return ownsLease;
    } catch (error) {
      leaseDiagnostic(`review lease acquisition failed: ${message(error)}`);
      return false;
    }
  };
  const releaseReviewLease = () => {
    if (heartbeat) clearInterval(heartbeat);
    if (ownsLease) {
      try {
        state.releasePrReviewLease({ repo: pr.repo, pr: pr.number, owner });
      } catch {
        // Stale leases are reclaimable after the bounded timeout.
      }
    }
    ownsLease = false;
  };

  const opts: CommandExecutorOptions = {
    post: repo.post,
    ref: pr,
    state,
    vcs: provider,
    teachers: new Set(repo.teachers.map(norm)),
    ...(expectedBotLogin ? { expectedBotLogin } : {}),
    ...(replyAuthorLogin ? { replyAuthorLogin } : {}),
    onDiagnostic: leaseDiagnostic,
    signal: reviewSignal,
    ownsCommand: () => !reviewSignal.aborted && ownsConfiguration(),
    onOwnershipLost: () => reviewAbort.abort(new Error("command lease lost")),
    acquireReviewLease,
    beforePublication: dispatchReview,
    onClaim: (claim_token, comment_id) => {
      commandClaim = { claim_token, comment_id };
      ownsReceipt = leaseOwnership(
        () =>
          state.renewPrCommand({
            repo: pr.repo,
            pr: pr.number,
            claim_token,
            comment_id,
            ...(state.getPrCommand({ repo: pr.repo, pr: pr.number, comment_id })?.command === "question"
              ? {}
              : { review_owner: owner }),
          }),
        () => reviewAbort.abort(new Error("command execution ownership lost")),
      );
      reviewDispatched = false;
      dispatchDeferred = false;
    },
    ...(routeBudgetOpen ? { canSpend: routeBudgetOpen } : {}),
    ...(input.preflightReview ? { preflightReview: input.preflightReview } : {}),
    question: async (question) => {
      const live = await provider.prInfo({ repo: pr.repo, number: pr.number });
      if (live.state !== "OPEN")
        return { status: "refused", reply: "PR is no longer open or its state is unavailable; not run." };
      const result = await askPr({
        number: pr.number,
        question,
        repo: repoPath,
        config,
        state,
        provider: new Proxy(provider, {
          get(target, property) {
            if (property === "prInfo")
              return async (ref: { repo: string; number: number }) => {
                if (ref.repo !== pr.repo || ref.number !== pr.number)
                  throw new Error("Question repository identity changed");
                const prepared = await target.prInfo(ref);
                if (prepared.repo !== pr.repo || prepared.number !== pr.number || prepared.state !== "OPEN")
                  throw new Error("Question PR is not open or its identity changed");
                return prepared;
              };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
        signal: reviewSignal,
        ...(deps.modelOverrides ? { modelOverrides: deps.modelOverrides } : {}),
        ...(deps.runner ? { runner: deps.runner } : {}),
        wrapRunner: (runner, head, runId) =>
          decorateRunner(runner, runId, () => dispatchReview("runner", runId, head), head, true),
      });
      if (dispatchDeferred) throw new CommandDispatchDeferredError();
      const run = result.runId ? { runId: result.runId } : {};
      if (result.status !== "completed")
        return {
          ...run,
          status: result.status === "refused" ? "refused" : "failed",
          reply:
            result.status === "refused"
              ? "Question refused by Ask; check the configured run, cost and quota limits."
              : "Question failed or was cancelled; ask again in a new comment.",
        };
      const current = await provider.prInfo({ repo: pr.repo, number: pr.number });
      if (current.state !== "OPEN")
        return {
          ...run,
          status: "refused",
          reply: "PR is no longer open or its state is unavailable; answer not delivered.",
        };
      return {
        ...run,
        status: "completed",
        reply: renderQuestionAnswer(result, pr.repo, current.head_sha !== result.head_sha),
      };
    },
    review: async (intent) => {
      const reviewRunId = randomUUID();
      try {
        const review = await reviewRunner({
          runId: reviewRunId,
          ...(deps.runner ? { runner: deps.runner } : {}),
          wrapRunner: (runner, headSha) =>
            decorateRunner(
              runner,
              reviewRunId,
              () => dispatchReview("runner", reviewRunId, headSha),
              headSha,
              true,
            ),
          number: pr.number,
          repo: repoPath,
          config,
          ...(deps.configDir ? { configDir: deps.configDir } : {}),
          provider,
          state,
          onBeforeReviewPost: (headSha) => {
            dispatchReview("review-post", reviewRunId, headSha);
            input.onBeforeReviewPost?.();
          },
          post: repo.post,
          full: intent.full,
          profile: intent.profile,
          automatic: intent.automatic,
          // Command attempts are recorded atomically by the dispatch CAS, for
          // Runner and model-free POST alike; no outer admission hook may write it.
          ...(intent.reviewerEffort ? { reviewerEffort: intent.reviewerEffort } : {}),
          ...(intent.correctnessSamples ? { correctnessSamples: intent.correctnessSamples } : {}),
          force: false,
          ...(deps.stdout ? { stdout: deps.stdout } : {}),
          ...(reviewModelOverrides(deps.modelOverrides)
            ? { modelOverrides: reviewModelOverrides(deps.modelOverrides) }
            : {}),
          showPollTip: false,
          signal: reviewSignal,
        });
        if (dispatchDeferred) throw new CommandDispatchDeferredError();
        if (review.exitCode !== 0) throw new Error(review.text ?? "command review failed");
        return { ...(review.runId ? { runId: review.runId } : {}), posted: review.posted === true };
      } catch (error) {
        // Pipelines may wrap or aggregate Runner admission failures; retain the typed deferral.
        if (dispatchDeferred) throw new CommandDispatchDeferredError();
        throw error;
      }
    },
    ...(repo.fix_agent && repo.post
      ? {
          fix: async ({
            comment_id,
            claim_token,
            created_at,
          }: {
            comment_id: string;
            claim_token: string;
            created_at: string;
          }) => {
            const threads = await provider.listThreads(pr);
            if (threads.status !== "ok") throw new Error("review threads unavailable");
            const findings = selectOpenThreadFindings(
              state.listOpenFindings(pr.repo, pr.number),
              threads.threads,
            );
            if (findings.length === 0)
              return { status: "completed", reply: "No open revu findings.", cost_complete: true };
            const fix = deps.fix ?? runFixCommand;
            const fixResult = await fix({
              repoPath,
              snapshot: pr,
              findings,
              comment_id,
              created_at,
              branch_prefix: repo.fix_branch_prefix,
              verify_command: repo.fix_verify,
              limits: {
                max_files: config.fix.max_files,
                max_diff_bytes: config.fix.max_diff_bytes,
              },
              timeout_ms: config.fix.timeout_ms,
              verify_timeout_ms: config.fix.verify_timeout_ms,
              model: config.models.fixer ?? config.models.correctness,
              prices: config.prices,
              max_cost_usd: config.fix.max_cost_usd,
              runner: decorateRunner(
                deps.runner ?? createRunner(config),
                undefined,
                dispatchReview,
                undefined,
                true,
              ),
              vcs: provider,
              signal: reviewSignal,
              recordPublication: async ({ branch, commit_sha }) => {
                try {
                  const recorded = state.recordPrCommandFixPublication({
                    repo: pr.repo,
                    pr: pr.number,
                    comment_id,
                    claim_token,
                    fix_branch: branch,
                    fix_commit: commit_sha,
                  });
                  if (!recorded) {
                    leaseDiagnostic("fix publication receipt was not recorded before ref creation");
                  }
                  return recorded;
                } catch (error) {
                  leaseDiagnostic(`fix publication receipt failed: ${message(error)}`);
                  throw error;
                }
              },
            });
            if (fixResult.cost_usd !== undefined)
              try {
                state.recordPrCommandCost({
                  repo: pr.repo,
                  pr: pr.number,
                  comment_id,
                  cost_usd: fixResult.billing === "subscription" ? 0 : fixResult.cost_usd,
                });
              } catch (error) {
                leaseDiagnostic(`fix cost not recorded: ${message(error)}`);
              }
            return fixResult;
          },
        }
      : {}),
  };
  return {
    opts,
    release: releaseReviewLease,
    decorateRunner,
    reviewSignal,
    guardReviewPost: () => guardExecutionOwnership(false),
  };
}

export function reviewModelOverrides(
  overrides: Partial<ModelStats> | undefined,
): Partial<ModelStats> | undefined {
  if (!overrides) return undefined;
  const review: Partial<ModelStats> = {};
  for (const stage of [
    "correctness",
    "correctness_tests",
    "guidelines",
    "security",
    "maintainability",
    "verifier",
    "gate",
  ] as const) {
    if (overrides[stage]) review[stage] = overrides[stage];
  }
  return Object.keys(review).length ? review : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
