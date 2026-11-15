import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { git } from "../input/git.ts";
import { type BenchmarkMetrics, findingFingerprint } from "../state/db.ts";
import type { Finding } from "../types.ts";
import { readGolden } from "./golden.ts";
import {
  MAX_PREDICTIONS,
  type Prediction,
  type PredictionSnapshot,
  isSafeRepoPath,
  normalizeSnapshot,
  scoreGolden,
} from "./index.ts";

const validSha = (value: string | null): string | null =>
  value && /^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(value) ? value : null;

export async function captureBenchmarkSnapshot(input: {
  runId: string;
  repo: string;
  pr: number | null;
  mode: PredictionSnapshot["mode"];
  scope: PredictionSnapshot["scope"];
  headSha: string | null;
  baseSha: string | null;
  targetBaseSha?: string | null;
  sourceRoot: string;
  targetRoot: string;
  findings: Finding[];
  capturedAt?: string;
  complete?: boolean;
  reasons?: string[];
}): Promise<{ snapshot: PredictionSnapshot; metrics: BenchmarkMetrics }> {
  const built = await predictions(input.repo, input.sourceRoot, input.findings);
  const reasons = [...(input.reasons ?? []), ...built.reasons];
  const headSha = validSha(input.headSha);
  const baseSha = validSha(input.baseSha);
  const targetBaseSha = validSha(input.targetBaseSha ?? input.baseSha);
  let tree_sha: string | null = null;
  if (headSha) {
    try {
      tree_sha = await git(input.sourceRoot, ["rev-parse", "--verify", `${headSha}^{tree}`]);
    } catch {
      reasons.push("reviewed tree unavailable");
    }
  }
  let golden_bytes: string | null = null;
  let golden_digest: string | null = null;
  let golden: Awaited<ReturnType<typeof readGolden>> | undefined;
  if (input.mode === "pr" && input.scope === "full" && input.pr !== null) {
    golden = await readGolden(input.targetRoot, input.repo, input.pr);
    if (golden.status === "ok") {
      golden_bytes = golden.bytes;
      golden_digest = golden.digest;
    }
  }
  const preliminary: PredictionSnapshot = {
    version: 1,
    run_id: input.runId,
    repo: input.repo,
    pr: input.pr,
    head_sha: headSha,
    tree_sha,
    base_sha: baseSha,
    target_base_sha: targetBaseSha,
    mode: input.mode,
    scope: input.scope,
    captured_at: input.capturedAt ?? new Date().toISOString(),
    complete: input.complete ?? true,
    completeness_reasons: [...new Set(reasons)].sort(),
    predictions: built.predictions,
    golden_bytes,
    golden_digest,
  };
  const normalized = normalizeSnapshot(preliminary);
  const snapshot = {
    ...normalized.snapshot,
    complete: preliminary.complete && !normalized.incomplete,
    completeness_reasons: normalized.reasons,
  };
  const capturedGolden = golden?.status === "ok" ? golden : undefined;
  const compatible =
    snapshot.complete &&
    capturedGolden?.golden.head_sha === headSha &&
    capturedGolden.golden.base_sha === targetBaseSha;
  const score = compatible
    ? scoreGolden(capturedGolden.golden, { ...snapshot, golden_bytes: null, golden_digest: null })
    : null;
  return {
    snapshot,
    metrics: {
      bench_recall: score?.recall ?? null,
      bench_precision: score?.precision ?? null,
      bench_coverage: score?.coverage ?? null,
      bench_golden_digest: golden_digest,
      bench_status: score?.status ?? null,
    },
  };
}

async function predictions(repo: string, cwd: string, findings: Finding[]) {
  const reasons: string[] = [];
  const result: Prediction[] = [];
  const seen = new Map<string, string>();
  const files = new Map<string, Promise<string | undefined>>();
  for (const finding of findings) {
    const text = await (files.get(finding.file) ?? sourceFile(cwd, finding.file));
    files.set(finding.file, Promise.resolve(text));
    const lineText = text?.split(/\r?\n/)[finding.line - 1];
    const fingerprint =
      lineText === undefined
        ? null
        : findingFingerprint({
            repo,
            file: finding.file,
            ...(finding.rule_id ? { rule_id: finding.rule_id } : {}),
            kind: finding.kind,
            lineText,
          });
    if (lineText === undefined) reasons.push(`prediction source unavailable: ${finding.file}`);
    const prediction: Prediction = {
      fingerprint,
      file: finding.file,
      line: finding.line,
      side: "RIGHT",
      title: finding.title,
      body:
        finding.body.length > 16_384
          ? finding.body.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/, "")
          : finding.body,
    };
    const key = JSON.stringify(prediction);
    if (fingerprint) {
      const coordinate = JSON.stringify([prediction.file, prediction.line, prediction.side]);
      const prior = seen.get(fingerprint);
      if (prior && prior !== coordinate) reasons.push(`conflicting prediction fingerprint: ${fingerprint}`);
      else seen.set(fingerprint, coordinate);
    }
    if (!result.some((item) => JSON.stringify(item) === key)) result.push(prediction);
  }
  if (result.length > MAX_PREDICTIONS) {
    reasons.push("prediction limit exceeded");
    return { predictions: [], reasons };
  }
  return {
    predictions: result.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    reasons,
  };
}

async function sourceFile(root: string, file: string): Promise<string | undefined> {
  if (!isSafeRepoPath(file)) return undefined;
  const base = await realpath(root).catch(() => undefined);
  if (!base) return undefined;
  const target = path.resolve(base, file);
  if (!target.startsWith(`${base}${path.sep}`)) return undefined;
  const actual = await realpath(target).catch(() => undefined);
  if (!actual?.startsWith(`${base}${path.sep}`)) return undefined;
  return readFile(actual, "utf8").catch(() => undefined);
}
