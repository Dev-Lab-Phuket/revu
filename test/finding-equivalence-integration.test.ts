import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coordinateFindingEquivalence, freshEquivalenceEligibility } from "../src/cli/finding-equivalence.ts";
import { postReviewRunCount } from "../src/plan-guard.ts";
import type { RunResult } from "../src/runner/runner.ts";
import { canonicalFindingKey } from "../src/stages/finding-equivalence.ts";
import type { Finding } from "../src/types.ts";

test("eligibility rebinding indexes canonical content once and skips disabled checks", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "revu-equivalence-index-"));
  try {
    const count = 200;
    await writeFile(join(cwd, "a.ts"), Array.from({ length: count }, (_, i) => `call${i}();`).join("\n"));
    let projections = 0;
    const findings = Array.from({ length: count }, (_, i) => ({
      ...finding(String(i), i + 1),
      get body() {
        projections++;
        return `cause ${i}`;
      },
    }));
    const eligibility = new Map(
      findings.map((f) => [
        canonicalFindingKey(f),
        {
          source: "runner" as const,
          verdict: "real" as const,
          kind: "real" as const,
          successful: true,
        },
      ]),
    );
    for (const verify of [false, true]) {
      projections = 0;
      await coordinateFindingEquivalence({
        filter: { repoKey: "owner/repo", cwd, findings, posted: new Set() },
        verify,
        eligibility,
        model: "test/model",
        runner: {
          name: "fake",
          check: async () => ({ ok: true, detail: "mock" }),
          run: async () => {
            throw new Error("not admitted");
          },
        },
        execution: { admit: () => false, account: () => {} },
      });
      expect(projections).toBeLessThan(count * 20);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

const finding = (id: string, line = 1): Finding => ({
  id,
  file: "a.ts",
  line,
  source: "correctness",
  kind: "bug",
  severity: "high",
  title: id,
  body: "same defect",
  confidence: 1,
  verdict: "real",
  verifier_reason: "confirmed",
});

test("unchanged custom-agent singletons retain host attribution without equivalence eligibility", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "revu-equivalence-attribution-"));
  try {
    await writeFile(join(cwd, "a.ts"), "first();\nsecond();\n");
    for (const verdict of ["n/a", "unsure", "real"] as const) {
      const findings = [
        { ...finding("custom"), verdict, custom_agent_name: "Domain checks" },
        { ...finding("builtin", 2), verdict },
      ];
      const result = await coordinateFindingEquivalence({
        filter: { repoKey: "owner/repo", cwd, findings, posted: new Set() },
        verify: verdict !== "n/a",
        eligibility: new Map(),
        model: "test/model",
        runner: {
          name: "fake",
          check: async () => ({ ok: true, detail: "mock" }),
          run: async () => {
            throw new Error("ineligible findings must not dispatch");
          },
        },
        execution: {
          admit: () => {
            throw new Error("no eligible pairs");
          },
          account: () => {},
        },
      });
      expect(result.filtered.findings).toHaveLength(2);
      expect(result.filtered.findings.find((f) => f.id === "custom")?.custom_agent_name).toBe(
        "Domain checks",
      );
      expect(result.filtered.findings.find((f) => f.id === "builtin")?.custom_agent_name).toBeUndefined();
      expect(result.stats.requests).toBe(0);
      expect(result.stats.merged).toBe(0);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("all-cache equivalence contributes independently; verification disabled contributes zero", () => {
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 0, findings: 2, equivalenceRequests: 4 })).toBe(
    4,
  );
  expect(postReviewRunCount({ verify: false, freshReviewRuns: 0, findings: 2, equivalenceRequests: 4 })).toBe(
    0,
  );
});

test("fresh real evidence binds exact assessed content, never just a fingerprint", () => {
  const f = finding("one");
  const evidence = freshEquivalenceEligibility({
    findings: [f],
    dispositions: {
      one: {
        source: "runner",
        kind: "real",
        verdict: "real",
        successful: true,
        cache_eligible: true,
        reason: "confirmed",
        line: 1,
      },
    },
  });
  expect(evidence.has(canonicalFindingKey(f))).toBe(true);
  expect(evidence.has(canonicalFindingKey({ ...f, body: "another cause" }))).toBe(false);
  expect(
    freshEquivalenceEligibility({
      findings: [f],
      dispositions: {
        one: { source: "fail-open", kind: "real", verdict: "real", successful: true, cache_eligible: false },
      },
    }).size,
  ).toBe(0);
});

test("shared coordinator requires admission before dispatch and retains distinct on refusal or disabled verification", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "revu-equivalence-integration-"));
  try {
    await writeFile(join(cwd, "a.ts"), "first();\nsecond();\n");
    const findings = [finding("one"), finding("two", 2)];
    const eligibility = new Map(
      findings.map((f) => [
        canonicalFindingKey(f),
        { source: "runner" as const, verdict: "real" as const, kind: "real" as const, successful: true },
      ]),
    );
    let calls = 0;
    const runner = {
      name: "direct" as const,
      check: async () => ({ ok: true, detail: "mock" }),
      run: async () => {
        calls++;
        throw new Error("must not dispatch");
      },
    };
    for (const verify of [true, false]) {
      const result = await coordinateFindingEquivalence({
        filter: { repoKey: "owner/repo", cwd, findings, posted: new Set() },
        verify,
        eligibility,
        runner,
        model: "test/model",
        execution: { admit: () => false, account: () => {} },
      });
      expect(result.filtered.findings).toHaveLength(2);
      expect(result.stats.status).toBe(verify ? "incomplete" : "disabled");
    }
    expect(calls).toBe(0);
    const accounting: number[] = [];
    const successful = await coordinateFindingEquivalence({
      filter: { repoKey: "owner/repo", cwd, findings, posted: new Set() },
      verify: true,
      eligibility,
      model: "test/model",
      runner: {
        ...runner,
        run: async (options) => {
          expect(options.transportRetries).toBe(false);
          const pairIds = [...options.prompt.matchAll(/"pair_id":"([a-f0-9]+)"/g)].map((m) => m[1]);
          return {
            text: JSON.stringify(
              pairIds.map((pair_id) => ({ pair_id, verdict: "same", reason: "one cause" })),
            ),
            usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 },
            steps: 1,
            tokens_est: 15,
            usageComplete: true,
          } as RunResult;
        },
      },
      execution: { admit: () => true, account: (r) => accounting.push(r.attempts) },
    });
    expect(accounting).toEqual([1]);
    const controller = new AbortController();
    const abortedAccounting: number[] = [];
    await expect(
      coordinateFindingEquivalence({
        filter: { repoKey: "owner/repo", cwd, findings, posted: new Set() },
        verify: true,
        eligibility,
        model: "test/model",
        signal: controller.signal,
        runner: {
          ...runner,
          run: async () => {
            controller.abort(new Error("cancelled"));
            throw controller.signal.reason;
          },
        },
        execution: { admit: () => true, account: (r) => abortedAccounting.push(r.attempts) },
      }),
    ).rejects.toThrow();
    expect(abortedAccounting).toEqual([1]);
    const staleEvidence = new Map(
      findings.map((f) => [
        canonicalFindingKey({ ...f, body: "stale" }),
        { source: "runner" as const, verdict: "real" as const, successful: true, kind: "real" as const },
      ]),
    );
    const stale = await coordinateFindingEquivalence({
      filter: { repoKey: "owner/repo", cwd, findings, posted: new Set() },
      verify: true,
      eligibility: staleEvidence,
      runner,
      model: "test/model",
      execution: {
        admit: () => {
          throw new Error("no eligible pairs");
        },
        account: () => {},
      },
    });
    expect(stale.filtered.findings).toHaveLength(2);
    expect(stale.stats.status).toBe("not-needed");
    await writeFile(join(cwd, "a.ts"), Array.from({ length: 7 }, (_, i) => `call${i}();`).join("\n"));
    const many = Array.from({ length: 7 }, (_, i) => finding(`many-${i}`, i + 1));
    const manyEvidence = new Map(
      many.map((f) => [
        canonicalFindingKey(f),
        { source: "memo" as const, verdict: "real" as const, successful: true, kind: "real" as const },
      ]),
    );
    let attempts = 0;
    const plans: number[] = [];
    const capped = await coordinateFindingEquivalence({
      filter: { repoKey: "owner/repo", cwd, findings: many, posted: new Set() },
      verify: true,
      eligibility: manyEvidence,
      model: "test/model",
      runner: {
        ...runner,
        run: async (options) => {
          attempts++;
          const ids = [...options.prompt.matchAll(/"pair_id":"([a-f0-9]+)"/g)].map((m) => m[1]);
          return {
            text: JSON.stringify(
              ids.map((pair_id) => ({ pair_id, verdict: "different", reason: "independent" })),
            ),
            usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 },
            steps: 1,
            tokens_est: 2,
          } as RunResult;
        },
      },
      execution: {
        plan: (n) => {
          plans.push(n);
        },
        admit: () => true,
        account: () => {},
      },
    });
    expect(attempts).toBe(4);
    expect(plans).toEqual([4]);
    expect(capped.stats).toMatchObject({
      selected_pairs: 20,
      omitted_pairs: 1,
      requests: 4,
      status: "incomplete",
    });
    expect(capped.filtered.findings).toHaveLength(7);
    let admitted = 0;
    const guardCosts: boolean[] = [];
    const guarded = await coordinateFindingEquivalence({
      filter: { repoKey: "owner/repo", cwd, findings: many, posted: new Set() },
      verify: true,
      eligibility: manyEvidence,
      model: "test/model",
      runner: {
        ...runner,
        run: async () => {
          throw new Error("unknown partial cost");
        },
      },
      execution: {
        admit: (_remaining, spent) => {
          admitted++;
          return spent.length === 0;
        },
        account: (r) => guardCosts.push(r.usageComplete),
      },
    });
    expect(admitted).toBe(2);
    expect(guardCosts).toEqual([false]);
    expect(guarded.stats).toMatchObject({ requests: 1, status: "incomplete" });
    expect(guarded.filtered.findings).toHaveLength(7);
    const posted = new Set(successful.filtered.findings.map((f) => f.fingerprint as string));
    const suppressed = await coordinateFindingEquivalence({
      filter: { repoKey: "owner/repo", cwd, findings, posted },
      verify: true,
      eligibility,
      model: "test/model",
      runner: {
        ...runner,
        run: async (options) => {
          const ids = [...options.prompt.matchAll(/"pair_id":"([a-f0-9]+)"/g)].map((m) => m[1]);
          return {
            text: JSON.stringify(ids.map((pair_id) => ({ pair_id, verdict: "same", reason: "one cause" }))),
            usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 },
            steps: 1,
            tokens_est: 2,
          } as RunResult;
        },
      },
      execution: { admit: () => true, account: () => {} },
    });
    // The source changed above, so old source fingerprints cannot suppress new defects.
    expect(suppressed.filtered.findings).toHaveLength(1);
    expect(successful.filtered.findings).toHaveLength(1);
    expect(successful.stats).toMatchObject({ requests: 1, same: 1, merged: 1, status: "complete" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
