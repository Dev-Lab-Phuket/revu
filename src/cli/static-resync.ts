import type { RepoConfig } from "../config.ts";
import { replaceStaticChecksSection, replaceStaticSection } from "../output/summary.ts";
import {
  CHECK_RUN_NOT_FOUND_DETAIL,
  CiStaticRunner,
  type StaticRunner,
  type StaticRunnerKind,
  projectStaticChecks,
  runStaticStage,
} from "../stages/static.ts";
import type { StateDb } from "../state/db.ts";
import type { ReviewInput } from "../types.ts";
import type { PrInfo, VcsProvider } from "../vcs/provider.ts";

export interface StaticResyncDeps {
  staticRunner?: (kind: StaticRunnerKind) => StaticRunner;
}

export async function resyncStaticSummary(input: {
  repo: RepoConfig;
  repoPath: string;
  pr: PrInfo;
  provider: VcsProvider;
  state: StateDb;
  summary: string;
  summaryId: string;
  deps?: StaticResyncDeps;
}): Promise<boolean> {
  const tools = input.repo.static.filter((tool) => tool.runner === "ci");
  if (tools.length === 0) return false;
  const reviewInput: ReviewInput = {
    repo: input.pr.repo,
    cwd: input.repoPath,
    mode: "pr",
    pr: input.pr.number,
    base_sha: input.pr.base_sha,
    head_sha: input.pr.head_sha,
    hunks: [],
    changed_files: [],
  };
  const results = await runStaticStage(
    tools,
    reviewInput,
    input.deps?.staticRunner ?? ciRunner(input.provider, input.pr.repo),
  );
  const displayResults = retainUncreatedChecks(results);
  const nextSummary = replaceStaticChecksSection(
    replaceStaticSection(input.summary, displayResults),
    projectStaticChecks(displayResults),
  );
  const stillPending = displayResults.some((result) => result.status === "pending");
  if (nextSummary === input.summary) return stillPending;
  await input.provider.postReview(
    { repo: input.pr.repo, number: input.pr.number },
    {
      commitId: input.pr.head_sha,
      event: "COMMENT",
      comments: [],
      summaryMarkdown: nextSummary,
      existingSummaryId: input.summaryId,
    },
  );
  input.state.updateStaticSummary({
    repo: input.pr.repo,
    number: input.pr.number,
    summary_markdown: nextSummary,
    clearPending: !stillPending,
  });
  return true;
}

function retainUncreatedChecks(results: Awaited<ReturnType<typeof runStaticStage>>) {
  return results.map((result) =>
    result.status === "skipped" && result.detail === CHECK_RUN_NOT_FOUND_DETAIL
      ? { ...result, status: "pending" as const, detail: "check run not created yet" }
      : result,
  );
}

function ciRunner(provider: VcsProvider, repo: string): (kind: StaticRunnerKind) => StaticRunner {
  return (kind) => {
    if (kind !== "ci") throw new Error(`unsupported static resync runner: ${kind}`);
    return new CiStaticRunner(provider, repo);
  };
}
