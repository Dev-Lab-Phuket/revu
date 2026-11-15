import { expect, test } from "bun:test";
import { runRunsCommand } from "../src/cli/runs.ts";
import { aggregateRunCosts, captureStageCosts } from "../src/cost.ts";
import { renderReport } from "../src/output/report.ts";
import { billingMoney, renderProfile } from "../src/output/summary.ts";
import { RunFailure, type RunResult, type Runner } from "../src/runner/runner.ts";
import { runDocumentationInventory } from "../src/stages/documentation.ts";
import { type GateFile, runGate } from "../src/stages/gate.ts";
import { partialVerify, runVerifyStage } from "../src/stages/verify.ts";
import { runWalkthrough } from "../src/stages/walkthrough.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding, ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: process.cwd(),
  cwd: process.cwd(),
  mode: "branch",
  base_sha: "b",
  head_sha: "h",
  changed_files: ["test/stage-cost-routes.test.ts"],
  hunks: [],
};
const finding: Finding = {
  id: "f",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "test/stage-cost-routes.test.ts",
  line: 1,
  title: "bug",
  body: "bug",
  confidence: 1,
  fingerprint: "f",
  verdict: "n/a",
};
const usage = { input: 100, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
const result = (text: string, billing: "api" | "subscription" = "subscription"): RunResult => ({
  text,
  usage,
  steps: 1,
  tokens_est: 100,
  usageComplete: true,
  billing,
  endpoint: billing === "api" ? "paid" : "sub",
  ...(billing === "api" ? { fallback_from: "sub", cost_reported: 2 } : { cost_reported: 999 }),
});
function runner(outputs: (RunResult | Error)[]): Runner {
  return {
    name: "fake",
    check: async () => ({ ok: true, detail: "fake" }),
    run: async () => {
      const out = outputs.shift();
      if (!out) throw new Error("unexpected runner call");
      if (out instanceof Error) throw out;
      return out;
    },
  };
}
const prices = { m: { input: 1000, output: 0 } };

for (const failed of [false, true])
  test(`stage accounting snapshots reported cost once, failed=${failed}`, async () => {
    let reads = 0;
    const value = {
      ...result("", "api"),
      get cost_reported() {
        reads++;
        return 2;
      },
    };
    const failure = new RunFailure("safe", value);
    const tracked = captureStageCosts(
      runner([failed ? failure : value]),
      async (wrapped) => ({ value: await wrapped.run({ agent: "verifier", cwd: input.cwd, prompt: "" }) }),
      (error) => (error instanceof RunFailure ? error.partial : undefined),
    );
    if (failed) {
      await expect(tracked).rejects.toThrow("safe");
      expect(failure.partial.attempt_costs?.[0]).toMatchObject({
        billing: "api",
        fallback_from: "sub",
        cost_reported: 2,
        usage_complete: false,
      });
    } else {
      const out = await tracked;
      expect((out as typeof out & { attempt_costs: unknown[] }).attempt_costs[0]).toMatchObject({
        billing: "api",
        fallback_from: "sub",
        cost_reported: 2,
        usage_complete: true,
      });
    }
    expect(reads).toBe(1);
  });

test("legacy Profile cost cells stay stable while unclassified work is visibly labelled", () => {
  const accounting = aggregateRunCosts([], {}, prices, [
    { name: "verifier", model: "m", usage, attempts: 1 },
  ]);
  const profile = { profile: { name: "standard", reason: "default" } as never, accounting };
  const text = renderReport(input, [], undefined, [], profile);
  expect(renderProfile(profile).join("\n")).toContain("$0.10 (unclassified $0.10)");
  expect(text).toContain("| verifier | m | historical | 1 | 100 | 0 | 0 | $0.10 |");
  expect(text).toContain("| **TOTAL** |  |  | 1 | 100 | 0 | 0 | $0.10 |");
  expect(text).toContain("Unclassified costs: $0.10");
  expect(text).not.toContain("subscription notional");
});

test("stage-only fallback survives strict storage and output projections", async () => {
  const totals = aggregateRunCosts([], {}, prices, [
    {
      name: "gate",
      model: "m",
      usage,
      attempts: 2,
      attempt_costs: [
        { usage, billing: "subscription", usage_complete: true },
        {
          usage,
          billing: "api",
          endpoint: "paid",
          fallback_from: "sub",
          usage_complete: true,
          cost_reported: 2,
        },
      ],
    },
  ]);
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "stage-only", repo: "owner/repo", mode: "branch" });
    state.finishRun("stage-only", totals);
    expect(state.getRun("stage-only")?.stage_attempts).toEqual(totals.stage_attempts);
    expect(() =>
      state.finishRun("stage-only", {
        stage_attempts: [{ ...totals.stage_attempts?.[0], token: "secret" }],
      } as never),
    ).toThrow("invalid stage costs");
    expect(() =>
      state.finishRun("stage-only", {
        stage_attempts: [{ ...totals.stage_attempts?.[0], usage: Object.assign([], usage) }],
      } as never),
    ).toThrow("invalid stage costs");
    const output: string[] = [];
    await runRunsCommand({ state, json: true, stdout: (text) => output.push(text), stderr: () => {} });
    expect(JSON.parse(output[0] ?? "").runs[0].fallbacks).toEqual([{ from: "sub", endpoint: "paid" }]);
    expect(
      renderProfile({ profile: { name: "standard", reason: "default" } as never, accounting: totals }).join(
        "\n",
      ),
    ).toContain("Explicit fallback: sub → paid");
  } finally {
    state.close();
  }
});

for (const repair of [false, true])
  test(`verifier actual billing, repair=${repair}`, async () => {
    const out = await runVerifyStage(
      input,
      [finding],
      runner([
        ...(repair ? [result("invalid")] : []),
        result(
          '[{"id":"f","verdict":"real","line":1,"reason":"confirmed"}]',
          repair ? "api" : "subscription",
        ),
      ]),
      "m",
    );
    expect(out.attempt_costs).toHaveLength(repair ? 2 : 1);
    const totals = aggregateRunCosts([], {}, prices, [
      {
        name: "verifier",
        model: "m",
        usage: out.usage,
        attempts: out.attempts,
        usageComplete: out.usageComplete,
        attempt_costs: out.attempt_costs,
      },
    ]);
    expect(totals.cost_components?.subscription?.cost_usd).toBe(0.1);
    expect(totals.cost_components?.unknown).toBeUndefined();
    expect(totals.reviewers.get("verifier")?.cost_components).toEqual(totals.cost_components);
    expect(billingMoney(totals.cost_usd, totals.cost_complete, totals.cost_components)).toContain(
      "subscription notional",
    );
    if (repair) {
      expect(totals.cost_components?.api?.cost_usd).toBe(2);
      expect(totals.stage_attempts?.[1]?.fallback_from).toBe("sub");
    }
  });

test("fatal verifier repair retains earlier and partial attempts", async () => {
  const failure = new RunFailure(
    "safe",
    { ...result("", "api"), usageComplete: false },
    undefined,
    "exhausted",
  );
  try {
    await runVerifyStage(input, [finding], runner([result("invalid"), failure]), "m");
    throw new Error("expected failure");
  } catch (error) {
    const out = partialVerify(error);
    if (!out) throw error;
    expect(out.attempt_costs).toHaveLength(2);
    const totals = aggregateRunCosts([], {}, prices, [
      {
        name: "verifier",
        model: "m",
        usage: out.usage,
        attempts: out.attempts,
        usageComplete: out.usageComplete,
        attempt_costs: out.attempt_costs,
      },
    ]);
    expect(totals.cost_components?.subscription?.cost_usd).toBe(0.1);
    expect(totals.cost_components?.api?.cost_complete).toBe(false);
    expect(totals.cost_complete).toBe(false);
  }
});

test("documentation success retains actual subscription billing", async () => {
  const out = await runDocumentationInventory({
    cwd: input.cwd,
    approvedPackages: new Set(),
    model: "m",
    runner: {
      ...runner([]),
      run: async () =>
        result(
          JSON.stringify([
            { candidate_id: "documentation-1", classification: "repository_only", claims: [] },
          ]),
        ),
    },
    contributors: [
      { task_id: "f", raw_id: "f", canonical_finding_id: "f", finding, canonical_finding: finding },
    ],
  });
  expect(out.task_counts.successful).toBe(1);
  expect(out.attempt_costs?.[0]).toMatchObject({ billing: "subscription", usage_complete: true });
});

test("gate success retains actual API fallback billing", async () => {
  const file: GateFile = {
    path: "a.ts",
    blob_id: "a".repeat(40),
    diff_hash: "d".repeat(64),
    classification: "source",
    added: 1,
    removed: 0,
    hunk_headers: ["@@"],
    changed_lines: ["x"],
    total_changed_lines: 1,
    truncated: false,
    risk: [],
    rule_ids: [],
    security: false,
    open_finding: false,
    new_source: true,
  };
  const out = await runGate({
    mode: "on",
    profile: "standard",
    repo: input.repo,
    cwd: input.cwd,
    model: "m",
    engineSignature: "engine",
    files: [file],
    runner: runner([result('[{"path":"a.ts","treatment":"full","reason":"yes"}]', "api")]),
    store: { lookupGateVerdict: () => null, upsertGateVerdict: () => {} },
  });
  expect(out.task_counts.successful).toBe(1);
  expect(out.attempt_costs?.[0]).toMatchObject({ billing: "api", fallback_from: "sub" });
});

test("walkthrough success retains stage-only fallback", async () => {
  const out = await runWalkthrough(
    input,
    runner([
      result(JSON.stringify({ rows: [{ path: finding.file, change: "change", reason: "reason" }] }), "api"),
    ]),
    "m",
    "diff",
    { timeoutMs: 1000 },
  );
  expect(out.attempt_costs?.[0]).toMatchObject({ billing: "api", endpoint: "paid", fallback_from: "sub" });
  expect(out.attempt_costs?.[0]).not.toHaveProperty("text");
});
