import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { WHOLE_PR_PACK_MAX_BYTES, prepareInputPack, wholeComparisonPack } from "../src/input/pack.ts";
import { renderReport } from "../src/output/report.ts";
import { SUMMARY_MARKER, renderPrSummary, renderWalkthroughTable } from "../src/output/summary.ts";
import { postReviewRunCount } from "../src/plan-guard.ts";
import { RunFailure, type Runner } from "../src/runner/runner.ts";
import { parseWalkthrough, runWalkthrough } from "../src/stages/walkthrough.ts";
import type { ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: "repo",
  cwd: "/tmp",
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["b.ts", "a.ts"],
  hunks: [
    { file: "b.ts", text: "@@\n+β", new_start: 2, new_lines: 1, added_lines: [2] },
    { file: "a.ts", text: "@@\n+a", new_start: 1, new_lines: 1, added_lines: [1] },
  ],
};
const usage = { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 };
describe("walkthrough", () => {
  test("validates and sorts", () => {
    const rows = parseWalkthrough(
      '{"rows":[{"path":"b.ts","change":"x","reason":"r"},{"path":"a.ts","change":"y","reason":"z"}]}',
      input,
    );
    expect(rows?.map((row) => row.path)).toEqual(["a.ts", "b.ts"]);
    expect(parseWalkthrough('{"rows":[]}', input)).toBeUndefined();
    expect(parseWalkthrough('{"rows":[{"path":"x.ts","change":"x","reason":"y"}]}', input)).toBeUndefined();
  });
  test("propagates reported cost from successes and failures", async () => {
    const successful: Runner = {
      name: "fake",
      check: async () => ({ ok: true, detail: "" }),
      run: async () => ({
        text: '{"rows":[{"path":"a.ts","change":"x","reason":"r"}]}',
        tokens_est: 0,
        usage,
        steps: 1,
        cost_reported: 0.1,
      }),
    };
    const partial: Runner = {
      name: "fake",
      check: async () => ({ ok: true, detail: "" }),
      run: async () => {
        throw new RunFailure("no", { usage, steps: 1, cost_reported: 0.2 });
      },
    };
    const missing: Runner = {
      ...partial,
      run: async () => {
        throw Error("no");
      },
    };
    expect((await runWalkthrough(input, successful, "model", "pack", { timeoutMs: 1 })).cost_reported).toBe(
      0.1,
    );
    expect((await runWalkthrough(input, partial, "model", "pack", { timeoutMs: 1 })).cost_reported).toBe(0.2);
    expect(
      (await runWalkthrough(input, missing, "model", "pack", { timeoutMs: 1 })).cost_reported,
    ).toBeUndefined();
  });
  test("bounds pack and escapes table", () => {
    const before = prepareInputPack(input, new Map()).render();
    const pack = wholeComparisonPack({
      ...input,
      hunks: [
        ...input.hunks,
        { file: "a.ts", text: "x".repeat(210000), new_start: 3, new_lines: 1, added_lines: [3] },
      ],
    });
    expect(Buffer.byteLength(pack.text)).toBeLessThanOrEqual(WHOLE_PR_PACK_MAX_BYTES);
    expect(pack.truncated).toBe(true);
    expect(prepareInputPack(input, new Map()).render()).toBe(before);
    const headerOnly = wholeComparisonPack({
      ...input,
      changed_files: Array.from(
        { length: 400 },
        (_, index) => `src/${String(index).padStart(3, "0")}-${"β".repeat(300)}.ts`,
      ),
      hunks: [],
    });
    expect(Buffer.byteLength(headerOnly.text)).toBeLessThanOrEqual(WHOLE_PR_PACK_MAX_BYTES);
    expect(headerOnly.text).toMatch(/- \d+ more files/);
    expect(headerOnly.omitted_files).toBe(0);
    expect(headerOnly.truncated).toBe(true);
    const rows = [{ path: "a|<x>", change: "<b>\n", reason: "\u0000marker" }];
    const table = renderWalkthroughTable(rows);
    const summary = renderPrSummary({ findings: [], inline: [], walkthrough: rows });
    expect(summary.split("\n")[0]).toBe(SUMMARY_MARKER);
    expect(summary).toContain(table);
    expect(
      renderReport(input, [], undefined, [], undefined, new Map(), undefined, undefined, rows),
    ).toContain(table);
    expect(table).toContain("&lt;");
    expect(ConfigSchema.parse({}).review.walkthrough).toBe(false);
    expect(postReviewRunCount({ verify: true, freshReviewRuns: 1, findings: 1, walkthrough: true })).toBe(3);
  });
});
