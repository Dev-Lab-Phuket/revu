import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coordinateFindingEquivalence } from "../src/cli/finding-equivalence.ts";
import { buildGithubReviewPlan } from "../src/output/github.ts";
import { renderReport } from "../src/output/report.ts";
import { renderPrSummary } from "../src/output/summary.ts";
import {
  EQUIVALENCE_LIMITS,
  equivalenceWindow,
  readEquivalenceSource,
} from "../src/stages/equivalence-source.ts";
import { finalizeFindings, prepareFindings } from "../src/stages/filter.ts";
import {
  canonicalFindingKey,
  groupEquivalentFindings,
  prepareEquivalencePairs,
} from "../src/stages/finding-equivalence.ts";
import * as toolPaths from "../src/tools/path.ts";
import type { Finding } from "../src/types.ts";
import cases from "./fixtures/duplicate-review-findings/cases.json";
import synthetic from "./fixtures/duplicate-review-findings/synthetic-comments.json";

test("prepared same judgments cannot authorize changed endpoints or payloads", () =>
  fixture(async (cwd) => {
    for (const change of [
      { body: "changed cause" },
      { suggestion: "another fix" },
      { line: 31 },
      { end_line: 34 },
      { verdict: "unsure" as const },
    ]) {
      const p = await prepareFindings({
        cwd,
        repoKey: "o/r",
        posted: new Set(),
        findings: [finding(30), finding(32)],
      });
      const pairs = await prepareEquivalencePairs({
        cwd,
        findings: p.candidates,
        eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
      });
      const pair = pairs.pairs[0];
      if (!pair) throw new Error("missing pair");
      const original = pair.payload;
      const candidate = p.candidates[0];
      if (!candidate) throw new Error("missing candidate");
      Object.assign(candidate, change);
      expect(pair.payload).toBe(original);
      expect(finalizeFindings(p, pairs, new Map([[pair.id, "same"]])).findings).toHaveLength(2);
    }
    const p = await prepareFindings({
      cwd,
      repoKey: "o/r",
      posted: new Set(),
      findings: [finding(30), finding(32)],
    });
    const pairs = await prepareEquivalencePairs({
      cwd,
      findings: p.candidates,
      eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
    });
    const pair = pairs.pairs[0];
    if (!pair) throw new Error("missing pair");
    const corrupted = { ...pairs, pairs: [{ ...pair, payload: `${pair.payload} ` }] };
    expect(finalizeFindings(p, corrupted, new Map([[pair.id, "same"]])).findings).toHaveLength(2);
  }));

test("ancestor replacement after path validation cannot expose external bytes", () =>
  fixture(async (cwd) => {
    const root = join(cwd, "root");
    await mkdir(join(root, "parent"), { recursive: true });
    await mkdir(join(cwd, "outside"));
    await writeFile(join(root, "parent", "a.ts"), "inside");
    await writeFile(join(cwd, "outside", "a.ts"), "external bytes");
    const resolvePath = toolPaths.resolveToolPath;
    const spy = spyOn(toolPaths, "resolveToolPath").mockImplementation(async (...args) => {
      const result = await resolvePath(...args);
      await rename(join(root, "parent"), join(cwd, "original"));
      await symlink(join(cwd, "outside"), join(root, "parent"));
      return result;
    });
    try {
      expect(await readEquivalenceSource(root, "parent/a.ts")).toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  }));

test("dense candidate windows preserve exact omission counts without enumerating excess pairs", () =>
  fixture(async (cwd) => {
    const fs = Array.from({ length: 1000 }, (_, i) => finding(30, { title: String(i) }));
    const pairs = await prepareEquivalencePairs({
      cwd,
      findings: fs,
      eligibility: new Map(fs.map((f) => [canonicalFindingKey(f), evidence])),
    });
    expect(pairs.pairs).toHaveLength(20);
    expect(pairs.omitted).toBe(499480);
    // Seven candidates, only the first/last pair falls outside twelve lines.
    const boundary = [30, 31, 32, 33, 34, 35, 43].map((line) => finding(line));
    const exact = await prepareEquivalencePairs({
      cwd,
      findings: boundary,
      eligibility: new Map(boundary.map((f) => [canonicalFindingKey(f), evidence])),
    });
    expect(exact.pairs).toHaveLength(20);
    expect(exact.omitted).toBe(0);
  }));

test("large unrelated inputs compute canonical content only linearly without judgments", () =>
  fixture(async (cwd) => {
    let reads = 0;
    const fs = Array.from({ length: 1000 }, (_, i) => {
      const f = { ...finding(1, { file: `file-${i}.ts` }), fingerprint: String(i) };
      Object.defineProperty(f, "body", {
        get: () => {
          reads++;
          return "cause";
        },
        enumerable: true,
      });
      return f;
    });
    const eligibility = new Map(fs.map((f) => [canonicalFindingKey(f), evidence]));
    reads = 0;
    const pairs = await prepareEquivalencePairs({ cwd, findings: fs, eligibility });
    expect(pairs.pairs).toHaveLength(0);
    expect(pairs.omitted).toBe(0);
    expect(groupEquivalentFindings(fs, pairs, new Map(), () => true)).toHaveLength(1000);
    expect(reads).toBeLessThan(10000);
  }));

const fixtureRoot = new URL("./fixtures/duplicate-review-findings/", import.meta.url);
test("conditional five-to-three replay with synthetic eligibility", () =>
  fixture(async (cwd) => {
    for (const source of cases.sources) {
      const bytes = await readFile(new URL(source.artifact, fixtureRoot));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(source.sha256);
      await mkdir(join(cwd, source.path, ".."), { recursive: true });
      await writeFile(join(cwd, source.path), bytes);
    }
    const findings = synthetic.comments.map((c) =>
      finding(c.line, { file: c.path, title: String(c.id), body: c.body }),
    );
    const p = await prepareFindings({ cwd, repoKey: "o/r", posted: new Set(), findings });
    const pairs = await prepareEquivalencePairs({
      cwd,
      findings: p.candidates,
      eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
    });
    expect(pairs.pairs).toHaveLength(2);
    expect(pairs.omitted).toBe(0);
    for (const pair of pairs.pairs) expect(JSON.parse(pair.payload).findings).toHaveLength(2);
    const out = finalizeFindings(p, pairs, new Map(pairs.pairs.map((pair) => [pair.id, "same"])));
    expect(out.findings).toHaveLength(3);
    expect(buildGithubReviewPlan(out).comments).toHaveLength(3);
    expect(renderPrSummary(out)).toContain("3");
    for (const source of ["runner", "cache"] as const) {
      let calls = 0;
      const coordinated = await coordinateFindingEquivalence({
        filter: { cwd, repoKey: "o/r", posted: new Set(), findings },
        verify: true,
        eligibility: new Map(
          findings.map((f) => [
            canonicalFindingKey(f),
            source === "runner"
              ? evidence
              : {
                  source: "runner" as const,
                  cacheValidated: true,
                  retained: true,
                  verdict: "real" as const,
                },
          ]),
        ),
        model: "test/verifier",
        execution: { admit: () => true, account: () => {} },
        runner: {
          name: "mock",
          check: async () => ({ ok: true, detail: "mock" }),
          run: async (options) => {
            calls++;
            const ids = [...options.prompt.matchAll(/"pair_id":"([a-f0-9]+)"/g)].map((m) => m[1]);
            return {
              text: JSON.stringify(
                ids.map((pair_id) => ({ pair_id, verdict: "same", reason: "same cause and correction" })),
              ),
              usage: { input: 10, output: 2, reasoning: 0, cache_read: 0, cache_write: 0, turns: 1 },
              tokens_est: 12,
              steps: 1,
              usageComplete: true,
            };
          },
        },
      });
      expect(calls).toBe(1);
      expect(coordinated.filtered.findings).toHaveLength(3);
      expect(buildGithubReviewPlan(coordinated.filtered).comments).toHaveLength(3);
      expect(renderPrSummary(coordinated.filtered)).toContain("Inline comments: 3");
      expect(
        renderReport(
          { mode: "branch", base_sha: "base", head_sha: "head" } as never,
          coordinated.filtered.findings,
        ),
      ).toContain("report");
      expect(coordinated.filtered.findings.map((f) => f.fingerprint)).toEqual(
        out.findings.map((f) => f.fingerprint),
      );
    }
  }));

test("negative causal fixtures retain both", () =>
  fixture(async (cwd) => {
    for (const c of cases.negativeCases) {
      const fs = c.lines.map((line, i) =>
        finding(line, {
          body: c.bodies[i] ?? "",
          custom_agent_name: String(i),
          ...(c.suggestions?.[i] ? { suggestion: c.suggestions[i] } : {}),
        }),
      );
      const p = await prepareFindings({ cwd, repoKey: "o/r", posted: new Set(), findings: fs });
      const pairs = await prepareEquivalencePairs({
        cwd,
        findings: p.candidates,
        eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
      });
      expect(
        finalizeFindings(p, pairs, new Map(pairs.pairs.map((pair) => [pair.id, "different"]))).findings,
      ).toHaveLength(2);
    }
  }));

test("complete source bounds, EOF, ignore and symlinks", () =>
  fixture(async (cwd) => {
    const snapshot = await readEquivalenceSource(cwd, "a.ts");
    if (!snapshot) throw new Error("missing snapshot");
    expect(equivalenceWindow(snapshot, finding(1), finding(2))?.start).toBe(1);
    expect(equivalenceWindow(snapshot, finding(149), finding(150))?.end).toBe(150);
    expect(equivalenceWindow(snapshot, finding(30, { end_line: 69 }), finding(30))).toBeDefined();
    expect(equivalenceWindow(snapshot, finding(30, { end_line: 70 }), finding(30))).toBeUndefined();
    expect(equivalenceWindow(snapshot, finding(30, { end_line: 29 }), finding(30))).toBeUndefined();
    expect(await readEquivalenceSource(cwd, "a.ts", ["*.ts"])).toBeUndefined();
    await symlink(join(cwd, "a.ts"), join(cwd, "link.ts"));
    expect(await readEquivalenceSource(cwd, "link.ts")).toBeUndefined();
    await writeFile(join(cwd, "huge.ts"), Buffer.alloc(EQUIVALENCE_LIMITS.fileBytes + 1));
    expect(await readEquivalenceSource(cwd, "huge.ts")).toBeUndefined();
    await writeFile(join(cwd, "invalid.ts"), Buffer.from([255]));
    expect(await readEquivalenceSource(cwd, "invalid.ts")).toBeUndefined();
  }));

test("posted nonrepresentative suppresses group; rejection cannot transfer", () =>
  fixture(async (cwd) => {
    const fs = [finding(30), finding(32)];
    const initial = await prepareFindings({ cwd, repoKey: "o/r", posted: new Set(), findings: fs });
    const fp = initial.candidates.find((f) => f.line === 32)?.fingerprint;
    if (!fp) throw new Error("missing fixture fingerprint");
    for (const rejected of [false, true]) {
      const p = await prepareFindings({
        cwd,
        repoKey: "o/r",
        posted: rejected ? new Set() : new Set([fp]),
        ...(rejected ? { rejected: new Set([fp]) } : {}),
        findings: fs,
      });
      const pairs = await prepareEquivalencePairs({
        cwd,
        findings: p.candidates,
        eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
      });
      expect(
        finalizeFindings(p, pairs, new Map(pairs.pairs.map((pair) => [pair.id, "same"]))).findings,
      ).toHaveLength(rejected ? 1 : 0);
    }
  }));

test("representative favors inline before severity; branding requires complete unanimous identities", () =>
  fixture(async (cwd) => {
    const fs = [
      finding(30, { severity: "high", custom_agent_name: "Agent", seen_in: { count: 1, total: 2 } }),
      finding(32, { custom_agent_name: "Agent", seen_in: { count: 2, total: 2 } }),
    ];
    const p = await prepareFindings({
      cwd,
      repoKey: "o/r",
      posted: new Set(),
      findings: fs,
      inDiff: (f) => f.line === 32,
    });
    for (const complete of [false, true]) {
      const pairs = await prepareEquivalencePairs({
        cwd,
        findings: p.candidates,
        eligibility: new Map(
          p.candidates.map((f) => [
            canonicalFindingKey(f),
            {
              ...evidence,
              ...(complete
                ? {
                    contributorsComplete: true,
                    contributors: [{ identity: String(f.line), customAgentName: "Agent" }],
                  }
                : {}),
            },
          ]),
        ),
      });
      const out = finalizeFindings(p, pairs, new Map(pairs.pairs.map((pair) => [pair.id, "same"])));
      expect(out.inline[0]?.line).toBe(32);
      expect(out.inline[0]?.seen_in).toEqual({ count: 2, total: 2 });
      expect(out.inline[0]?.custom_agent_name).toBe(complete ? "Agent" : undefined);
    }
  }));

test("evidence omissions never backfill; range overlap does not waive start distance", () =>
  fixture(async (cwd) => {
    const fs = Array.from({ length: 8 }, (_, i) => finding(30 + i, { body: "x".repeat(8193) }));
    const p = await prepareFindings({ cwd, repoKey: "o/r", posted: new Set(), findings: fs });
    const pairs = await prepareEquivalencePairs({
      cwd,
      findings: p.candidates,
      eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
    });
    expect(pairs.pairs).toHaveLength(0);
    expect(pairs.omitted).toBe(28);
    const overlap = [finding(30, { end_line: 50 }), finding(43)];
    const q = await prepareFindings({ cwd, repoKey: "o/r", posted: new Set(), findings: overlap });
    expect(
      (
        await prepareEquivalencePairs({
          cwd,
          findings: q.candidates,
          eligibility: new Map(q.candidates.map((f) => [canonicalFindingKey(f), evidence])),
        })
      ).pairs,
    ).toHaveLength(0);
  }));

function finding(line: number, extra: Partial<Finding> = {}): Finding {
  return {
    id: crypto.randomUUID(),
    source: "correctness",
    kind: "bug",
    severity: "medium",
    file: "a.ts",
    line,
    title: String(line),
    body: "cause and remedy",
    confidence: 1,
    verdict: "real",
    verifier_reason: "confirmed",
    ...extra,
  };
}
async function fixture(run: (cwd: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "revu-equivalence-"));
  try {
    await writeFile(join(cwd, "a.ts"), Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join("\n"));
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
const evidence = {
  source: "runner" as const,
  successful: true,
  kind: "real" as const,
  verdict: "real" as const,
};

test("missing/different/unsure judgments retain distinct causes", () =>
  fixture(async (cwd) => {
    const input = { cwd, repoKey: "o/r", posted: new Set<string>(), findings: [finding(30), finding(32)] };
    const prepared = await prepareFindings(input);
    const pairs = await prepareEquivalencePairs({
      cwd,
      findings: prepared.candidates,
      eligibility: new Map(prepared.candidates.map((f) => [canonicalFindingKey(f), evidence])),
    });
    expect(pairs.pairs).toHaveLength(1);
    for (const verdict of ["different", "unsure"] as const) {
      expect(
        finalizeFindings(prepared, pairs, new Map([[pairs.pairs[0]?.id ?? "missing", verdict]])).findings,
      ).toHaveLength(2);
    }
    expect(finalizeFindings(prepared, pairs, new Map()).findings).toHaveLength(2);
    expect(
      finalizeFindings(prepared, pairs, new Map([[pairs.pairs[0]?.id ?? "missing", "same"]])).findings,
    ).toHaveLength(1);
  }));

test("all-pairs grouping is non-transitive and preserves representative seen_in", () =>
  fixture(async (cwd) => {
    const prepared = await prepareFindings({
      cwd,
      repoKey: "o/r",
      posted: new Set(),
      findings: [finding(30, { seen_in: { count: 1, total: 2 } }), finding(32), finding(34)],
    });
    const pairs = await prepareEquivalencePairs({
      cwd,
      findings: prepared.candidates,
      eligibility: new Map(prepared.candidates.map((f) => [canonicalFindingKey(f), evidence])),
    });
    const judgments = new Map(
      pairs.pairs.map((p) => [
        p.id,
        p.left.line === 30 && p.right.line === 34 ? ("different" as const) : ("same" as const),
      ]),
    );
    const out = finalizeFindings(prepared, pairs, judgments);
    expect(out.findings).toHaveLength(2);
    expect(out.findings[0]?.seen_in).toEqual({ count: 1, total: 2 });
  }));

test("stable pairs exclude random IDs and input order; exact cap", () =>
  fixture(async (cwd) => {
    const findings = Array.from({ length: 8 }, (_, i) => finding(30 + i));
    const build = async (fs: Finding[]) => {
      const p = await prepareFindings({ cwd, repoKey: "o/r", posted: new Set(), findings: fs });
      return prepareEquivalencePairs({
        cwd,
        findings: p.candidates,
        eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
      });
    };
    const a = await build(findings);
    const b = await build(findings.toReversed().map((f) => ({ ...f, id: crypto.randomUUID() })));
    expect(a.pairs.map((p) => p.id)).toEqual(b.pairs.map((p) => p.id));
    expect(a.pairs).toHaveLength(20);
    expect(a.omitted).toBe(8);
  }));

test("eligibility is explicit; invalid ranges, static and unsure cannot pair", () =>
  fixture(async (cwd) => {
    const findings = [
      finding(30),
      finding(31, { end_line: 151 }),
      finding(32, { source: "static" }),
      finding(33, { verdict: "unsure" }),
    ];
    const p = await prepareFindings({ cwd, repoKey: "o/r", posted: new Set(), findings });
    expect(
      (await prepareEquivalencePairs({ cwd, findings: p.candidates, eligibility: new Map() })).pairs,
    ).toEqual([]);
    expect(
      (
        await prepareEquivalencePairs({
          cwd,
          findings: p.candidates,
          eligibility: new Map(p.candidates.map((f) => [canonicalFindingKey(f), evidence])),
        })
      ).pairs,
    ).toEqual([]);
  }));
