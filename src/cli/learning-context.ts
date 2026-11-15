import { type Config, resolveRepoRuntimeConfig } from "../config.ts";
import { LearningStore } from "../memory/learnings.ts";
import { canonicalPath } from "../path.ts";
import { safeRepoKey } from "./local.ts";
import { localReviewRoot } from "./local-repo.ts";

export interface LearningContext {
  store: LearningStore;
  repoKey: string;
  /** Storage owner; legacy aliases keep their original directory and key. */
  repoPath: string;
  policyPath: string;
  learningMode: "user" | "repo";
  /** Coordinate root for Git-root-relative learning patterns, not the store directory. */
  promotionRoot: string;
}

/** Resolve storage, policy and pattern coordinates once from host-selected checkout context. */
export async function resolveLearningContext(input: {
  config: Config;
  cwd: string;
  repoKey?: string;
  canonical?: boolean;
  gitRootPatterns?: boolean;
}): Promise<LearningContext> {
  const cwd = await canonicalPath(input.cwd);
  const root = await localReviewRoot(cwd).catch(() => undefined);
  const canonical =
    input.canonical !== false && root && (!input.repoKey || (await safeRepoKey(root)) === input.repoKey);
  const repoPath = canonical ? root : cwd;
  const policyPath = repoPath;
  const repoKey = input.repoKey ?? (await safeRepoKey(repoPath));
  let configured: Config["repos"][number] | undefined;
  for (const item of input.config.repos) {
    if ((await canonicalPath(item.path)) === policyPath) {
      configured = item;
      break;
    }
  }
  const runtime = await resolveRepoRuntimeConfig(input.config, configured, policyPath);
  const learningMode = runtime.repo?.learnings ?? "user";
  return {
    repoPath,
    policyPath,
    repoKey,
    learningMode,
    promotionRoot: input.gitRootPatterns && root ? root : repoPath,
    store: LearningStore.forRepo(learningMode, repoKey, repoPath),
  };
}
