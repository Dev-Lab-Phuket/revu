import { createHash } from "node:crypto";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const GOLDEN_VERSION = 1 as const;
export const SNAPSHOT_VERSION = 1 as const;
export const MAX_PREDICTIONS = 10_000;
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const MAX_MATCH_WORK = 100_000;

export type Side = "LEFT" | "RIGHT";
export type BenchVerdict = "real" | "false" | "unknown";
const sha = z.string().regex(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/);
const repo = z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/);
const utc = z
  .string()
  .datetime({ offset: true })
  .refine((value) => value.endsWith("Z"));
const bounded = (max: number) => z.string().min(1).max(max);
const safePath = z.string().min(1).max(4096).refine(isSafeRepoPath, "unsafe repository path");
const coordinate = z.object({
  file: safePath.nullable(),
  line: z.number().int().positive().nullable(),
  side: z.enum(["LEFT", "RIGHT"]).nullable(),
});

const locationRange = {
  line: z.number().int().positive().optional(),
  end_line: z.number().int().positive().optional(),
};
const alternateLocationSchema = z
  .object({ file: safePath, ...locationRange })
  .strict()
  .refine(
    (value) => value.end_line === undefined || (value.line !== undefined && value.end_line >= value.line),
    "invalid location range",
  );

export const goldenEntrySchema = z
  .object({
    thread_id: bounded(512),
    comment_id: z.string().max(512).nullable(),
    ...coordinate.shape,
    end_line: locationRange.end_line,
    alternate_locations: z.array(alternateLocationSchema).max(100).optional(),
    original_line: z.number().int().positive().nullable(),
    original_commit: sha.nullable(),
    source: z.string().max(512).nullable(),
    fingerprint: z.string().max(512).nullable(),
    title: bounded(500),
    body: bounded(16_384),
    source_kind: z.enum(["bot", "human", "unknown"]),
    resolved: z.boolean(),
    outdated: z.boolean(),
    minimized: z.boolean(),
    verdict: z.enum(["real", "false", "unknown"]),
  })
  .strict()
  .refine(
    (value) => value.end_line === undefined || (value.line !== null && value.end_line >= value.line),
    "invalid primary range",
  );
export type GoldenEntry = z.infer<typeof goldenEntrySchema>;
export const goldenSchema = z
  .object({
    version: z.literal(GOLDEN_VERSION),
    repo,
    pr: z.number().int().positive(),
    head_sha: sha,
    base_sha: sha,
    captured_at: utc,
    complete: z.literal(true),
    entries: z.array(goldenEntrySchema).max(10_000),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    for (const entry of value.entries)
      if (ids.has(entry.thread_id))
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "duplicate thread_id" });
      else ids.add(entry.thread_id);
  });
export type Golden = z.infer<typeof goldenSchema>;

export const predictionSchema = z
  .object({
    fingerprint: z.string().max(512).nullable(),
    ...coordinate.shape,
    title: bounded(500),
    body: bounded(16_384),
  })
  .strict();
export type Prediction = z.infer<typeof predictionSchema>;
export const snapshotSchema = z
  .object({
    version: z.literal(SNAPSHOT_VERSION),
    run_id: bounded(512),
    repo,
    pr: z.number().int().positive().nullable(),
    head_sha: sha.nullable(),
    tree_sha: sha.nullable(),
    base_sha: sha.nullable(),
    target_base_sha: sha.nullable(),
    mode: z.enum(["pr", "branch", "staged"]),
    scope: z.enum(["full", "incremental", "local"]),
    captured_at: utc,
    complete: z.boolean(),
    completeness_reasons: z.array(bounded(500)).max(100),
    predictions: z.array(predictionSchema).max(MAX_PREDICTIONS),
    golden_bytes: z.string().nullable(),
    golden_digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.golden_bytes === null) !== (value.golden_digest === null))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "golden bytes and digest must appear together" });
    if (value.golden_bytes && digestBytes(value.golden_bytes) !== value.golden_digest)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "golden digest mismatch" });
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_SNAPSHOT_BYTES)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "snapshot exceeds byte limit" });
  });
export type PredictionSnapshot = z.infer<typeof snapshotSchema>;

export function isSafeRepoPath(value: string): boolean {
  if (value.includes("\0") || value.includes("\\") || path.posix.isAbsolute(value)) return false;
  const normalized = path.posix.normalize(value);
  return (
    normalized === value &&
    normalized !== "." &&
    !normalized.startsWith("../") &&
    !value.split("/").includes("..")
  );
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(obj[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
function digestBytes(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
export function serializeGolden(value: Golden): string {
  return canonical(goldenSchema.parse(value));
}
export function digestGolden(value: Golden): string {
  return digestBytes(serializeGolden(value));
}
export function parseGolden(value: unknown): Golden {
  return goldenSchema.parse(value);
}
export function serializeSnapshot(value: PredictionSnapshot): string {
  return canonical(snapshotSchema.parse(normalizeSnapshot(value).snapshot));
}
export function digestSnapshot(value: PredictionSnapshot): string {
  return digestBytes(serializeSnapshot(value));
}
export function parseSnapshot(value: unknown): PredictionSnapshot {
  const parsed = snapshotSchema.parse(value);
  const normalized = normalizeSnapshot(parsed);
  if (canonical(parsed.predictions) !== canonical(normalized.snapshot.predictions))
    throw new Error("snapshot predictions are not normalized");
  return parsed;
}

export interface SnapshotNormalization {
  snapshot: PredictionSnapshot;
  incomplete: boolean;
  reasons: string[];
}

export function normalizeSnapshot(input: PredictionSnapshot): SnapshotNormalization {
  const reasons: string[] = [];
  const add = (value: string) => {
    const reason = value.slice(0, 500);
    if (reasons.includes(reason)) return;
    if (reasons.length === 100) reasons.pop();
    reasons.push(reason);
  };
  for (const reason of input.completeness_reasons) add(reason);
  if (input.predictions.length > MAX_PREDICTIONS) add("prediction count exceeds limit");
  const byIdentity = new Map<string, Prediction>();
  const fingerprints = new Map<string, string>();
  for (const prediction of input.predictions.slice(0, MAX_PREDICTIONS)) {
    if (!predictionSchema.safeParse(prediction).success) {
      add("invalid prediction evidence");
      continue;
    }
    const coordinate = canonical([prediction.file, prediction.line, prediction.side]);
    if (prediction.fingerprint !== null) {
      const prior = fingerprints.get(prediction.fingerprint);
      if (prior !== undefined && prior !== coordinate) add("conflicting prediction fingerprint coordinates");
      else fingerprints.set(prediction.fingerprint, coordinate);
      const key = `fingerprint:${prediction.fingerprint}`;
      const existing = byIdentity.get(key);
      if (!existing || comparePrediction(prediction, existing) < 0) byIdentity.set(key, prediction);
    } else byIdentity.set(`null:${canonical(prediction)}`, prediction);
  }
  let predictions = [...byIdentity.values()].sort(comparePrediction);
  let golden_bytes = input.golden_bytes;
  let golden_digest = input.golden_digest;
  if (golden_bytes !== null && digestBytes(golden_bytes) !== golden_digest) {
    add("captured golden digest mismatch");
    golden_bytes = null;
    golden_digest = null;
  }
  const build = (): PredictionSnapshot => ({
    ...input,
    predictions,
    golden_bytes,
    golden_digest,
    complete: input.complete && reasons.length === 0,
    completeness_reasons: reasons,
  });
  let snapshot = build();
  if (Buffer.byteLength(canonical(snapshot), "utf8") > MAX_SNAPSHOT_BYTES) {
    add("prediction payload exceeds byte limit");
    predictions = [];
    snapshot = build();
  }
  if (Buffer.byteLength(canonical(snapshot), "utf8") > MAX_SNAPSHOT_BYTES) {
    add("captured golden exceeds byte limit");
    golden_bytes = null;
    golden_digest = null;
    snapshot = build();
  }
  if (Buffer.byteLength(canonical(snapshot), "utf8") > MAX_SNAPSHOT_BYTES) {
    reasons.length = 0;
    add("snapshot metadata exceeds byte limit");
    predictions = [];
    golden_bytes = null;
    golden_digest = null;
    snapshot = build();
  }
  return { snapshot, incomplete: !snapshot.complete, reasons: [...reasons] };
}

export interface Exclusion {
  entry: GoldenEntry;
  reason: string;
}
export interface Pair {
  prediction: Prediction;
  golden: GoldenEntry;
  kind: "fingerprint" | "location";
}
export interface BenchScore {
  status: "ok" | "unscorable";
  reasons: string[];
  pairs: Pair[];
  ambiguous: boolean;
  exclusions: Exclusion[];
  unmatched_golden: GoldenEntry[];
  unmatched_predictions: Prediction[];
  eligible_real: number;
  tp: number;
  fp: number;
  fn: number;
  unknown_matches: number;
  unjudged: number;
  recall: number | null;
  precision: number | null;
  coverage: number | null;
}

function parseCapturedGolden(bytes: string, digest: string): Golden {
  if (digestBytes(bytes) !== digest) throw new Error("captured golden digest mismatch");
  const document = YAML.parseDocument(bytes, { strict: true, uniqueKeys: true });
  if (document.errors.length) throw document.errors[0];
  return parseGolden(document.toJS({ maxAliasCount: 0 }));
}

export function scoreGolden(
  goldenInput: Golden,
  snapshotInput: PredictionSnapshot,
  workCap = MAX_MATCH_WORK,
): BenchScore {
  const golden = parseGolden(goldenInput);
  const normalized = normalizeSnapshot(snapshotInput);
  const snapshot = parseSnapshot(normalized.snapshot);
  const reasons = [...normalized.reasons];
  if (!snapshot.complete) reasons.push("prediction snapshot incomplete");
  if (snapshot.repo !== golden.repo || snapshot.pr !== golden.pr || snapshot.head_sha !== golden.head_sha)
    reasons.push("golden and snapshot heads are incompatible");
  if (snapshot.target_base_sha !== golden.base_sha)
    reasons.push("golden and snapshot bases are incompatible");
  if (snapshot.golden_bytes !== null && snapshot.golden_digest !== null) {
    try {
      const captured = parseCapturedGolden(snapshot.golden_bytes, snapshot.golden_digest);
      if (digestGolden(captured) !== digestGolden(golden)) reasons.push("snapshot golden differs");
    } catch {
      reasons.push("captured golden is invalid");
    }
  }
  const exclusions: Exclusion[] = [];
  const eligible: GoldenEntry[] = [];
  for (const entry of golden.entries) {
    const reason = exclusionReason(entry);
    if (reason) exclusions.push({ entry, reason });
    else eligible.push(entry);
  }
  let pairs: Pair[] = [];
  let ambiguous = false;
  try {
    const result = match(snapshot.predictions, eligible, workCap);
    pairs = result.pairs;
    ambiguous = result.ambiguous;
    if (ambiguous) reasons.push("matching is ambiguous");
  } catch (error) {
    reasons.push(error instanceof Error ? error.message : "matching failed");
  }
  const pairedPredictions = new Set(pairs.map((pair) => pair.prediction));
  const pairedGolden = new Set(pairs.map((pair) => pair.golden));
  const unmatched_predictions = snapshot.predictions.filter((item) => !pairedPredictions.has(item));
  const unmatched_golden = eligible.filter((item) => !pairedGolden.has(item));
  const tp = pairs.filter((pair) => pair.golden.verdict === "real").length;
  const fp = pairs.filter((pair) => pair.golden.verdict === "false").length;
  const unknown_matches = pairs.filter((pair) => pair.golden.verdict === "unknown").length;
  const eligible_real = eligible.filter((entry) => entry.verdict === "real").length;
  const fn = eligible_real - tp;
  const unjudged = unknown_matches + unmatched_predictions.length;
  const status = reasons.length ? "unscorable" : "ok";
  return {
    status,
    reasons,
    pairs,
    ambiguous,
    exclusions,
    unmatched_golden,
    unmatched_predictions,
    eligible_real,
    tp,
    fp,
    fn,
    unknown_matches,
    unjudged,
    recall: status === "ok" ? ratio(tp, eligible_real) : null,
    precision: status === "ok" ? ratio(tp, tp + fp) : null,
    coverage: status === "ok" ? ratio(tp + fp, snapshot.predictions.length) : null,
  };
}
function exclusionReason(entry: GoldenEntry): string | null {
  if (entry.side !== "RIGHT") return "not current RIGHT side";
  if (entry.outdated) return "outdated";
  if (!entry.file || !entry.line) return "unlocatable";
  return null;
}
function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}
function comparePrediction(a: Prediction, b: Prediction): number {
  return canonical(a).localeCompare(canonical(b));
}
function compareGolden(a: GoldenEntry, b: GoldenEntry): number {
  return a.thread_id.localeCompare(b.thread_id);
}
function compatible(prediction: Prediction, golden: GoldenEntry, tick: () => void): boolean {
  if (prediction.side !== golden.side || prediction.line === null) return false;
  const line = prediction.line;
  return [
    { file: golden.file, line: golden.line, end_line: golden.end_line },
    ...(golden.alternate_locations ?? []),
  ].some((location, index) => {
    // The caller already charged the primary comparison for this pair.
    if (index > 0) tick();
    return (
      prediction.file === location.file &&
      (location.line === undefined ||
        (location.line !== null &&
          line >= location.line - 3 &&
          line <= (location.end_line ?? location.line) + 3))
    );
  });
}
function match(
  predictions: Prediction[],
  golden: GoldenEntry[],
  cap: number,
): { pairs: Pair[]; ambiguous: boolean } {
  let work = 0;
  const tick = () => {
    if (++work > cap) throw new Error("matching work cap exceeded");
  };
  const ps = [...predictions].sort(comparePrediction);
  const gs = [...golden].sort(compareGolden);
  const fingerprintEdges = ps.map((prediction) =>
    gs.flatMap((entry, index) => {
      tick();
      return prediction.fingerprint !== null && prediction.fingerprint === entry.fingerprint ? [index] : [];
    }),
  );
  const exact = maximum(fingerprintEdges, tick);
  const usedP = new Set(exact.map(([p]) => p));
  const usedG = new Set(exact.map(([, g]) => g));
  const pairs: Pair[] = exact.flatMap(([p, g]) => {
    const prediction = ps[p];
    const entry = gs[g];
    return prediction && entry ? [{ prediction, golden: entry, kind: "fingerprint" as const }] : [];
  });
  const remainingP = ps.map((_, index) => index).filter((index) => !usedP.has(index));
  const remainingG = gs.map((_, index) => index).filter((index) => !usedG.has(index));
  const locationEdges = remainingP.map((p) =>
    remainingG.flatMap((g, index) => {
      tick();
      const prediction = ps[p];
      const entry = gs[g];
      return prediction && entry && compatible(prediction, entry, tick) ? [index] : [];
    }),
  );
  // Duplicate reports with only one possible multi-location defect are unjudged,
  // not competing defect assignments. Keep the first deterministic representative.
  const singletonDefects = new Set<number>();
  for (let p = 0; p < locationEdges.length; p++) {
    const edges = locationEdges[p];
    const g = edges?.length === 1 ? edges[0] : undefined;
    if (g === undefined || !gs[remainingG[g] ?? -1]?.alternate_locations?.length) continue;
    if (singletonDefects.has(g)) locationEdges[p] = [];
    else singletonDefects.add(g);
  }
  const location = maximum(locationEdges, tick);
  for (const [p, g] of location) {
    const prediction = ps[remainingP[p] ?? -1];
    const entry = gs[remainingG[g] ?? -1];
    if (prediction && entry) pairs.push({ prediction, golden: entry, kind: "location" });
  }
  const ambiguous =
    ambiguousMaximum(fingerprintEdges, exact, tick) || ambiguousMaximum(locationEdges, location, tick);
  return { pairs, ambiguous };
}
function ambiguousMaximum(edges: number[][], matching: Array<[number, number]>, tick: () => void): boolean {
  return matching.some(([p, g]) => maximum(edges, tick, p, g).length === matching.length);
}
function maximum(
  edges: number[][],
  tick: () => void,
  omitP?: number,
  omitG?: number,
): Array<[number, number]> {
  const assigned = new Map<number, number>();
  const find = (p: number, seen: Set<number>): boolean => {
    for (const g of edges[p] ?? []) {
      tick();
      if ((p === omitP && g === omitG) || seen.has(g)) continue;
      seen.add(g);
      const prior = assigned.get(g);
      if (prior === undefined || find(prior, seen)) {
        assigned.set(g, p);
        return true;
      }
    }
    return false;
  };
  for (let p = 0; p < edges.length; p++) find(p, new Set());
  return [...assigned.entries()].map(([g, p]) => [p, g] as [number, number]).sort((a, b) => a[0] - b[0]);
}
