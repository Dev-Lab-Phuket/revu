import { randomUUID } from "node:crypto";
import type { RepoConfig } from "../config.ts";
import { resolveRepoRuntimeConfig } from "../config.ts";
import { git } from "../input/git.ts";
import { canonicalPath, expandPath, parseGithubOrigin } from "../path.ts";
import { buildGithubVcsProvider } from "../providers.ts";
import { type ScanIssueVcs, canonicalScanIssueRepo } from "../scan/issues.ts";
import { persistScanFindings } from "../scan/persist.ts";
import { StateDb } from "../state/db.ts";
import type { LocalReviewOptions, LocalReviewResult } from "./local.ts";
import { runLocalReview, safeRepoKey } from "./local.ts";

type ScanLeaseHandoff = {
  repo: string;
  owner: string;
  head: string;
};

export type ScanOptions = Pick<
  LocalReviewOptions,
  | "config"
  | "configDir"
  | "runner"
  | "context"
  | "learningStore"
  | "force"
  | "fresh"
  | "quiet"
  | "outputFormat"
  | "prompt"
  | "modelOverrides"
  | "stdout"
  | "stderr"
  | "signal"
  | "now"
  | "failOn"
  | "state"
> & {
  repo?: string | undefined;
  profile?: string | undefined;
  persist?: boolean | undefined;
  vcs?: ScanIssueVcs | undefined;
  githubRepo?: string | undefined;
  /** @internal poller-only scan lease handoff. */
  lease?: ScanLeaseHandoff | undefined;
};

/** Scans committed HEAD; persistence requires explicit opt-in. */
export async function runScan(options: ScanOptions): Promise<LocalReviewResult> {
  const {
    repo,
    persist,
    configDir,
    state: injectedState,
    vcs: injectedVcs,
    githubRepo: injectedGithubRepo,
    lease: handedLease,
    ...local
  } = options;
  if (!persist)
    return runLocalReview({
      ...local,
      ...(configDir ? { configDir } : {}),
      ...(repo ? { repo } : {}),
      mode: "scan",
      profile: options.profile ?? "scan",
      noState: true,
      noCache: true,
    });

  const root = await canonicalPath(expandPath(repo ?? process.cwd()));
  const configuredRepo = await configuredRepoFor(options.config.repos, root);
  const runtime = await resolveRepoRuntimeConfig(options.config, configuredRepo, root);
  const emitted = new Set(runtime.diagnostics);
  for (const diagnostic of runtime.diagnostics) options.stderr?.(bound(diagnostic));
  const state = injectedState ?? (await StateDb.open());
  const ownedState = !injectedState;
  let lease: { repo: string; owner: string } | undefined;
  try {
    const stateRepo = await safeRepoKey(root);
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    const owner = handedLease?.owner ?? randomUUID();
    if (handedLease) {
      if (handedLease.repo !== stateRepo || handedLease.head !== head)
        throw new Error("scan lease handoff mismatch");
    } else if (
      !state.acquireScanLease(
        stateRepo,
        owner,
        head,
        options.now?.() ?? new Date().toISOString(),
        24 * 60 * 60 * 1000,
      )
    ) {
      const text = "scan already in progress";
      options.stderr?.(text);
      return { exitCode: 2, reportPath: "", findings: 0, text };
    } else {
      lease = { repo: stateRepo, owner };
    }
    const issueDiagnostics: string[] = [];
    const issues = runtime.repo?.scan_issues === true;
    let githubRepo = injectedGithubRepo;
    if (issues && !githubRepo) {
      try {
        githubRepo = parseGithubOrigin(
          (await git(root, ["config", "--get", "remote.origin.url"])).slice(0, 300),
        );
      } catch {
        issueDiagnostics.push("GitHub origin unavailable; issues skipped");
      }
    }
    if (issues && githubRepo) {
      try {
        githubRepo = canonicalScanIssueRepo(githubRepo);
      } catch {
        githubRepo = undefined;
        issueDiagnostics.push("invalid GitHub repository; issues skipped");
      }
    }
    let vcs = injectedVcs;
    if (issues && githubRepo && !vcs) {
      try {
        vcs = buildGithubVcsProvider(options.config, { state, defaultRepo: githubRepo });
      } catch (error) {
        issueDiagnostics.push(`GitHub issues unavailable: ${bound(message(error))}`);
      }
    }
    return await runLocalReview({
      ...local,
      ...(configDir ? { configDir } : {}),
      repo: root,
      mode: "scan",
      profile: options.profile ?? "scan",
      state,
      noState: false,
      noCache: true,
      stderr: (line) => {
        if (!emitted.delete(line)) options.stderr?.(line);
      },
      onScanPersist: async (context) => {
        const stateRepo = state.getRun(context.runId)?.repo;
        if (!stateRepo) throw new Error("scan run state unavailable");
        const result = await persistScanFindings(
          {
            ...context,
            now: context.now(),
            owner,
            leaseNow: () => options.now?.() ?? new Date().toISOString(),
            state: {
              listOpenScanFindings: () => state.listOpenScanFindings(stateRepo),
              listScanFindings: (_repo, status) => state.listScanFindings(stateRepo, status),
              listFixedScanFindingsWithOpenIssues: (_repo, limit) =>
                state.listFixedScanFindingsWithOpenIssues(stateRepo, limit),
              applyScanWritePlan: (plan) => state.applyScanWritePlan({ ...plan, repo: stateRepo }),
              renewScanLease: (_repo, owner, now) => state.renewScanLease(stateRepo, owner, now),
              updateScanFindingIssue: (_repo, fingerprint, issue, now) =>
                state.updateScanFindingIssue(stateRepo, fingerprint, issue, now),
            },
          },
          {
            ...(runtime.repo?.scan_fallback_owner ? { fallbackOwner: runtime.repo.scan_fallback_owner } : {}),
            ...(githubRepo ? { githubRepo } : {}),
            issues,
            ...(runtime.repo?.scan_close_resolved === undefined
              ? {}
              : { closeResolved: runtime.repo.scan_close_resolved }),
            ...(vcs ? { vcs } : {}),
          },
        );
        const diagnostics = [
          ...issueDiagnostics,
          ...result.diagnostics,
          ...(result.issues?.diagnostics ?? []),
          ...(result.issues?.errors.map(({ operation, message }) => `${operation}: ${message}`) ?? []),
        ].map(bound);
        return diagnostics.length
          ? { issues: { failed: result.issues?.errors.length ?? 0, diagnostics } }
          : undefined;
      },
    });
  } finally {
    if (lease) state.releaseScanLease(lease.repo, lease.owner);
    if (ownedState) state.close();
  }
}

async function configuredRepoFor(
  repos: readonly RepoConfig[],
  root: string,
): Promise<RepoConfig | undefined> {
  for (const repo of repos) {
    if ((await canonicalPath(expandPath(repo.path))) === root) return repo;
  }
  return undefined;
}

function bound(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
