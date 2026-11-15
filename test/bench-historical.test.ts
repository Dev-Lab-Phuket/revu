import { describe, expect, test } from "bun:test";
import {
  type Golden,
  type PredictionSnapshot,
  SNAPSHOT_VERSION,
  digestGolden,
  parseGolden,
  parseSnapshot,
  scoreGolden,
  serializeGolden,
} from "../src/bench/index.ts";

const base = "5555555555555555555555555555555555555555";
const cases = [
  {
    name: "SQL binding swap",
    fixture: "synthetic-sql-binding.json",
    head: "6666666666666666666666666666666666666666",
    fix: "7777777777777777777777777777777777777777",
    comment: "3101",
    file: "src/ledger.ts",
    line: 5,
    end: 6,
  },
  {
    name: "cancellation inherited pipes",
    fixture: "synthetic-pipe-cancel.json",
    head: "8888888888888888888888888888888888888888",
    fix: "9999999999999999999999999999999999999999",
    comment: "3102",
    file: "src/job.ts",
    line: 3,
    end: 4,
  },
];

async function load(fixture: string): Promise<Golden> {
  return parseGolden(await Bun.file(new URL(`./fixtures/bench/${fixture}`, import.meta.url)).json());
}

test("synthetic evidence binds independently authored metadata, source and corrective patches", async () => {
  const evidence = new URL("./fixtures/bench/synthetic-bench-evidence/", import.meta.url);
  const manifest = await Bun.file(new URL("extraction.json", evidence)).json();
  expect(manifest.base_binding.base_sha).toBe(base);
  expect(manifest.base_binding.merge_base).toBe(base);
  expect(manifest.base_binding.ancestry_commit_parents).toContain(
    "6666666666666666666666666666666666666666 5555555555555555555555555555555555555555",
  );
  for (const item of cases) {
    const prefix = `case-${item.comment}`;
    const metadata = await Bun.file(new URL(`${prefix}-comment.json`, evidence)).json();
    expect(String(metadata.id)).toBe(item.comment);
    expect(metadata.original_commit_id).toBe(item.head);
    expect(metadata.original_line).toBe(item.end);
    const source = await Bun.file(new URL(`${prefix}-source.txt`, evidence)).text();
    const patch = await Bun.file(new URL(`${prefix}-fix.diff`, evidence)).text();
    expect(source).toContain(`${item.end}: `);
    expect(patch).toContain(`diff --git a/${item.file} b/${item.file}`);
    const origin = manifest.cases.find((entry: { comment_id: string }) => entry.comment_id === item.comment);
    expect(origin.source_url).toContain(`/blob/${item.head}/${item.file}#L`);
    expect(origin.fix_commit_url).toEndWith(`/commit/${item.fix}`);
    expect(origin.fix_diff_url).toEndWith(`/commit/${item.fix}.diff`);
  }
});

// Synthetic scorer inputs only: these are not measured model predictions.
function snapshot(golden: Golden): PredictionSnapshot {
  return parseSnapshot({
    version: SNAPSHOT_VERSION,
    run_id: "offline-historical-fixture-contract",
    repo: golden.repo,
    pr: golden.pr,
    head_sha: golden.head_sha,
    tree_sha: null,
    base_sha: golden.base_sha,
    target_base_sha: golden.base_sha,
    mode: "pr",
    scope: "full",
    captured_at: "2026-10-20T00:00:00.000Z",
    complete: true,
    completeness_reasons: [],
    predictions: golden.entries.map(({ fingerprint, file, line, side, title, body }) => ({
      fingerprint,
      file,
      line,
      side,
      title,
      body,
    })),
    golden_bytes: null,
    golden_digest: null,
  });
}

for (const item of cases) {
  describe(item.name, () => {
    test("current parser accepts a distinct exact pre-fix record", async () => {
      const golden = await load(item.fixture);
      expect(golden).toMatchObject({
        version: 1,
        repo: "example/offline-bench",
        pr: 31,
        head_sha: item.head,
        base_sha: base,
        complete: true,
      });
      expect(golden.entries).toHaveLength(1);
      expect(golden.entries[0]).toMatchObject({
        thread_id: `synthetic:discussion_r${item.comment}`,
        comment_id: item.comment,
        file: item.file,
        line: item.line,
        end_line: item.end,
        side: "RIGHT",
        original_line: item.end,
        original_commit: item.head,
        source: "synthetic-review-bot",
        source_kind: "bot",
        fingerprint: null,
        resolved: false,
        outdated: false,
        minimized: false,
        verdict: "real",
      });
      expect(parseGolden(JSON.parse(serializeGolden(golden)))).toEqual(golden);
    });

    test("compatible synthetic reports score by location; empty reports miss", async () => {
      const golden = await load(item.fixture);
      const run = snapshot(golden);
      const score = scoreGolden(golden, run);
      expect(score).toMatchObject({
        status: "ok",
        reasons: [],
        exclusions: [],
        eligible_real: 1,
        tp: 1,
        fp: 0,
        fn: 0,
        recall: 1,
        precision: 1,
      });
      expect(score.pairs[0]?.kind).toBe("location");
      expect(scoreGolden(golden, { ...run, predictions: [] })).toMatchObject({
        status: "ok",
        tp: 0,
        fn: 1,
        recall: 0,
        precision: null,
      });
      // The diff base can differ; target_base_sha is the compatibility binding.
      expect(scoreGolden(golden, { ...run, base_sha: item.fix }).status).toBe("ok");
    });

    test("other synthetic head, fixed head and wrong target base are unscorable", async () => {
      const golden = await load(item.fixture);
      const run = snapshot(golden);
      for (const head_sha of [
        ...cases.filter((other) => other.head !== item.head).map((other) => other.head),
        item.fix,
      ]) {
        expect(scoreGolden(golden, { ...run, head_sha })).toMatchObject({
          status: "unscorable",
          reasons: ["golden and snapshot heads are incompatible"],
          recall: null,
          precision: null,
          coverage: null,
        });
      }
      for (const target_base_sha of [item.head, null]) {
        expect(scoreGolden(golden, { ...run, target_base_sha })).toMatchObject({
          status: "unscorable",
          reasons: ["golden and snapshot bases are incompatible"],
          recall: null,
          precision: null,
        });
      }
    });
  });
}

test("the two synthetic datasets cannot substitute for each other's captured golden", async () => {
  const sql = await load("synthetic-sql-binding.json");
  const cancellation = await load("synthetic-pipe-cancel.json");
  expect(digestGolden(sql)).not.toBe(digestGolden(cancellation));
  expect(
    scoreGolden(sql, {
      ...snapshot(sql),
      golden_bytes: serializeGolden(cancellation),
      golden_digest: digestGolden(cancellation),
    }),
  ).toMatchObject({ status: "unscorable", reasons: ["snapshot golden differs"], recall: null });
});
