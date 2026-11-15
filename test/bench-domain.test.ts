import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import YAML from "yaml";
import type { Golden, GoldenEntry, Prediction, PredictionSnapshot } from "../src/bench/index.ts";
import {
  GOLDEN_VERSION,
  MAX_SNAPSHOT_BYTES,
  SNAPSHOT_VERSION,
  digestGolden,
  digestSnapshot,
  normalizeSnapshot,
  parseGolden,
  parseSnapshot,
  scoreGolden,
  serializeGolden,
  serializeSnapshot,
} from "../src/bench/index.ts";

const sha = "a".repeat(40);
const entry = (n: number, overrides: Partial<GoldenEntry> = {}): GoldenEntry => ({
  thread_id: `t-${n}`,
  comment_id: null,
  file: "src/a.ts",
  line: n,
  side: "RIGHT",
  original_line: null,
  original_commit: null,
  source: null,
  fingerprint: null,
  title: `title ${n}`,
  body: "body",
  source_kind: "bot",
  resolved: false,
  outdated: false,
  minimized: false,
  verdict: "real",
  ...overrides,
});
const golden = (entries: GoldenEntry[] = [entry(10)]): Golden => ({
  version: GOLDEN_VERSION,
  repo: "owner/repo",
  pr: 1,
  head_sha: sha,
  base_sha: "b".repeat(40),
  captured_at: "2026-01-01T00:00:00.000Z",
  complete: true,
  entries,
});
const prediction = (line = 10, overrides: Partial<Prediction> = {}): Prediction => ({
  fingerprint: null,
  file: "src/a.ts",
  line,
  side: "RIGHT",
  title: "title",
  body: "body",
  ...overrides,
});
const snapshot = (
  predictions: Prediction[] = [prediction()],
  overrides: Partial<PredictionSnapshot> = {},
): PredictionSnapshot => ({
  version: SNAPSHOT_VERSION,
  run_id: "run",
  repo: "owner/repo",
  pr: 1,
  head_sha: sha,
  tree_sha: sha,
  base_sha: "b".repeat(40),
  target_base_sha: "b".repeat(40),
  mode: "pr",
  scope: "full",
  captured_at: "2026-01-01T00:00:00.000Z",
  complete: true,
  completeness_reasons: [],
  predictions,
  golden_bytes: null,
  golden_digest: null,
  ...overrides,
});

test("schema roundtrip, bounds, malformed and duplicate IDs", () => {
  const value = golden();
  expect(parseGolden(JSON.parse(serializeGolden(value)))).toEqual(value);
  expect(digestGolden(value)).toBe(digestGolden({ ...value, entries: [...value.entries] }));
  expect(digestSnapshot(snapshot())).toBe(digestSnapshot(parseSnapshot(snapshot())));
  expect(() => parseGolden(golden([entry(1), entry(1)]))).toThrow("duplicate thread_id");
  expect(() => parseGolden(golden([entry(1, { file: "../escape.ts" })]))).toThrow();
  expect(() => parseGolden(golden([entry(1, { title: "x".repeat(501) })]))).toThrow();
  expect(() =>
    parseSnapshot(snapshot([prediction(1, { fingerprint: "x" }), prediction(2, { fingerprint: "x" })])),
  ).toThrow();
  expect(() => parseSnapshot(snapshot([prediction(1), prediction(1)]))).toThrow("not normalized");
});

test("normalizes fingerprint and null identities without throwing", () => {
  const same = normalizeSnapshot(
    snapshot([
      prediction(10, { fingerprint: "f", title: "z", body: "later" }),
      prediction(10, { fingerprint: "f", title: "a", body: "earlier" }),
    ]),
  );
  expect(same.snapshot.predictions).toHaveLength(1);
  expect(same.snapshot.predictions[0]?.title).toBe("a");
  const conflict = normalizeSnapshot(
    snapshot([prediction(10, { fingerprint: "f" }), prediction(11, { fingerprint: "f" })]),
  );
  expect(conflict).toMatchObject({ incomplete: true, snapshot: { complete: false } });
  expect(conflict.reasons).toContain("conflicting prediction fingerprint coordinates");
  expect(
    normalizeSnapshot(snapshot([prediction(10), prediction(10), prediction(11)])).snapshot.predictions,
  ).toHaveLength(2);
});

test("normalizer returns bounded, persistable incomplete evidence", () => {
  expect(
    normalizeSnapshot(snapshot([prediction(1, { body: "x".repeat(16_385) })])).snapshot.predictions,
  ).toEqual([]);
  const tooMany = Array.from({ length: 10_001 }, (_, i) => prediction(i + 1));
  expect(normalizeSnapshot(snapshot(tooMany)).snapshot.predictions.length).toBeLessThanOrEqual(10_000);
  const aggregate = Array.from({ length: 9_000 }, (_, i) => prediction(i + 1, { body: "x".repeat(2_000) }));
  expect(normalizeSnapshot(snapshot(aggregate))).toMatchObject({
    incomplete: true,
    snapshot: { predictions: [] },
  });

  const reasons = Array.from({ length: 150 }, (_, i) => `${i}:${"x".repeat(600)}`);
  for (const reason of ["prediction source unavailable: src/a.ts", "reviewed tree unavailable"]) {
    const normalized = normalizeSnapshot(
      snapshot(tooMany, { complete: true, completeness_reasons: [...reasons, reason] }),
    );
    expect(normalized.snapshot.complete).toBeFalse();
    expect(normalized.reasons).toHaveLength(100);
    expect(normalized.reasons.every((item) => item.length <= 500)).toBeTrue();
    expect(parseSnapshot(normalized.snapshot)).toEqual(normalized.snapshot);
    expect(Buffer.byteLength(serializeSnapshot(normalized.snapshot))).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
  }

  const raw = "\\".repeat(Math.ceil(MAX_SNAPSHOT_BYTES / 2));
  const normalized = normalizeSnapshot(
    snapshot([], { golden_bytes: raw, golden_digest: createHash("sha256").update(raw).digest("hex") }),
  );
  expect(normalized.snapshot).toMatchObject({ complete: false, golden_bytes: null, golden_digest: null });
  expect(normalized.reasons).toContain("captured golden exceeds byte limit");
  expect(parseSnapshot(normalized.snapshot)).toEqual(normalized.snapshot);
  expect(Buffer.byteLength(serializeSnapshot(normalized.snapshot))).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
});

describe("alternate defect locations", () => {
  test("old golden entries load without adding fields", () => {
    expect(parseGolden(golden())).toEqual(golden());
    expect(serializeGolden(golden())).not.toContain("alternate_locations");
  });

  test("matches alternate ranges and path-only locations with the existing tolerance", () => {
    const value = golden([
      entry(10, {
        alternate_locations: [{ file: "src/b.ts", line: 20, end_line: 46 }, { file: "src/c.ts" }],
      }),
    ]);
    for (const line of [17, 20, 35, 46, 49])
      expect(scoreGolden(value, snapshot([prediction(line, { file: "src/b.ts" })]))).toMatchObject({
        status: "ok",
        tp: 1,
        recall: 1,
      });
    for (const item of [
      prediction(16, { file: "src/b.ts" }),
      prediction(50, { file: "src/b.ts" }),
      prediction(20, { file: "unrelated.ts" }),
      prediction(20, { file: "src/b.ts", side: "LEFT" }),
    ])
      expect(scoreGolden(value, snapshot([item])).tp).toBe(0);
    expect(scoreGolden(value, snapshot([prediction(999, { file: "src/c.ts" })])).tp).toBe(1);
  });

  test("primary and alternate predictions count one defect", () => {
    const value = golden([entry(10, { alternate_locations: [{ file: "src/b.ts", line: 20 }] })]);
    expect(
      scoreGolden(value, snapshot([prediction(10), prediction(20, { file: "src/b.ts" })])),
    ).toMatchObject({ status: "ok", tp: 1, fn: 0, recall: 1, unjudged: 1 });
  });

  test("rejects unsafe paths and invalid alternate ranges", () => {
    for (const location of [
      { file: "../escape" },
      { file: "src/b.ts", end_line: 30 },
      { file: "src/b.ts", line: 30, end_line: 20 },
      { file: "src/b.ts", line: 0 },
    ])
      expect(() => parseGolden(golden([entry(10, { alternate_locations: [location] })]))).toThrow();
  });

  test("synthetic alternate consumer report scores full defect recall", async () => {
    const value = parseGolden(
      YAML.parse(
        await Bun.file(new URL("./fixtures/bench/synthetic-grid-divider.yaml", import.meta.url)).text(),
      ),
    );
    const run = snapshot(
      [
        prediction(23, {
          file: "src/grid-divider.ts",
          title: "Row divider applied as a column boundary",
        }),
      ],
      { repo: value.repo, pr: value.pr, head_sha: value.head_sha, target_base_sha: value.base_sha },
    );
    expect(scoreGolden(value, run)).toMatchObject({
      status: "ok",
      eligible_real: 1,
      tp: 1,
      fn: 0,
      recall: 1,
    });
  });
});

describe("deterministic scoring", () => {
  test("legacy location comparisons retain the default matching budget", () => {
    const value = golden(Array.from({ length: 200 }, (_, i) => entry(i + 1, { file: `src/golden-${i}.ts` })));
    const run = snapshot(
      Array.from({ length: 200 }, (_, i) => prediction(i + 1, { file: `src/prediction-${i}.ts` })),
    );
    expect(scoreGolden(value, run)).toMatchObject({
      status: "ok",
      reasons: [],
      tp: 0,
      fn: 200,
      recall: 0,
      unjudged: 200,
    });
    // Two passes over 200 × 200 pairs: fingerprints, then primary locations.
    expect(scoreGolden(value, run, 80_000).status).toBe("ok");
    expect(scoreGolden(value, run, 79_999).reasons).toContain("matching work cap exceeded");
  });

  test("alternate comparisons still consume the matching budget", () => {
    const value = golden([entry(10, { alternate_locations: [{ file: "src/b.ts", line: 20 }] })]);
    const run = snapshot([prediction(10, { file: "unrelated.ts" })]);
    expect(scoreGolden(value, run, 3).status).toBe("ok");
    expect(scoreGolden(value, run, 2).reasons).toContain("matching work cap exceeded");
  });
  test("uses exact fingerprint before location", () => {
    const score = scoreGolden(
      golden([entry(10, { fingerprint: "f" }), entry(11)]),
      snapshot([prediction(11, { fingerprint: "f" })]),
    );
    expect(score.pairs).toHaveLength(1);
    expect(score.pairs[0]?.kind).toBe("fingerprint");
  });
  test("matches duplicate fingerprints maximally and marks verdict conflicts ambiguous", () => {
    const score = scoreGolden(
      golden([
        entry(10, { fingerprint: "f", verdict: "real" }),
        entry(20, { fingerprint: "f", verdict: "false" }),
      ]),
      snapshot([prediction(99, { fingerprint: "f" })]),
    );
    expect(score).toMatchObject({ ambiguous: true, status: "unscorable" });
    expect(score.pairs).toHaveLength(1);
    expect(
      scoreGolden(
        golden([entry(10, { fingerprint: "f" }), entry(20, { fingerprint: "f" })]),
        snapshot([prediction(1, { fingerprint: "f" })]),
      ).pairs,
    ).toHaveLength(1);
  });
  test("keeps diff base distinct and replays captured YAML golden bytes", () => {
    const value = golden();
    const bytes = YAML.stringify(JSON.parse(serializeGolden(value)));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const captured = snapshot([], { base_sha: "c".repeat(40), golden_bytes: bytes, golden_digest: digest });
    expect(normalizeSnapshot(captured).snapshot.golden_bytes).toBe(bytes);
    expect(scoreGolden(value, captured)).toMatchObject({ status: "ok" });
    expect(
      scoreGolden(
        value,
        snapshot([], {
          golden_bytes: "not: [valid",
          golden_digest: createHash("sha256").update("not: [valid").digest("hex"),
        }),
      ),
    ).toMatchObject({ status: "unscorable" });
    expect(
      scoreGolden(value, snapshot([], { golden_bytes: bytes, golden_digest: "0".repeat(64) })),
    ).toMatchObject({
      status: "unscorable",
      reasons: expect.arrayContaining(["captured golden digest mismatch"]),
    });
    expect(scoreGolden(value, snapshot([], { target_base_sha: "c".repeat(40) }))).toMatchObject({
      status: "unscorable",
    });
  });
  test("finds maximum, tolerates ±3, rejects four and incompatible sides", () => {
    expect(scoreGolden(golden([entry(10), entry(14)]), snapshot([prediction(11), prediction(7)])).tp).toBe(2);
    expect(scoreGolden(golden([entry(10)]), snapshot([prediction(7)])).tp).toBe(1);
    expect(scoreGolden(golden([entry(10)]), snapshot([prediction(14)])).tp).toBe(0);
    expect(scoreGolden(golden([entry(10)]), snapshot([prediction(10, { side: "LEFT" })])).tp).toBe(0);
  });
  test("reports alternate maxima and stable ordering", () => {
    const value = golden([entry(10), entry(12)]);
    const run = snapshot([prediction(11), prediction(11, { title: "other" })]);
    expect(scoreGolden(value, run)).toMatchObject({ ambiguous: true });
    expect(scoreGolden(value, run).pairs).toEqual(scoreGolden(value, run).pairs);
  });
  test("accounts unknown, unmatched, false, real, null and exclusions", () => {
    const score = scoreGolden(
      golden([entry(1, { verdict: "unknown" }), entry(2, { verdict: "false" }), entry(3)]),
      snapshot([prediction(1), prediction(2), prediction(100)]),
    );
    expect(score).toMatchObject({ tp: 0, fp: 1, fn: 1, unknown_matches: 1, unjudged: 2 });
    expect(scoreGolden(golden([]), snapshot([]))).toMatchObject({
      recall: null,
      precision: null,
      coverage: null,
    });
    const excluded = scoreGolden(
      golden([
        entry(1, { side: "LEFT" }),
        entry(2, { outdated: true }),
        entry(3, { file: null, line: null }),
      ]),
      snapshot([]),
    );
    expect(excluded.exclusions.map((item) => item.reason)).toEqual([
      "not current RIGHT side",
      "outdated",
      "unlocatable",
    ]);
    expect(excluded.unmatched_golden).toEqual([]);
  });
  test("marks incomplete or capped work unscorable", () => {
    expect(
      scoreGolden(golden(), snapshot([], { complete: false, completeness_reasons: ["missing page"] })).status,
    ).toBe("unscorable");
    expect(
      scoreGolden(golden([entry(1), entry(2)]), snapshot([prediction(1), prediction(2)]), 1).status,
    ).toBe("unscorable");
  });
  test("caps exact matching work", () => {
    expect(
      scoreGolden(
        golden([entry(1, { fingerprint: "f" })]),
        snapshot([prediction(1, { fingerprint: "f" })]),
        1,
      ),
    ).toMatchObject({ status: "unscorable" });
  });
});
