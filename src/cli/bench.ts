import { readGolden } from "../bench/golden.ts";
import { type BenchScore, type Golden, scoreGolden } from "../bench/index.ts";
import { captureGolden, writeGolden } from "../bench/record.ts";
import type { Config } from "../config.ts";
import { git } from "../input/git.ts";
import { canonicalPath, expandPath, parseGithubOrigin } from "../path.ts";
import { buildGithubVcsProvider } from "../providers.ts";
import { StateDb } from "../state/db.ts";
import type { VcsProvider } from "../vcs/provider.ts";

interface BenchMetrics {
  recall: number | null;
  precision: number | null;
  coverage: number | null;
}
const nullMetrics: BenchMetrics = { recall: null, precision: null, coverage: null };

export interface BenchCommandOptions {
  pr: number;
  repo?: string;
  config: Config;
  run?: string;
  json?: boolean;
  provider?: VcsProvider;
  state?: StateDb;
  stdout?: (text: string) => void;
}

export async function runBenchRecordCommand(
  opts: BenchCommandOptions,
): Promise<{ exitCode: number; path?: string }> {
  try {
    const target = await benchTarget(opts.repo);
    const state = opts.state ?? (await StateDb.open());
    try {
      const provider =
        opts.provider ?? buildGithubVcsProvider(opts.config, { state, defaultRepo: target.repo });
      const golden = await captureGolden(provider, { repo: target.repo, number: opts.pr });
      const file = await writeGolden(target.root, golden);
      opts.stdout?.(`Recorded ${file} (${golden.entries.length} inline review threads, ${golden.head_sha})`);
      return { exitCode: 0, path: file };
    } finally {
      if (!opts.state) state.close();
    }
  } catch (error) {
    opts.stdout?.(`Benchmark record unavailable: ${reason(error)}`);
    return { exitCode: 1 };
  }
}

export async function runBenchScoreCommand(
  opts: BenchCommandOptions,
): Promise<{ exitCode: number; result: BenchResult }> {
  let target: Awaited<ReturnType<typeof benchTarget>>;
  try {
    target = await benchTarget(opts.repo);
  } catch (error) {
    return emit(opts, unavailable(reason(error)));
  }
  const golden = await currentGolden(target.root, target.repo, opts.pr);
  if ("error" in golden) return emit(opts, unavailable(golden.error));
  const state = opts.state ?? (await StateDb.open());
  try {
    const selected = opts.run
      ? selectExact(state, opts.run, target.repo, opts.pr, golden.value)
      : selectNewest(state, target.repo, opts.pr, golden.value);
    if ("error" in selected) return emit(opts, unavailable(selected.error, golden.digest));
    const score = scoreGolden(golden.value, {
      ...selected.value.snapshot,
      golden_bytes: null,
      golden_digest: null,
    });
    return emit(
      opts,
      fromScore(
        score,
        selected.value.digest,
        golden.digest,
        selected.value.snapshot.run_id,
        golden.value.head_sha,
      ),
    );
  } finally {
    if (!opts.state) state.close();
  }
}

export interface BenchResult {
  status: "ok" | "unscorable";
  reason: string | null;
  metrics: typeof nullMetrics;
  run_id: string | null;
  run_digest: string | null;
  golden_digest: string | null;
  head_sha: string | null;
  pairs: BenchScore["pairs"];
  ambiguous: boolean;
  unmatched_golden: BenchScore["unmatched_golden"];
  unmatched_predictions: BenchScore["unmatched_predictions"];
  exclusions: BenchScore["exclusions"];
  unjudged: number | null;
  counts: Record<string, number> | null;
}

async function benchTarget(repoPath: string | undefined) {
  const cwd = await canonicalPath(expandPath(repoPath ?? process.cwd()));
  const root = await canonicalPath(await git(cwd, ["rev-parse", "--show-toplevel"]));
  return { root, repo: parseGithubOrigin(await git(root, ["config", "--get", "remote.origin.url"])) };
}

async function currentGolden(root: string, repo: string, pr: number) {
  const value = await readGolden(root, repo, pr);
  return value.status === "ok"
    ? { value: value.golden, digest: value.digest }
    : { error: `golden unavailable: ${value.reason}` };
}

function selectExact(state: StateDb, run: string, repo: string, pr: number, golden: Golden) {
  const detail = state.getRun(run);
  if (!detail) return { error: "run snapshot not found" };
  if ((detail as { status?: string }).status === "partial") return { error: "partial run" };
  const snapshot = state.getBenchmarkSnapshot(run);
  return compatible(detail, snapshot, repo, pr, golden)
    ? { value: snapshot }
    : { error: "run snapshot is incompatible" };
}

function selectNewest(state: StateDb, repo: string, pr: number, golden: Golden) {
  const snapshot = state.findBenchmarkSnapshot({
    repo,
    pr,
    head_sha: golden.head_sha,
    base_sha: golden.base_sha,
  });
  if (!snapshot) return { error: "no compatible complete full PR snapshot" };
  const detail = state.getRun(snapshot.snapshot.run_id);
  return compatible(detail, snapshot, repo, pr, golden)
    ? { value: snapshot }
    : { error: "run snapshot is incompatible" };
}

function compatible(
  detail: ReturnType<StateDb["getRun"]>,
  stored: ReturnType<StateDb["getBenchmarkSnapshot"]>,
  repo: string,
  pr: number,
  golden: Golden,
): stored is NonNullable<ReturnType<StateDb["getBenchmarkSnapshot"]>> {
  const snapshot = stored?.snapshot;
  return !!(
    detail &&
    detail.status === "completed" &&
    snapshot?.complete &&
    snapshot.mode === "pr" &&
    snapshot.scope === "full" &&
    snapshot.repo === repo &&
    snapshot.pr === pr &&
    snapshot.head_sha === golden.head_sha &&
    snapshot.target_base_sha === golden.base_sha
  );
}

function unavailable(reason: string, golden_digest: string | null = null): BenchResult {
  return {
    status: "unscorable",
    reason,
    metrics: nullMetrics,
    run_id: null,
    run_digest: null,
    golden_digest,
    head_sha: null,
    pairs: [],
    ambiguous: false,
    unmatched_golden: [],
    unmatched_predictions: [],
    exclusions: [],
    unjudged: null,
    counts: null,
  };
}

function fromScore(
  score: BenchScore,
  run_digest: string,
  golden_digest: string,
  run_id: string,
  head_sha: string,
): BenchResult {
  return {
    status: score.status,
    reason: score.reasons.join("; ") || null,
    metrics: { recall: score.recall, precision: score.precision, coverage: score.coverage },
    run_id,
    run_digest,
    golden_digest,
    head_sha,
    pairs: score.pairs,
    ambiguous: score.ambiguous,
    unmatched_golden: score.unmatched_golden,
    unmatched_predictions: score.unmatched_predictions,
    exclusions: score.exclusions,
    unjudged: score.unjudged,
    counts: {
      eligible_real: score.eligible_real,
      tp: score.tp,
      fp: score.fp,
      fn: score.fn,
      unknown_matches: score.unknown_matches,
      unjudged: score.unjudged,
    },
  };
}

function emit(opts: BenchCommandOptions, result: BenchResult) {
  if (opts.json) opts.stdout?.(JSON.stringify(result));
  else if (result.status === "ok")
    opts.stdout?.(
      [
        `Recall ${show(result.metrics.recall)} Precision ${show(result.metrics.precision)} Coverage ${show(result.metrics.coverage)}`,
        `run ${result.run_id} ${result.run_digest} head ${result.head_sha ?? "-"} golden ${result.golden_digest}`,
        ...result.unmatched_golden.map(
          (entry) =>
            `unmatched ${entry.thread_id} ${entry.file ?? "-"}:${entry.line ?? "-"} ${entry.title} ${entry.verdict}`,
        ),
        ...result.exclusions.map((item) => `excluded ${item.entry.thread_id}: ${item.reason}`),
        `ambiguous: ${result.ambiguous}; unjudged: ${result.unjudged}`,
      ].join("\n"),
    );
  else opts.stdout?.(`Benchmark score unavailable: ${result.reason}`);
  return { exitCode: result.status === "ok" ? 0 : 1, result };
}

function show(value: number | null) {
  return value === null ? "—" : value.toFixed(3);
}
function reason(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
