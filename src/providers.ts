import type { Config, RepoConfig } from "./config.ts";
import { GitContextProvider } from "./context/git.ts";
import { GitNexusContextProvider } from "./context/gitnexus.ts";
import type { GitNexusSnapshotPreparation } from "./context/gitnexus-snapshot.ts";
import type { ContextProvider } from "./context/provider.ts";
import { GitHubAppAuth } from "./github-app.ts";
import { FileMemoryProvider, type OutcomeStore } from "./memory/file.ts";
import { HindsightClient, HindsightMemoryProvider } from "./memory/hindsight.ts";
import { LearningStore } from "./memory/learnings.ts";
import type { MemoryProvider, TuiHitFilter } from "./memory/provider.ts";
import { renderReviewBank } from "./stages/recall.ts";
import type { StateDb } from "./state/db.ts";
import { GhVcsProvider } from "./vcs/gh.ts";

export interface ProviderDeps {
  context?: ContextProvider;
  prSnapshot?: GitNexusSnapshotPreparation;
  signal?: AbortSignal;
  memory?: MemoryProvider;
  learningStore?: LearningStore;
  outcomeStore?: OutcomeStore;
  hindsightClient?: HindsightClient;
  state?: StateDb;
  configHome?: string;
  warn?: (text: string) => void;
}
export interface GithubVcsDeps {
  state: StateDb;
  provider?: GhVcsProvider;
  defaultRepo?: string;
  auth?: Pick<GitHubAppAuth, "appIdentity" | "tokenForRepo">;
}

export function buildGithubVcsProvider(config: Config, deps: GithubVcsDeps): GhVcsProvider {
  if (deps.provider) return deps.provider;
  if (config.github.auth === "gh") return new GhVcsProvider();
  const appId = config.github.app_id;
  if (!appId) throw new Error("github.app_id is required when github.auth is app");
  const auth =
    deps.auth ??
    new GitHubAppAuth({
      appId,
      privateKeyPath: config.github.private_key_path,
      installations: config.github.installations,
      state: deps.state,
    });
  let currentUser: Promise<string> | undefined;
  return new GhVcsProvider("gh", {
    ...(deps.defaultRepo ? { defaultRepo: deps.defaultRepo } : {}),
    tokenForRepo: (repo) => auth.tokenForRepo(repo),
    currentUser: async () => {
      currentUser ??= auth
        .appIdentity()
        .then((identity) => {
          if (!identity.slug) throw new Error("GitHub App identity missing slug");
          return `${identity.slug}[bot]`;
        })
        .catch((error) => {
          if (currentUser === pending) currentUser = undefined;
          throw error;
        });
      const pending = currentUser;
      return currentUser;
    },
  });
}

export function buildContextProvider(config: Config, deps: ProviderDeps = {}): ContextProvider {
  if (deps.context) return deps.context;
  switch (config.context.provider) {
    case "git":
      return new GitContextProvider();
    case "gitnexus":
      return new GitNexusContextProvider({
        escalateFanIn: config.review.escalate_fan_in,
        ...(deps.prSnapshot ? { prSnapshot: deps.prSnapshot } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
  }
}

export function buildMemoryProvider(
  config: Config,
  repoKey: string,
  repoRoot: string,
  repoConfig?: Pick<RepoConfig, "learnings">,
  deps: ProviderDeps = {},
): MemoryProvider {
  if (deps.memory) return deps.memory;
  const learnings =
    deps.learningStore ?? learningStore(repoConfig?.learnings ?? "user", repoKey, repoRoot, deps.warn);
  const file = () => new FileMemoryProvider(learnings, deps.outcomeStore ?? deps.state ?? statelessOutcomes);
  switch (config.memory.provider) {
    case "file":
      return file();
    case "hindsight":
      try {
        return new HindsightMemoryProvider(
          learnings,
          deps.hindsightClient ?? hindsightClient(config, repoKey),
          buildTuiHitFilter(deps.state),
        );
      } catch (error) {
        deps.warn?.(`memory fallback to file: ${bound(message(error))}`);
        return file();
      }
  }
}

const statelessOutcomes: OutcomeStore = {
  retainOutcome: () => undefined,
  recallOutcomes: () => [],
};

export function buildTuiHitFilter(state?: StateDb): TuiHitFilter {
  return (repo, hits) => {
    const nonTui = hits.filter((hit) => !hit.tags.includes("source:tui"));
    // TUI projections require authoritative SQLite state; non-TUI recall stays available.
    if (!state) return nonTui;
    try {
      const selectedRepo = repo.trim().toLowerCase();
      return hits.filter((hit) => {
        if (!hit.tags.includes("source:tui")) return true;
        const value = (prefix: string) => {
          const values = hit.tags
            .filter((tag) => tag.startsWith(prefix))
            .map((tag) => tag.slice(prefix.length));
          return values.length === 1 && values[0] ? values[0] : undefined;
        };
        const [target, action, run, phase, outcome, version] = [
          "target:",
          "action:",
          "run:",
          "phase:",
          "outcome:",
          "retention:",
        ].map(value);
        if (phase !== "apply" || version !== "2" || !target || !action || !run || !isTuiOutcome(outcome))
          return false;
        try {
          return state.hasCurrentTuiProjection({
            repo: selectedRepo,
            actionId: action,
            runId: run,
            targetFingerprint: target,
            outcome,
          });
        } catch {
          return false;
        }
      });
    } catch {
      return nonTui;
    }
  };
}

function isTuiOutcome(value: string | undefined): value is "accepted" | "rejected" | "question" {
  return value === "accepted" || value === "rejected" || value === "question";
}

function hindsightClient(config: Config, repoKey: string): HindsightClient {
  return new HindsightClient({
    baseUrl: config.hindsight.url,
    reviewBankId: renderReviewBank(config.hindsight.bank_template, repoKey),
    mutationTimeoutMs: config.hindsight.mutation_timeout_ms,
  });
}

function learningStore(
  mode: RepoConfig["learnings"],
  repoKey: string,
  repoRoot: string,
  warn?: (text: string) => void,
): LearningStore {
  try {
    return LearningStore.forRepo(mode, repoKey, repoRoot);
  } catch (error) {
    warn?.(`learning store fallback to repo: ${bound(message(error))}`);
    return LearningStore.forRepo("repo", repoKey, repoRoot);
  }
}

function bound(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
