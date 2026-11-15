import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { sanitizedChildEnv } from "../child-env.ts";
import { type Config, type RepoConfig, resolveRepoRuntimeConfig } from "../config.ts";
import { processPrCommands } from "../feedback/command-executor.ts";
import type { runFixCommand } from "../fix/run.ts";
import { expandPath, parseGithubOrigin } from "../path.ts";
import { isStrongerProfile, resolveProfile } from "../profile.ts";
import { buildGithubVcsProvider } from "../providers.ts";
import { runSignalLifecycle } from "../runner/process.ts";
import type { Runner } from "../runner/runner.ts";
import type { StaticRunner, StaticRunnerKind } from "../stages/static.ts";
import { StateDb } from "../state/db.ts";
import type { ModelStats } from "../types.ts";
import type { PrInfo, VcsProvider } from "../vcs/provider.ts";
import { buildCommandHost, reviewModelOverrides } from "./command-host.ts";
import { runFeedbackCommand } from "./feedback.ts";
import { safeRepoKey } from "./local.ts";
import { runPrReview } from "./pr.ts";
import { runScan } from "./scan.ts";
import { resyncStaticSummary } from "./static-resync.ts";

export interface PollDiagnostic {
  scope: "repo" | "pr";
  repo: string;
  pr?: number;
  stage: "list" | "state" | "review" | "feedback" | "static" | "summary" | "loop" | "scan";
  message: string;
}

export interface PollPrResult {
  repo: string;
  pr: number;
  head_sha: string;
  reviewed: boolean;
  feedback: boolean;
  staticResynced: boolean;
}

export interface PollResult {
  repos: number;
  prs: PollPrResult[];
  diagnostics: PollDiagnostic[];
}

export interface PollDeps {
  provider?: VcsProvider;
  state?: StateDb;
  review?: typeof runPrReview;
  scan?: typeof runScan;
  now?: () => string;
  feedback?: typeof runFeedbackCommand;
  staticRunner?: (kind: StaticRunnerKind) => StaticRunner;
  fix?: typeof runFixCommand;
  runner?: Runner;
  sleep?: (ms: number) => Promise<void>;
  stdout?: (text: string) => void;
  abortRun?: (state: StateDb, runId: string) => void | Promise<void>;
  force?: boolean;
  modelOverrides?: Partial<ModelStats> | undefined;
  dailyLimitWarnings?: Set<string>;
  signal?: AbortSignal | undefined;
  configDir?: string;
}

export interface PollLoopOptions extends PollDeps {
  intervalMs?: number;
  stop?: () => boolean;
}

// One-day lease bounds a crashed scheduler without renewal.
const SCAN_LEASE_TTL_MS = 24 * 60 * 60 * 1000;

export async function runPollOnce(config: Config, deps: PollDeps = {}): Promise<PollResult> {
  const lifecycle = deps.signal ? undefined : runSignalLifecycle();
  const signal = deps.signal ?? lifecycle?.signal;
  const activeDeps = signal ? { ...deps, signal } : deps;
  const state = deps.state ?? (await StateDb.open());
  const ownsState = !deps.state;
  const result: PollResult = { repos: 0, prs: [], diagnostics: [] };
  try {
    const hasPoll = config.repos.some((repo) => repo.poll);
    const provider = deps.provider ?? (hasPoll ? buildGithubVcsProvider(config, { state }) : undefined);
    const author =
      hasPoll && provider && config.github.auth === "gh"
        ? await currentAuthor(provider, result.diagnostics)
        : undefined;
    for (const repo of config.repos) {
      if (activeDeps.signal?.aborted) break;
      let repoPath: string;
      let runtimeRepo: RepoConfig | undefined;
      try {
        repoPath = await canonicalPath(expandPath(repo.path));
      } catch (error) {
        result.diagnostics.push(diag("repo", repo.path, undefined, "scan", error));
        continue;
      }
      try {
        const runtime = await resolveRepoRuntimeConfig(config, repo, repoPath);
        runtimeRepo = runtime.repo;
        for (const diagnostic of runtime.diagnostics)
          result.diagnostics.push({
            scope: "repo",
            repo: repoPath,
            stage: "scan",
            message: bound(diagnostic),
          });
      } catch (error) {
        runtimeRepo = repo;
        result.diagnostics.push(diag("repo", repoPath, undefined, "scan", error));
      }
      if (!repo.poll && !runtimeRepo?.scan) continue;
      result.repos += 1;
      if (runtimeRepo?.scan && !activeDeps.signal?.aborted)
        await pollScan(config, runtimeRepo, repoPath, provider, state, activeDeps, result);
      if (repo.poll && provider && author !== null && !activeDeps.signal?.aborted) {
        try {
          await pollRepo(config, runtimeRepo ?? repo, repoPath, author, provider, state, activeDeps, result);
        } catch (error) {
          result.diagnostics.push(diag("repo", repoPath, undefined, "list", error));
        }
      }
    }
    return result;
  } finally {
    lifecycle?.dispose();
    if (ownsState) state.close();
  }
}

export async function runPollLoop(config: Config, opts: PollLoopOptions = {}): Promise<void> {
  const intervalMs = opts.intervalMs ?? 10 * 60 * 1000;
  const lifecycle = opts.signal ? undefined : runSignalLifecycle();
  const signal = opts.signal ?? lifecycle?.signal;
  const state = opts.state ?? (await StateDb.open());
  const ownsState = !opts.state;
  try {
    const dailyLimitWarnings = opts.dailyLimitWarnings ?? new Set<string>();
    const provider =
      opts.provider ??
      (config.repos.some((repo) => repo.poll) ? buildGithubVcsProvider(config, { state }) : undefined);
    do {
      if (signal?.aborted) break;
      const result = await runPollOnce(config, {
        ...opts,
        ...(signal ? { signal } : {}),
        state,
        ...(provider ? { provider } : {}),
        dailyLimitWarnings,
      });
      emitDiagnostics(result, opts.stdout);
      if (signal?.aborted || opts.stop?.()) break;
      await pollSleep(intervalMs, signal, opts.sleep);
    } while (!signal?.aborted && !opts.stop?.());
  } finally {
    lifecycle?.dispose();
    if (ownsState) state.close();
  }
}

async function pollSleep(
  ms: number,
  signal: AbortSignal | undefined,
  sleep?: (ms: number) => Promise<void>,
): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", done);
      reject(error);
    };
    signal?.addEventListener("abort", done, { once: true });
    if (sleep) void sleep(ms).then(done, fail);
    else {
      timer = setTimeout(done, ms);
      timer.unref?.();
    }
  });
}
async function pollScan(
  config: Config,
  repo: RepoConfig,
  repoPath: string,
  provider: VcsProvider | undefined,
  state: StateDb,
  deps: PollDeps,
  result: PollResult,
): Promise<void> {
  const now = deps.now ?? (() => new Date().toISOString());
  const nowValue = now();
  const nowMs = Date.parse(nowValue);
  if (!Number.isFinite(nowMs)) {
    result.diagnostics.push({
      scope: "repo",
      repo: repoPath,
      stage: "scan",
      message: "invalid scheduler timestamp",
    });
    return;
  }
  let stateRepo: string;
  try {
    stateRepo = await safeRepoKey(repoPath);
  } catch (error) {
    result.diagnostics.push(diag("repo", repoPath, undefined, "scan", error));
    return;
  }
  const intervalMs = repo.scan_interval_minutes * 60_000;
  const sinceDays = Math.min(30, Math.max(1, Math.ceil(repo.scan_interval_minutes / (24 * 60)) + 1));
  let latest: { started_at: string } | undefined;
  try {
    latest = state.listRuns({ repo: stateRepo, sinceDays, now: nowValue }).find((run) => run.mode === "scan");
  } catch (error) {
    result.diagnostics.push(diag("repo", repoPath, undefined, "scan", error));
    return;
  }
  if (latest) {
    const startedAt = Date.parse(latest.started_at);
    if (!Number.isFinite(startedAt)) {
      result.diagnostics.push({
        scope: "repo",
        repo: repoPath,
        stage: "scan",
        message: "invalid scan run timestamp",
      });
      return;
    }
    if (startedAt + intervalMs > nowMs) return;
  }
  if (deps.signal?.aborted) return;
  let head: string;
  try {
    head = await committedHead(repoPath);
  } catch (error) {
    result.diagnostics.push(diag("repo", repoPath, undefined, "scan", error));
    return;
  }
  if (deps.signal?.aborted) return;
  const owner = randomUUID();
  let leased = false;
  try {
    leased = state.acquireScanLease(stateRepo, owner, head, nowValue, SCAN_LEASE_TTL_MS);
    if (!leased || deps.signal?.aborted) return;
    let githubRepo: string | undefined;
    if (repo.scan_issues) {
      try {
        githubRepo = parseGithubOrigin(await remoteUrl(repoPath));
      } catch (error) {
        result.diagnostics.push({
          scope: "repo",
          repo: repoPath,
          stage: "scan",
          message: `GitHub origin unavailable; issues skipped: ${bound(message(error))}`,
        });
      }
    }
    const scan = deps.scan ?? runScan;
    const scanResult = await scan({
      repo: repoPath,
      persist: true,
      config,
      ...(deps.configDir ? { configDir: deps.configDir } : {}),
      state,
      ...(provider ? { vcs: provider } : {}),
      ...(githubRepo ? { githubRepo } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.modelOverrides ? { modelOverrides: deps.modelOverrides } : {}),
      ...(deps.stdout ? { stdout: deps.stdout } : {}),
      lease: { repo: stateRepo, owner, head },
    });
    if (scanResult.exitCode !== 0)
      result.diagnostics.push({
        scope: "repo",
        repo: repoPath,
        stage: "scan",
        message: bound(scanResult.text ?? `scan exited ${scanResult.exitCode}`),
      });
  } catch (error) {
    result.diagnostics.push(diag("repo", repoPath, undefined, "scan", error));
  } finally {
    if (leased) {
      try {
        state.releaseScanLease(stateRepo, owner);
      } catch (error) {
        result.diagnostics.push(diag("repo", repoPath, undefined, "scan", error));
      }
    }
  }
}

async function committedHead(repoPath: string): Promise<string> {
  const p = Bun.spawn(["git", "rev-parse", "HEAD"], {
    cwd: repoPath,
    stdout: "pipe",
    stderr: "pipe",
    env: sanitizedChildEnv(),
  });
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  if (code) throw new Error(stderr.trim() || "committed HEAD unavailable");
  const head = stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error("invalid committed HEAD");
  return head;
}

async function pollRepo(
  config: Config,
  repo: RepoConfig,
  repoPath: string,
  author: string | undefined,
  provider: VcsProvider,
  state: StateDb,
  deps: PollDeps,
  result: PollResult,
) {
  let prs: PrInfo[];
  try {
    prs = await provider.listOpenPrs(parseGithubOrigin(await remoteUrl(repoPath)), author);
    if (repo.authors.length > 0) {
      const authors = new Set(repo.authors.map(norm));
      prs = prs.filter((pr) => authors.has(norm(pr.author)));
    }
  } catch (error) {
    result.diagnostics.push(diag("repo", repoPath, undefined, "list", error));
    return;
  }
  const limit = config.poll.max_daily_cost_usd;
  const warnings = deps.dailyLimitWarnings ?? new Set<string>();
  for (const pr of prs) {
    if (deps.signal?.aborted) break;
    // Initial admission and command/automatic rechecks use the same live snapshot.
    const budgetOpen = (subscriptionOnly = false) => {
      if (limit === undefined) return true;
      const now = deps.now?.() ?? new Date().toISOString();
      // State projects API/unknown spend only; subscription dollars remain notional.
      // Mixed incomplete API components still close admission, even at a zero lower bound.
      const accounting = state.dailyRunCostAccounting({ repo: pr.repo, now });
      if (accounting.cost_complete && (accounting.cost_usd < limit || subscriptionOnly)) return true;
      const warning = `${norm(pr.repo)}:${new Date(now).toISOString().slice(0, 10)}`;
      if (!warnings.has(warning)) {
        warnings.add(warning);
        result.diagnostics.push({
          scope: "repo",
          repo: repoPath,
          stage: "review",
          message: accounting.cost_complete
            ? `daily cost limit reached: $${accounting.cost_usd.toFixed(2)} >= $${limit.toFixed(2)}`
            : `daily cost accounting incomplete: known lower bound $${accounting.cost_usd.toFixed(2)}; automatic spending deferred`,
        });
      }
      return false;
    };
    await pollPr(config, repo, repoPath, pr, provider, state, deps, result, budgetOpen);
  }
}

type OversizedRefusal = { planned: number; max: number; message?: string };

function oversizedRefusal(value: unknown): OversizedRefusal | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.exitCode !== 2 || record.refusalReason === "cost") return null;
  const planned =
    numberField(record, "plannedRuns") ?? numberField(record, "planned") ?? numberField(record, "reviewRuns");
  const max =
    numberField(record, "maxPlannedRuns") ??
    numberField(record, "max_planned_runs") ??
    numberField(record, "max");
  if (planned == null || max == null) return null;
  const message = stringField(record, "text") ?? stringField(record, "message");
  return { planned, max, ...(message ? { message } : {}) };
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

class OversizedSummaryPostError extends Error {
  constructor(cause: unknown) {
    super(message(cause), { cause });
    this.name = "OversizedSummaryPostError";
  }
}

async function postOversizedSummary(input: {
  repo: RepoConfig;
  pr: PrInfo;
  provider: VcsProvider;
  state: StateDb;
  refusal: OversizedRefusal;
  deps?: Pick<PollDeps, "abortRun">;
}) {
  if (!input.repo.post) return;
  const runId = randomUUID();
  const summary = oversizedSummary(input.refusal);
  const current = input.state.getPrState(input.pr.repo, input.pr.number);
  const existingSummaryId = current?.summary_comment_id;
  input.state.startRun({
    id: runId,
    repo: input.pr.repo,
    pr: input.pr.number,
    mode: "pr",
    planned: input.refusal.planned,
    // This separate row only posts a deterministic summary; it never runs a model.
    cost_usd: 0,
    cost_complete: true,
    completed: 0,
    pid: process.pid,
  });
  try {
    const posted = await input.provider
      .postReview(
        { repo: input.pr.repo, number: input.pr.number },
        {
          commitId: input.pr.head_sha,
          event: "COMMENT",
          comments: [],
          summaryMarkdown: summary,
          ...(existingSummaryId ? { existingSummaryId } : {}),
        },
      )
      .catch((error: unknown) => {
        throw new OversizedSummaryPostError(error);
      });
    input.state.recordSuccessfulPost({
      repo: input.pr.repo,
      pr: input.pr.number,
      head_sha: current?.last_reviewed_sha ?? input.pr.head_sha,
      summary_comment_id: posted.summaryId,
      run_id: runId,
      findings: [],
      status: "refused",
      summary_markdown: summary,
    });
  } catch (error) {
    try {
      await (input.deps?.abortRun ?? ((state, id) => state.abortRun(id)))(input.state, runId);
    } catch {
      // Preserve original post/state error; pollPr records that diagnostic.
    }
    throw error;
  }
}

function oversizedSummary(refusal: OversizedRefusal): string {
  return [
    "<!-- revu:summary -->",
    "",
    "## revu review not run",
    "",
    `Planned reviewer runs: ${refusal.planned}.`,
    `Configured max_planned_runs: ${refusal.max}.`,
    "",
    "This PR is too large for automatic poll review. Narrow the diff, use `--profile standard` to avoid deep escalation, or rerun manually with `--force` if this size is intentional.",
    ...(refusal.message ? ["", refusal.message] : []),
  ].join("\n");
}

async function pollPr(
  config: Config,
  repo: RepoConfig,
  repoPath: string,
  pr: PrInfo,
  provider: VcsProvider,
  state: StateDb,
  deps: PollDeps,
  result: PollResult,
  budgetOpen: (subscriptionOnly?: boolean) => boolean,
) {
  const item: PollPrResult = {
    repo: pr.repo,
    pr: pr.number,
    head_sha: pr.head_sha,
    reviewed: false,
    feedback: false,
    staticResynced: false,
  };
  result.prs.push(item);
  const current = state.getPrState(pr.repo, pr.number);
  const reviewRunner = deps.review ?? runPrReview;
  const routeBudgetOpen = () => {
    if (config.poll.max_daily_cost_usd === undefined) return true;
    const accounting = state.dailyRunCostAccounting({
      repo: pr.repo,
      now: deps.now?.() ?? new Date().toISOString(),
    });
    // Complete ledgers proceed to actual route admission, never poll-side prediction.
    // Preserve once-per-day budget diagnostics; this result does not admit a dispatch.
    budgetOpen();
    return accounting.cost_complete;
  };
  const leaseDiagnostic = (text: string) =>
    result.diagnostics.push({
      scope: "pr",
      repo: pr.repo,
      pr: pr.number,
      stage: "review",
      message: bound(text),
    });
  const host = buildCommandHost({
    config,
    repo,
    repoPath,
    pr,
    provider,
    state,
    deps,
    canSpend: routeBudgetOpen,
    onDiagnostic: leaseDiagnostic,
  });
  const { decorateRunner, reviewSignal } = host;
  const acquireReviewLease = host.opts.acquireReviewLease;
  let command: Awaited<ReturnType<typeof processPrCommands>> = { reviewRan: false };
  try {
    try {
      const replyAuthorLogin =
        config.github.auth === "app" ||
        (repo.post &&
          provider.listIssueComments &&
          provider.postIssueComment &&
          provider.addIssueCommentReaction)
          ? await provider.currentUser()
          : undefined;
      const expectedBotLogin = config.github.auth === "app" ? replyAuthorLogin : undefined;
      command = await processPrCommands({
        ...host.opts,
        ...(expectedBotLogin ? { expectedBotLogin } : {}),
        ...(replyAuthorLogin ? { replyAuthorLogin } : {}),
      });
    } catch (error) {
      result.diagnostics.push(diag("pr", pr.repo, pr.number, "review", error));
    }
    try {
      const reopenNoop =
        current?.last_polled_nothing_reviewed_sha === pr.head_sha &&
        isStrongerProfile(
          resolveProfile({ config, repo, automatic: true, ladder: true }).name,
          current.last_reviewed_profile,
        );
      const freshSha = reopenNoop
        ? null
        : repo.post &&
            (current?.summary_markdown?.includes("## revu review not run") ||
              (current?.last_polled_nothing_reviewed_sha === pr.head_sha &&
                current.last_polled_sha === pr.head_sha))
          ? current.last_polled_sha
          : repo.post
            ? current?.last_reviewed_sha
            : current?.last_polled_sha;
      const commandReview = command.command === "review" || command.command === "ultrareview";
      const skipAutomatic = pr.is_draft === true || commandReview || command.command === "ignore";
      item.reviewed = command.reviewRan;
      if (
        !reviewSignal.aborted &&
        !skipAutomatic &&
        (await routeBudgetOpen()) &&
        !current?.ignored_at &&
        freshSha !== pr.head_sha &&
        current?.last_attempted_sha?.toLowerCase() !== pr.head_sha.toLowerCase()
      ) {
        if (!(await acquireReviewLease())) {
          leaseDiagnostic("review lease unavailable; automatic review deferred");
        } else {
          const modelOverrides = reviewModelOverrides(deps.modelOverrides);
          let claimedHead: string | undefined;
          let dispatched = config.poll.max_daily_cost_usd === undefined;
          const releaseUndispatched = () => {
            if (claimedHead && !dispatched)
              state.releaseReviewAttempt({ repo: pr.repo, number: pr.number, head_sha: claimedHead });
          };
          const reviewRunId = randomUUID();
          const review = await reviewRunner({
            runId: reviewRunId,
            ...(deps.runner ? { runner: deps.runner } : {}),
            wrapRunner: (runner) =>
              decorateRunner(runner, reviewRunId, () => {
                dispatched = true;
              }),
            number: pr.number,
            repo: repoPath,
            config,
            ...(deps.configDir ? { configDir: deps.configDir } : {}),
            provider,
            state,
            post: repo.post,
            onBeforeReviewPost: host.guardReviewPost,
            automatic: true,
            onModelExecution: (headSha) => {
              if (
                !state.claimReviewAttempt({
                  repo: pr.repo,
                  number: pr.number,
                  head_sha: headSha,
                  exclusive: true,
                })
              )
                throw new Error("automatic review already attempted for this head");
              claimedHead = headSha;
            },
            ...(deps.force === undefined ? {} : { force: deps.force }),
            ...(deps.stdout ? { stdout: deps.stdout } : {}),
            ...(modelOverrides ? { modelOverrides } : {}),
            showPollTip: false,
            signal: reviewSignal,
          }).catch((error) => {
            releaseUndispatched();
            throw error;
          });
          if (review.exitCode !== 0) releaseUndispatched();
          const refusal = deps.force ? null : oversizedRefusal(review);
          if (refusal) {
            try {
              await postOversizedSummary({ repo, pr, provider, state, refusal, deps });
            } catch (error) {
              if (claimedHead && error instanceof OversizedSummaryPostError)
                state.releaseReviewAttempt({ repo: pr.repo, number: pr.number, head_sha: claimedHead });
              throw error;
            }
            state.markPolled({ repo: pr.repo, number: pr.number, head_sha: pr.head_sha });
          } else {
            item.reviewed = review.exitCode === 0 && !review.nothingReviewed;
            if (review.exitCode === 0)
              state.markPolled({
                repo: pr.repo,
                number: pr.number,
                head_sha: pr.head_sha,
                nothingReviewed: review.nothingReviewed === true,
              });
          }
        }
      }
    } catch (error) {
      result.diagnostics.push(diag("pr", pr.repo, pr.number, "review", error));
    }
    // Review deferral must not starve completed CI or advance review/head state.
    const latest = state.getPrState(pr.repo, pr.number);
    if (!item.reviewed && latest?.static_pending && latest.summary_comment_id && latest.summary_markdown) {
      try {
        item.staticResynced = await resyncStaticSummary({
          repo,
          repoPath,
          pr,
          provider,
          state,
          summary: latest.summary_markdown,
          summaryId: latest.summary_comment_id,
          deps,
        });
      } catch (error) {
        result.diagnostics.push(diag("pr", pr.repo, pr.number, "review", error));
      }
    }
  } finally {
    host.release();
  }
  if (deps.signal?.aborted) return;
  try {
    const modelOverrides = classifierModelOverrides(deps.modelOverrides);
    const feedback = await (deps.feedback ?? runFeedbackCommand)({
      pr: pr.number,
      repo: repoPath,
      config,
      provider,
      state,
      ...(deps.configDir ? { configDir: deps.configDir } : {}),
      ...(deps.stdout ? { stdout: deps.stdout } : {}),
      ...(modelOverrides ? { modelOverrides } : {}),
    });
    item.feedback = feedback.exitCode === 0;
  } catch (error) {
    result.diagnostics.push(diag("pr", pr.repo, pr.number, "feedback", error));
  }
}

function classifierModelOverrides(
  overrides: Partial<ModelStats> | undefined,
): Partial<ModelStats> | undefined {
  return overrides?.classifier ? { classifier: overrides.classifier } : undefined;
}

async function currentAuthor(provider: VcsProvider, diagnostics: PollDiagnostic[]) {
  try {
    return await provider.currentUser();
  } catch (error) {
    diagnostics.push(diag("repo", "*", undefined, "list", error));
    return null;
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

async function remoteUrl(repoPath: string): Promise<string> {
  const p = Bun.spawn(["git", "config", "--get", "remote.origin.url"], {
    cwd: repoPath,
    stdout: "pipe",
    stderr: "pipe",
    env: sanitizedChildEnv(),
  });
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  if (code) throw new Error(stderr.trim() || "remote origin not found");
  return stdout.trim();
}

export function emitDiagnostics(result: PollResult, output: ((text: string) => void) | undefined): void {
  if (!output) return;
  for (const item of result.diagnostics) {
    const pr = item.pr === undefined ? "" : ` pr#${item.pr}`;
    output(`[revu poll] ${item.scope} ${item.repo}${pr} ${item.stage}: ${item.message}`);
  }
}

function diag(
  scope: PollDiagnostic["scope"],
  repo: string,
  pr: number | undefined,
  stage: PollDiagnostic["stage"],
  error: unknown,
): PollDiagnostic {
  return { scope, repo, ...(pr === undefined ? {} : { pr }), stage, message: bound(message(error)) };
}
function norm(value: string): string {
  return value.trim().toLowerCase();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bound(value: string): string {
  return value.length > 300 ? `${value.slice(0, 297)}...` : value;
}
