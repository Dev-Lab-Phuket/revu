import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { Config } from "../config.ts";
import { type FeedbackOptions, type FeedbackResult, runFeedback } from "../feedback/run.ts";
import { git } from "../input/git.ts";
import { LearningStore } from "../memory/learnings.ts";
import { expandPath, parseGithubOrigin } from "../path.ts";
import { buildGithubVcsProvider, buildMemoryProvider } from "../providers.ts";
import type { DecisionClient } from "../runner/decision.ts";
import { createRunner } from "../runner/routing.ts";
import type { Runner } from "../runner/runner.ts";
import { StateDb } from "../state/db.ts";
import type { ModelStats } from "../types.ts";
import type { VcsProvider } from "../vcs/provider.ts";

export interface FeedbackCliOptions {
  pr?: number | undefined;
  repo?: string | undefined;
  config: Config;
  configDir?: string;
  provider?: VcsProvider | undefined;
  state?: StateDb | undefined;
  runner?: Runner | undefined;
  store?: LearningStore | undefined;
  memory?: FeedbackOptions["memory"] | undefined;
  stdout?: ((text: string) => void) | undefined;
  runFeedback?: ((opts: FeedbackOptions) => Promise<FeedbackResult>) | undefined;
  classifierModel?: string | undefined;
  modelOverrides?: Partial<ModelStats> | undefined;
  decisionClient?: DecisionClient | undefined;
}

export async function runFeedbackCommand(opts: FeedbackCliOptions): Promise<{ exitCode: number }> {
  const repoPath = await canonicalPath(expandPath(opts.repo ?? process.cwd()));
  const repoKey = parseGithubOrigin(await git(repoPath, ["config", "--get", "remote.origin.url"]));
  const state = opts.state ?? (await StateDb.open());
  const owns = !opts.state;
  try {
    const provider = opts.provider ?? buildGithubVcsProvider(opts.config, { state, defaultRepo: repoKey });
    const pr = opts.pr ?? (await inferPr(provider, repoPath));
    const cfg = await repoConfigFor(opts.config, repoPath);
    const memory = opts.memory
      ? opts.memory
      : await memoryFor(opts.config, repoKey, repoPath, cfg, state, opts.store);
    const expectedBotLogin = await resolveExpectedBotLogin(opts.config, provider, opts.stdout);
    if (opts.config.github.auth === "app" && !expectedBotLogin) return { exitCode: 1 };
    const modelOverrides = opts.modelOverrides;
    const result = await (opts.runFeedback ?? runFeedback)({
      repoPath,
      repoKey,
      pr,
      config: opts.config,
      ...(opts.configDir ? { configDir: opts.configDir } : {}),
      provider,
      db: state,
      store: opts.store ?? LearningStore.forRepo(cfg?.learnings ?? "user", repoKey, repoPath),
      memory,
      repoConfig: cfg,
      runner: opts.runner ?? createRunner(opts.config),
      ...(opts.stdout ? { stdout: opts.stdout } : {}),
      expectedBotLogin,
      ...(modelOverrides ? { modelOverrides } : {}),
      ...(opts.classifierModel ? { classifierModel: opts.classifierModel } : {}),
      ...(opts.decisionClient ? { decisionClient: opts.decisionClient } : {}),
    });
    opts.stdout?.(
      `Feedback ${result.status}: processed ${result.processed}, learned ${result.learned}, acked ${result.acked}, resolved ${result.resolved}`,
    );
    return { exitCode: result.status === "ok" ? 0 : 1 };
  } finally {
    if (owns) state.close();
  }
}

async function inferPr(provider: VcsProvider, repoPath: string): Promise<number> {
  if (!provider.currentPrNumber)
    throw new Error("feedback PR required: VCS provider cannot infer current branch PR");
  return provider.currentPrNumber(repoPath);
}
async function resolveExpectedBotLogin(
  config: Config,
  provider: VcsProvider,
  stdout?: (text: string) => void,
) {
  if (config.github.auth !== "app") return undefined;
  try {
    return await provider.currentUser();
  } catch (error) {
    stdout?.(
      `Feedback partial: app identity lookup failed (${error instanceof Error ? error.name : "error"})`,
    );
    return undefined;
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

async function repoConfigFor(config: Config, repoPath: string) {
  for (const item of config.repos) {
    if ((await canonicalPath(expandPath(item.path))) === repoPath) return item;
  }
  return undefined;
}

async function memoryFor(
  config: Config,
  repoKey: string,
  repoPath: string,
  repoConfig: Awaited<ReturnType<typeof repoConfigFor>>,
  state: StateDb,
  store?: LearningStore,
) {
  const provider = await buildMemoryProvider(config, repoKey, repoPath, repoConfig, {
    ...(store ? { learningStore: store } : {}),
    state,
  });
  return {
    retainOutcome: (
      finding: Parameters<NonNullable<FeedbackOptions["memory"]>["retainOutcome"]>[0],
      outcome: Parameters<NonNullable<FeedbackOptions["memory"]>["retainOutcome"]>[1],
      note: Parameters<NonNullable<FeedbackOptions["memory"]>["retainOutcome"]>[2],
    ) => provider.retainOutcome(repoKey, finding, outcome, note),
  } as never;
}
