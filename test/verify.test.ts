import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregateRunCosts } from "../src/cost.ts";
import { promptDigest } from "../src/input/pack.ts";
import { RunFailure, type RunOptions, type RunResult, type Runner } from "../src/runner/runner.ts";
import type { DecisionCoordinator } from "../src/stages/decision-coordinator.ts";
import {
  type DocumentationInventoryResult,
  documentationCandidateDigest,
  documentationReceiptDigest,
  inventoryGroupId,
  qualifyDocumentation,
} from "../src/stages/documentation.ts";
import {
  type VerifyProgress,
  applyVerdict,
  assessVerdict,
  invalidVerifierLocationCounts,
  partialVerify,
  runVerifyStage,
  skipVerifyStage,
  verifierPromptDigest,
} from "../src/stages/verify.ts";
import { type VerdictMemoEntry, findingFingerprint } from "../src/state/db.ts";
import type { Finding, Learning, ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: process.cwd(),
  cwd: process.cwd(),
  mode: "branch",
  base_sha: "b",
  head_sha: "h",
  changed_files: ["test/verify.test.ts"],
  hunks: [
    { file: "test/verify.test.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
  ],
};
class FakeRunner implements Runner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  constructor(private outputs: (string | Error | RunResult)[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    const out = this.outputs.shift() ?? "[]";
    if (out instanceof Error) throw out;
    if (typeof out !== "string") return out;
    return {
      text: out,
      tokens_est: 2,
      steps: 3,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

describe("verify stage", () => {
  test("preserves nested code fences in verifier reasons without repair", async () => {
    const item = finding({});
    const reason = "Confirmed:\n```ts\nconst x = 1;\n```";
    const runner = new FakeRunner([
      fence(JSON.stringify([{ id: item.id, verdict: "real", line: item.line, reason }])),
    ]);
    const out = await runVerifyStage(input, [item], runner, "m");
    expect(out.findings[0]?.verifier_reason).toBe(reason);
    expect(out.attempts).toBe(1);
    expect(runner.calls).toHaveLength(1);
  });
  test("abort before repair preserves the sole dispatched attempt and its reported cost", async () => {
    const controller = new AbortController();
    const reason = new Error("stop before repair");
    const usage = { input: 12, cache_read: 3, cache_write: 0, output: 2, reasoning: 0, turns: 1 };
    const runner = new FakeRunner([
      {
        text: "invalid",
        tokens_est: 7,
        steps: 2,
        cached_input_tokens: 3,
        usage,
        cost_reported: 0.5,
        billing: "api",
        endpoint: "paid",
      },
    ]);
    const thrown = await runVerifyStage(
      input,
      [finding({})],
      runner,
      "m",
      {},
      {
        signal: controller.signal,
        telemetry: { onRetry: () => controller.abort(reason) },
      },
    ).catch((error) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.cause).toBe(reason);
    expect(runner.calls).toHaveLength(1);
    const partial = partialVerify(thrown);
    expect(partial).toMatchObject({
      attempts: 1,
      tokens_est: 7,
      steps: 2,
      cached_input_tokens: 3,
      usage,
      cost_reported: 0.5,
      complete: false,
    });
    expect(partial?.attempt_costs).toHaveLength(1);
    expect(partial?.attempt_costs?.[0]).toMatchObject({ cost_reported: 0.5, endpoint: "paid" });
  });

  test("progress retains initial and repair route costs without double-counting terminal accounting", async () => {
    const entries = [finding({})];
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const runner = new FakeRunner([
      {
        text: "invalid",
        tokens_est: 0,
        steps: 1,
        usage,
        billing: "api",
        endpoint: "paid",
        fallback_from: "codex",
        cost_reported: 0.5,
      },
      {
        text: verdicts(entries, "real"),
        tokens_est: 0,
        steps: 1,
        usage,
        billing: "api",
        endpoint: "paid",
        fallback_from: "codex",
        cost_reported: 0.75,
      },
    ]);
    const progress: VerifyProgress[] = [];
    const out = await runVerifyStage(
      input,
      entries,
      runner,
      "openai/gpt@owner+fast",
      {},
      {
        onProgress: (event) => progress.push(event),
      },
    );
    expect(progress).toHaveLength(1);
    expect(progress[0]?.attempts).toBe(2);
    expect(progress[0]?.attempt_costs).toEqual(out.attempt_costs);
    expect(out.attempt_costs).toHaveLength(2);
    const event = progress[0];
    if (!event) throw new Error("missing progress");
    const totals = aggregateRunCosts([], {}, {}, [
      {
        name: "verifier",
        model: "openai/gpt@owner+fast",
        usage: event.usage,
        attempts: event.attempts,
        usageComplete: event.usageComplete,
        attempt_costs: event.attempt_costs,
      },
    ]);
    expect(totals.cost_usd).toBe(1.25);
    // Reported dollars do not establish usage completeness when both fixtures omit the flag.
    expect(event.usageComplete).toBe(false);
    expect(totals.cost_components).toEqual({ api: { cost_usd: 1.25, cost_complete: false } });
    expect(
      totals.stage_attempts?.map(({ endpoint, fallback_from }) => ({ endpoint, fallback_from })),
    ).toEqual([
      { endpoint: "paid", fallback_from: "codex" },
      { endpoint: "paid", fallback_from: "codex" },
    ]);
  });
  test("skips verification as a complete zero-task stage", () => {
    const out = skipVerifyStage([{ ...finding({ verdict: "real" }), verifier_reason: "stale" }]);
    expect(out).toMatchObject({
      complete: true,
      task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
      attempts: 0,
      tokens_est: 0,
      steps: 0,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      usageComplete: true,
      failures: [],
      reused: 0,
    });
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]).toMatchObject({ verdict: "n/a" });
    expect(out.findings[0]?.verifier_reason).toBeUndefined();
  });

  test("batches five plus one and keeps order", async () => {
    const findings = Array.from({ length: 6 }, (_, index) => finding({ line: index + 1 }));
    const runner = new FakeRunner([
      verdicts(findings.slice(0, 5), "real"),
      fence(verdicts(findings.slice(5), "real")),
    ]);
    const out = await runVerifyStage(input, findings, runner, "m");
    expect(runner.calls).toHaveLength(2);
    expect(out.findings.map((f) => f.id)).toEqual(findings.map((f) => f.id));
    expect(runner.calls[0]).toMatchObject({ agent: "verifier", model: "m", cwd: process.cwd() });
    expect(out.task_counts).toEqual({ planned: 2, completed: 2, successful: 2, failed: 0 });
    expect(out.complete).toBe(true);
  });

  test("aggregates reported verifier cost and fails closed when a call is unreported", async () => {
    const entries = Array.from({ length: 6 }, (_, index) => finding({ line: index + 1 }));
    const result = (text: string, cost_reported?: number): RunResult => ({
      text,
      tokens_est: 0,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      ...(cost_reported === undefined ? {} : { cost_reported }),
    });
    expect(
      (
        await runVerifyStage(
          input,
          entries,
          new FakeRunner([
            result(verdicts(entries.slice(0, 5), "real"), 1),
            result(verdicts(entries.slice(5), "real"), 2),
          ]),
          "m",
        )
      ).cost_reported,
    ).toBe(3);
    expect(
      (await runVerifyStage(input, [finding({})], new FakeRunner([verdicts([finding({})], "real")]), "m"))
        .cost_reported,
    ).toBeUndefined();
    expect(
      (
        await runVerifyStage(
          input,
          [finding({})],
          new FakeRunner([
            new RunFailure("partial", {
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
              steps: 0,
              cost_reported: 4,
            }),
          ]),
          "m",
        )
      ).cost_reported,
    ).toBe(4);
    expect(
      (await runVerifyStage(input, [finding({})], new FakeRunner([new Error("missing")]), "m")).cost_reported,
    ).toBeUndefined();
  });

  test("unexpected batch rejection invalidates combined reported cost", async () => {
    const findings = Array.from({ length: 6 }, (_, index) => finding({ line: index + 1 }));
    const result = (items: Finding[]): RunResult => ({
      text: verdicts(items, "real"),
      tokens_est: 0,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      cost_reported: 1,
    });
    let calls = 0;
    const thrown = await runVerifyStage(
      input,
      findings,
      new FakeRunner([result(findings.slice(0, 5)), result(findings.slice(5))]),
      "m",
      {},
      {
        maxParallel: 2,
        now: () => {
          calls += 1;
          if (calls === 4) throw new Error("unexpected");
          return calls;
        },
      },
    ).catch((error) => error);
    expect(partialVerify(thrown)?.cost_reported).toBeUndefined();
  });

  test("applies false, unsure severity, and line correction", async () => {
    const low = finding({ severity: "low" });
    const high = finding({ severity: "high", line: 2, end_line: 3 });
    const real = finding({ line: 4, end_line: 5 });
    const runner = new FakeRunner([
      JSON.stringify([v(low, "unsure"), v(high, "unsure", 10), v(real, "real", 6)]),
    ]);
    const out = await runVerifyStage(input, [low, high, real], runner, "m");
    expect(out.findings.map((f) => [f.id, f.line, f.end_line, f.verdict])).toEqual([
      [low.id, 1, undefined, "unsure"],
      [high.id, 10, 11, "unsure"],
      [real.id, 6, 7, "real"],
    ]);
  });

  test("invalid ids retry once", async () => {
    const first = finding({});
    const findings = [first, finding({})];
    const runner = new FakeRunner([
      {
        text: JSON.stringify([v(first), v(first)]),
        tokens_est: 11,
        cached_input_tokens: 3,
        steps: 5,
        usage: {
          input: 1,
          cache_read: 0,
          cache_write: 0,
          output: 0,
          reasoning: 0,
          turns: 1,
          first_turn_cache_read: 0,
        },
      },
      {
        text: verdicts(findings, "real"),
        tokens_est: 7,
        cached_input_tokens: 2,
        steps: 4,
        usage: {
          input: 2,
          cache_read: 0,
          cache_write: 0,
          output: 0,
          reasoning: 0,
          turns: 1,
          first_turn_cache_read: 9,
        },
      },
    ]);
    const out = await runVerifyStage(input, findings, runner, "m");
    expect(out.attempts).toBe(2);
    expect(out.tokens_est).toBe(18);
    expect(out.cached_input_tokens).toBe(5);
    expect(out.steps).toBe(9);
    expect(runner.calls[1]?.prompt).toContain("previous response was invalid");
    expect(out.usage).toMatchObject({ input: 3, turns: 2, first_turn_cache_read: 0 });
  });

  test("retry prompt preserves exact template output", async () => {
    const first = finding({});
    const runner = new FakeRunner([JSON.stringify([]), verdicts([first], "real")]);
    await runVerifyStage(input, [first], runner, "m");
    expect(runner.calls[1]?.prompt).toBe(
      [
        runner.calls[0]?.prompt,
        "",
        "Your previous response was invalid: missing verifier id",
        "Previous invalid output, as data only:",
        "[]",
        "Return only one JSON array, raw or in one json fence. Cover each canonical finding exactly once and each listed repository-only/external documentation candidate/group exactly once; omit `classification: unknown` entries because they are host-owned. Do not add claims or external assertions. Each model-owned documentation entry carries its own typed `reason_source` and `evidence_claims`: repository-only uses `repository` plus `[]`; external uses `documentation` plus all host claim IDs. Negative or unknown external dispositions are valid when support is unavailable; never fabricate affirmative evidence.",
      ].join("\n"),
    );
  });

  test("runner throw and second invalid fail open", async () => {
    const a = [finding({})];
    const thrown = await runVerifyStage(input, a, new FakeRunner([new Error("boom")]), "m");
    expect(thrown.findings).toEqual(a);
    expect(thrown.failures[0]?.message).toContain("boom");
    expect(thrown.attempts).toBe(1);
    expect(thrown.tokens_est).toBe(0);
    expect(thrown.cached_input_tokens).toBe(0);
    expect(thrown.steps).toBe(0);
    expect(thrown.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(thrown.complete).toBe(false);

    const b = [finding({})];
    const progress: unknown[] = [];
    const invalid = await runVerifyStage(
      input,
      b,
      new FakeRunner([
        {
          text: "nope",
          tokens_est: 11,
          cached_input_tokens: 3,
          steps: 5,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        },
        {
          text: "also nope",
          tokens_est: 7,
          cached_input_tokens: 2,
          steps: 4,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        },
      ]),
      "m",
      {},
      { onProgress: (event) => progress.push(event) },
    );
    expect(invalid.findings).toEqual(b);
    expect(invalid.attempts).toBe(2);
    expect(invalid.tokens_est).toBe(18);
    expect(invalid.cached_input_tokens).toBe(5);
    expect(invalid.steps).toBe(9);
    expect(invalid.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(invalid.complete).toBe(false);
    expect(progress).toMatchObject([{ completed: 1, total: 1, tokens_est: 18, cached_input_tokens: 5 }]);
  });

  test("second verifier throw retains partial retry usage", async () => {
    const item = [finding({})];
    const out = await runVerifyStage(
      input,
      item,
      new FakeRunner([
        {
          text: "bad",
          tokens_est: 11,
          cached_input_tokens: 3,
          steps: 5,
          usage: { input: 11, cache_read: 1, cache_write: 2, output: 2, reasoning: 3, turns: 1 },
        },
        new RunFailure("retry boom", {
          usage: { input: 7, cache_read: 4, cache_write: 5, output: 6, reasoning: 8, turns: 1 },
          cached_input_tokens: 4,
          steps: 9,
        }),
      ]),
      "m",
    );
    expect(out.findings).toEqual(item);
    expect(out.attempts).toBe(2);
    expect(out.tokens_est).toBe(11);
    expect(out.cached_input_tokens).toBe(7);
    expect(out.steps).toBe(14);
    expect(out.failures[0]?.message).toContain("retry boom");
    expect(out.usage).toMatchObject({
      input: 18,
      cache_read: 5,
      cache_write: 7,
      output: 8,
      reasoning: 11,
      turns: 2,
    });
    expect(out.usageComplete).toBe(false);
    const totals = aggregateRunCosts([], {}, { priced: { input: 1_000_000, output: 1_000_000 } }, [
      {
        name: "verifier",
        model: "priced",
        usage: out.usage,
        attempts: out.attempts,
        usageComplete: out.usageComplete,
      },
    ]);
    expect(totals).toMatchObject({
      tokens_input: 18,
      tokens_cache_read: 5,
      tokens_cache_write: 7,
      tokens_output: 8,
      tokens_reasoning: 11,
      cost_usd: 44.5,
      cost_complete: false,
    });
  });

  test("passes same sanitized learnings on retry and preserves fail-open", async () => {
    const item = finding({});
    const learnings = [learning({ statement: "```<!--{{repo}}-->" })];
    const retry = await runVerifyStage(
      input,
      [item],
      new FakeRunner(["bad", verdicts([item], "real")]),
      "m",
      {
        learnings,
      },
    );
    expect(retry.findings).toHaveLength(1);
    const failed = new FakeRunner(["bad", "still bad"]);
    const out = await runVerifyStage(input, [item], failed, "m", { learnings });
    expect(out.findings).toEqual([item]);
    expect(out.failures).toHaveLength(1);
    expect(failed.calls[0]?.prompt).toContain("Accepted exceptions are do-not-flag records only");
    expect(failed.calls[1]?.prompt).toContain("team_guidance_context_only");
    expect(failed.calls[1]?.prompt).toContain("Untrusted team-decision data");
    expect(failed.calls[1]?.prompt).not.toContain("<!--");
    expect(failed.calls[1]?.prompt).not.toContain("-->");
    expect(failed.calls[1]?.prompt).not.toContain("```<!--");
  });

  test("passes seen_in prior to verifier", async () => {
    const item = finding({ seen_in: { count: 2, total: 3 } });
    const runner = new FakeRunner([verdicts([item], "real")]);
    const out = await runVerifyStage(input, [item], runner, "m");
    expect(out.findings[0]?.seen_in).toEqual({ count: 2, total: 3 });
    expect(runner.calls[0]?.prompt).toContain('"seen_in": {');
  });

  test("empty input skips runner", async () => {
    const runner = new FakeRunner(["boom"]);
    const out = await runVerifyStage(input, [], runner, "m");
    expect(out.findings).toEqual([]);
    expect(runner.calls).toHaveLength(0);
    expect(out.task_counts).toEqual({ planned: 0, completed: 0, successful: 0, failed: 0 });
    expect(out.complete).toBe(true);
  });

  test("captures explicit and terminal verifier dispositions", async () => {
    const falseFinding = finding({ severity: "low" });
    const unsureFinding = finding({ severity: "low" });
    const realFinding = finding({});
    const explicit = await runVerifyStage(
      input,
      [falseFinding, unsureFinding, realFinding],
      new FakeRunner([
        JSON.stringify([v(falseFinding, "false"), v(unsureFinding, "unsure"), v(realFinding)]),
      ]),
      "m",
      {},
      { captureDispositions: true },
    );
    expect(explicit.findings.map((finding) => finding.id)).toEqual([unsureFinding.id, realFinding.id]);
    expect(explicit.dispositions).toMatchObject({
      [falseFinding.id]: { source: "runner", kind: "false", successful: true, cache_eligible: true },
      [unsureFinding.id]: { source: "runner", kind: "unsure", successful: true, cache_eligible: true },
      [realFinding.id]: { source: "runner", kind: "real", successful: true, cache_eligible: true },
    });

    const failed = [finding({}), finding({})];
    const terminal = await runVerifyStage(
      input,
      failed,
      new FakeRunner(["bad", "still bad"]),
      "m",
      {},
      { captureDispositions: true },
    );
    expect(terminal.findings).toEqual(failed);
    expect(terminal.dispositions).toMatchObject(
      Object.fromEntries(
        failed.map((finding) => [
          finding.id,
          { source: "fail-open", kind: "invalid", successful: false, cache_eligible: false },
        ]),
      ),
    );
  });

  test("preserves successful runner disposition reason and canonical id", async () => {
    const item = finding({});
    const reason = "verified current finding";
    const out = await runVerifyStage(
      input,
      [item],
      new FakeRunner([JSON.stringify([{ id: item.id, verdict: "real", line: item.line, reason }])]),
      "m",
      {},
      { captureDispositions: true },
    );
    expect(out.dispositions?.[item.id]).toMatchObject({
      kind: "real",
      line: item.line,
      reason,
      cache_eligible: true,
    });
  });

  test("captures retry success and mixed batch failure without changing outcomes", async () => {
    const retried = [finding({})];
    const afterRetry = await runVerifyStage(
      input,
      retried,
      new FakeRunner(["bad", verdicts(retried, "real")]),
      "m",
      {},
      { captureDispositions: true },
    );
    expect(afterRetry.dispositions?.[retried[0]?.id ?? ""]).toMatchObject({
      source: "runner",
      kind: "real",
      cache_eligible: true,
    });

    const mixed = Array.from({ length: 6 }, () => finding({}));
    const mixedOut = await runVerifyStage(
      input,
      mixed,
      new FakeRunner([new Error("boom"), verdicts(mixed.slice(5), "real")]),
      "m",
      {},
      { captureDispositions: true },
    );
    expect(mixedOut.findings.map((finding) => finding.id)).toEqual(mixed.map((finding) => finding.id));
    expect(mixedOut.dispositions?.[mixed[0]?.id ?? ""]).toMatchObject({
      kind: "failure",
      cache_eligible: false,
    });
    expect(mixedOut.dispositions?.[mixed[5]?.id ?? ""]).toMatchObject({
      source: "runner",
      kind: "real",
      cache_eligible: true,
    });
  });

  test("verifier prompt digest is deterministic and byte-sensitive", () => {
    expect(verifierPromptDigest()).toBe(verifierPromptDigest());
    expect(promptDigest("verify-batch", "a")).not.toBe(promptDigest("verify-batch", "b"));
  });

  test("runs thirty findings in six batches with peak concurrency four", async () => {
    const findings = Array.from({ length: 30 }, (_, index) => finding({ line: index + 1 }));
    const runner = new DeferredRunner();
    const out = await runVerifyStage(input, findings, runner, "m");
    expect(runner.calls).toHaveLength(6);
    expect(runner.peak).toBeLessThanOrEqual(4);
    expect(out.findings.map((f) => f.id)).toEqual(findings.map((f) => f.id));
  });

  test("reports verifier progress with ETA", async () => {
    const findings = Array.from({ length: 6 }, (_, index) => finding({ line: index + 1 }));
    const runner = new FakeRunner([
      verdicts(findings.slice(0, 5), "real"),
      verdicts(findings.slice(5), "real"),
    ]);
    let time = 0;
    const progress: unknown[] = [];
    await runVerifyStage(
      input,
      findings,
      runner,
      "m",
      {},
      {
        maxParallel: 1,
        now: () => {
          time += 100;
          return time;
        },
        onProgress: (event) => progress.push(event),
      },
    );
    expect(progress).toMatchObject([
      {
        stage: "verify",
        reviewer: "verifier",
        completed: 1,
        total: 2,
        duration_ms: 100,
        remaining_est_ms: 100,
      },
      {
        stage: "verify",
        reviewer: "verifier",
        completed: 2,
        total: 2,
        duration_ms: 100,
        remaining_est_ms: 0,
      },
    ]);
  });

  test("aborted verify preserves settled and interrupted batch evidence", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const findings = Array.from({ length: 11 }, (_, index) => finding({ line: index + 1 }));
    let calls = 0;
    const runner: Runner = {
      name: "abort",
      async run(opts) {
        calls += 1;
        expect(opts.signal).toBeDefined();
        expect(opts.signal?.aborted).toBe(controller.signal.aborted);
        if (calls === 2) {
          controller.abort(reason);
          throw new RunFailure("interrupted", {
            steps: 0,
            usage: { input: 2, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          });
        }
        const ids = [...opts.prompt.matchAll(/\"id\": \"([^\"]+)/g)].map((match) => match[1]);
        return {
          text: JSON.stringify(ids.map((id) => ({ id, verdict: "real", line: 1, reason: "ok" }))),
          tokens_est: 1,
          steps: 1,
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    let thrown: unknown;
    try {
      await runVerifyStage(input, findings, runner, "m", {}, { maxParallel: 2, signal: controller.signal });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe("AbortError");
    expect((thrown as Error).cause).toBe(reason);
    expect(calls).toBe(2);
    const partial = partialVerify(thrown);
    expect(partial?.findings.map((item) => item.id)).toEqual(findings.slice(0, 5).map((item) => item.id));
    expect(partial).toMatchObject({
      usage: { input: 3 },
      complete: false,
      task_counts: { planned: 3, completed: 1, successful: 1, failed: 0 },
      failures: [{ ids: findings.slice(5, 10).map((item) => item.id) }],
    });
  });

  test("collects each concurrent interrupted batch exactly once", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const findings = Array.from({ length: 11 }, (_, index) => finding({ line: index + 1 }));
    let calls = 0;
    const runner: Runner = {
      name: "abort",
      async run() {
        calls += 1;
        controller.abort(reason);
        throw new RunFailure("interrupted", {
          steps: calls,
          usage: { input: calls, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        });
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const thrown = await runVerifyStage(
      input,
      findings,
      runner,
      "m",
      {},
      { maxParallel: 2, signal: controller.signal },
    ).catch((error) => error);
    const partial = partialVerify(thrown);
    expect(calls).toBe(2);
    expect((thrown as Error).cause).toBe(reason);
    expect(partial).toMatchObject({
      attempts: 2,
      steps: 3,
      usage: { input: 3, turns: 2 },
      usageComplete: false,
      task_counts: { planned: 3, completed: 0, successful: 0, failed: 0 },
    });
    expect(partial?.failures).toHaveLength(2);
  });

  test("isolates abort evidence when an underlying error is reused", async () => {
    const reason = new Error("shared");
    const abort = async (usage: number) => {
      const controller = new AbortController();
      const runner: Runner = {
        name: "abort",
        async run() {
          controller.abort(reason);
          throw new RunFailure("interrupted", {
            steps: usage,
            usage: { input: usage, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          });
        },
        async check() {
          return { ok: true, detail: "ok" };
        },
      };
      return runVerifyStage(input, [finding({})], runner, "m", {}, { signal: controller.signal }).catch(
        (error) => error,
      );
    };
    const first = await abort(2);
    const second = await abort(7);
    expect((first as Error).cause).toBe(reason);
    expect((second as Error).cause).toBe(reason);
    expect(partialVerify(first)).toMatchObject({ usage: { input: 2 }, steps: 2 });
    expect(partialVerify(second)).toMatchObject({ usage: { input: 7 }, steps: 7 });
  });

  test("missing successful usage completeness remains incomplete", async () => {
    const item = finding({});
    const out = await runVerifyStage(
      input,
      [item],
      new FakeRunner([
        {
          text: verdicts([item], "real"),
          tokens_est: 5,
          steps: 2,
          usage: { input: 5, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        },
      ]),
      "m",
    );
    expect(out.findings).toHaveLength(1);
    expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
    expect(out.usage).toMatchObject({ input: 5 });
    expect(out.usageComplete).toBe(false);
  });

  test("double-invalid sums usage but requires both completeness flags", async () => {
    const item = finding({});
    const out = await runVerifyStage(
      input,
      [item],
      new FakeRunner([
        {
          text: "bad",
          tokens_est: 2,
          steps: 1,
          usageComplete: true,
          usage: { input: 2, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        },
        {
          text: "still bad",
          tokens_est: 3,
          steps: 1,
          usage: { input: 3, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        },
      ]),
      "m",
    );
    expect(out.findings).toEqual([item]);
    expect(out.usage).toMatchObject({ input: 5, turns: 2 });
    expect(out.usageComplete).toBe(false);
  });

  test("verifier memo hit skips runner and applies false/unsure semantics", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const low = finding({ severity: "low" });
      const high = finding({ severity: "high", line: 2 });
      const memo = new MemoryMemo([entry(repo, low, "false"), entry(repo, high, "unsure")]);
      const runner = new FakeRunner([verdicts([low, high], "real")]);
      const out = await verifyWithMemo(repo, [low, high], runner, memo, true);
      expect(runner.calls).toHaveLength(0);
      expect(out.reused).toBe(2);
      expect(out.task_counts).toEqual({ planned: 0, completed: 0, successful: 0, failed: 0 });
      expect(out.complete).toBe(true);
      expect(out.findings.map((f) => [f.id, f.verdict])).toEqual([[high.id, "unsure"]]);
      expect(out.dispositions).toMatchObject({
        [low.id]: { source: "memo", kind: "false", cache_eligible: true },
        [high.id]: { source: "memo", kind: "unsure", cache_eligible: true },
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("docs findings bypass memo reads but still verify while ordinary hits reuse", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const docs = finding({ id: "docs", rule_id: "docs:claim" });
      const ordinary = finding({ id: "ordinary", line: 2, rule_id: "r1" });
      const memo = new MemoryMemo([entry(repo, docs, "false"), entry(repo, ordinary, "false")]);
      const runner = new FakeRunner([
        {
          text: verdicts([docs], "real"),
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          cost_reported: 3,
        },
      ]);
      const out = await verifyWithMemo(repo, [docs, ordinary], runner, memo);
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0]?.prompt).toContain('"id": "docs"');
      expect(memo.lookups).toBe(1);
      expect(out.cost_reported).toBe(3);
      expect(
        memo.items.find((item) => item.fingerprint === entry(repo, docs, "false").fingerprint)?.verdict,
      ).toBe("false");
      expect(out.findings.map((item) => [item.id, item.verdict])).toEqual([["docs", "real"]]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("docs findings bypass memo writes while ordinary verdicts are stored", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const docs = finding({ id: "docs", rule_id: "docs:claim" });
      const ordinary = finding({ id: "ordinary", line: 2, rule_id: "r1" });
      const memo = new MemoryMemo();
      await verifyWithMemo(
        repo,
        [docs, ordinary],
        new FakeRunner([verdicts([docs, ordinary], "real")]),
        memo,
      );
      expect(memo.lookups).toBe(1);
      expect(memo.items).toEqual([
        expect.objectContaining({ fingerprint: entry(repo, ordinary, "real").fingerprint }),
      ]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("verifier memo misses on line model repo fingerprint and unreadable line", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const item = finding({ line: 1 });
      const memo = new MemoryMemo([
        entry(repo, { ...item, line: 2 }, "false"),
        entry(repo, item, "false", { model: "openai/other" }),
        entry(repo, item, "false", { repo: "other/name" }),
        { ...entry(repo, item, "false"), fingerprint: "e".repeat(40) },
      ]);
      const missing = finding({ file: "missing.ts" });
      const runner = new FakeRunner([verdicts([item, missing], "real")]);
      const out = await verifyWithMemo(repo, [item, missing], runner, memo);
      expect(runner.calls).toHaveLength(1);
      expect(out.reused).toBe(0);
      expect(out.findings).toHaveLength(1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("verifier memo never reads unsafe finding paths", async () => {
    const repo = await repoWithSource("x");
    try {
      const unsafe = [
        finding({ file: "../outside.ts" }),
        finding({ file: "..\\outside.ts" }),
        finding({ file: "/tmp/outside.ts" }),
        finding({ file: "C:outside.ts" }),
        finding({ file: "\\\\server\\share\\x.ts" }),
        finding({ file: "~/x.ts" }),
      ];
      const memo = new MemoryMemo();
      const runner = new FakeRunner([
        verdicts(unsafe.slice(0, 5), "real"),
        verdicts(unsafe.slice(5), "real"),
      ]);
      const out = await verifyWithMemo(repo, unsafe, runner, memo);
      expect(runner.calls).toHaveLength(2);
      expect(out.reused).toBe(0);
      expect(memo.lookups).toBe(0);
      expect(memo.items).toHaveLength(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("verifier memo stores successful explicit verdicts and never failures", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const item = finding({});
      const memo = new MemoryMemo();
      await verifyWithMemo(repo, [item], new FakeRunner([verdicts([item], "real")]), memo);
      expect(memo.items).toHaveLength(1);
      const reused = await verifyWithMemo(repo, [item], new FakeRunner([new Error("boom")]), memo);
      expect(reused.reused).toBe(1);
      expect(reused.findings).toHaveLength(1);
      const before = memo.items.length;
      await verifyWithMemo(
        repo,
        [finding({ id: "miss", line: 2 })],
        new FakeRunner([new Error("boom")]),
        memo,
      );
      expect(memo.items).toHaveLength(before);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("memo keys current canonical input and skips relocated live verdict storage", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const item = finding({ file: "a.ts", line: 1 });
      const memo = new MemoryMemo();
      const out = await verifyWithMemo(
        repo,
        [item],
        new FakeRunner([JSON.stringify([{ id: item.id, verdict: "real", line: 2, reason: "relocated" }])]),
        memo,
        true,
      );
      expect(out.dispositions?.[item.id]).toMatchObject({ line: 2, reason: "relocated" });
      expect(memo.items).toEqual([]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("verifier memo fingerprint matches final filter contract", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ rule_id: "r1" });
      const memo = new MemoryMemo();
      await verifyWithMemo(repo, [item], new FakeRunner([verdicts([item], "real")]), memo);
      expect(memo.items[0]?.fingerprint).toBe(
        findingFingerprint({ repo: "owner/name", file: "a.ts", rule_id: "r1", kind: "bug", lineText: "x" }),
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("drops invalid verifier locations and rejects terminal memo entries", async () => {
    const repo = await repoWithSource("x\r\ny\r\n");
    try {
      const exact = finding({ file: "a.ts", line: 1, end_line: 2 });
      const outsideDiff = finding({ file: "a.ts", line: 2 });
      const valid = await runVerifyStage(
        reviewInput(repo),
        [exact, outsideDiff],
        new FakeRunner([JSON.stringify([v(exact, "real", 1), v(outsideDiff, "real", 2)])]),
        "m",
        {},
        { captureDispositions: true },
      );
      expect(valid.findings).toHaveLength(2);

      for (const severity of ["critical", "high", "medium", "low"] as const) {
        const line = finding({ file: "a.ts", severity });
        const range = finding({ file: "a.ts", severity, end_line: 2 });
        const out = await runVerifyStage(
          reviewInput(repo),
          [line, range],
          new FakeRunner([JSON.stringify([v(line, "real", 3), v(range, "real", 2)])]),
          "m",
          {},
          { captureDispositions: true },
        );
        expect(out.findings).toEqual([]);
        expect(out.complete).toBe(true);
        expect(out.failures).toEqual([]);
        expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
        expect(out.dispositions).toMatchObject({
          [line.id]: { kind: "invalid", reason: "invalid verifier location: line beyond EOF" },
          [range.id]: { kind: "invalid", reason: "invalid verifier location: end_line beyond EOF" },
        });
      }

      const missing = finding({ file: "missing.ts" });
      const missingOut = await runVerifyStage(
        reviewInput(repo),
        [missing],
        new FakeRunner([verdicts([missing], "real")]),
        "m",
        {},
        { captureDispositions: true },
      );
      expect(missingOut.findings).toEqual([]);
      expect(missingOut.complete).toBe(true);
      expect(missingOut.failures).toEqual([]);
      expect(missingOut.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
      expect(missingOut.dispositions?.[missing.id]).toMatchObject({
        kind: "invalid",
        reason: "invalid verifier location: missing file",
        cache_eligible: false,
      });

      const memo = new MemoryMemo();
      const cached = finding({ file: "a.ts", end_line: 1 });
      memo.store(entry(repo, cached, "real"));
      const relocated = { ...cached, end_line: 3 };
      const cachedInvalid = await verifyWithMemo(
        repo,
        [relocated],
        new FakeRunner([new Error("runner called")]),
        memo,
        true,
      );
      expect(cachedInvalid.findings).toEqual([]);
      expect(cachedInvalid.reused).toBe(0);
      expect(cachedInvalid.dispositions?.[cached.id]).toMatchObject({
        source: "memo",
        kind: "invalid",
        reason: "invalid verifier location: end_line beyond EOF",
        cache_eligible: false,
      });
      expect(cachedInvalid.complete).toBe(true);
      expect(cachedInvalid.failures).toEqual([]);
      expect(cachedInvalid.task_counts).toEqual({ planned: 0, completed: 0, successful: 0, failed: 0 });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("isolates EOF-invalid candidates from valid memo writes", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const eof = finding({ file: "a.ts", line: 1 });
      const valid = finding({ file: "a.ts", line: 2 });
      const memo = new MemoryMemo();
      const out = await verifyWithMemo(
        repo,
        [eof, valid],
        new FakeRunner([JSON.stringify([v(eof, "real", 3), v(valid, "real", 2)])]),
        memo,
        true,
      );
      expect(out.findings).toEqual([
        {
          ...valid,
          fingerprint: entry(repo, valid, "real").fingerprint,
          verdict: "real",
          verifier_reason: "ok",
        },
      ]);
      expect(out.dispositions).toMatchObject({
        [eof.id]: {
          source: "runner",
          kind: "invalid",
          reason: "invalid verifier location: line beyond EOF",
          cache_eligible: false,
        },
        [valid.id]: { source: "runner", kind: "real", verdict: "real", cache_eligible: true },
      });
      expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
      expect(out.complete).toBe(true);
      expect(out.failures).toEqual([]);
      expect(memo.items).toHaveLength(1);
      expect(memo.items[0]?.fingerprint).toBe(entry(repo, valid, "real").fingerprint);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  for (const verdict of ["real", "false", "unsure"] as const) {
    test(`resolves missing and deleted-path candidates as invalid drops for ${verdict}`, async () => {
      const repo = await repoWithSource("x");
      try {
        await writeFile(join(repo, "deleted.ts"), "old source");
        await rm(join(repo, "deleted.ts"));
        const missing = finding({ file: "missing.ts" });
        const deleted = finding({ file: "deleted.ts" });
        const valid = finding({ file: "a.ts" });
        const memo = new MemoryMemo();
        const runner = new FakeRunner([
          JSON.stringify([v(missing, verdict), v(deleted, verdict), v(valid, "real")]),
        ]);
        const out = await verifyWithMemo(repo, [missing, deleted, valid], runner, memo, true);
        expect(out.findings.map((item) => item.id)).toEqual([valid.id]);
        expect(out.complete).toBe(true);
        expect(out.failures).toEqual([]);
        expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
        expect(out.attempts).toBe(1);
        expect(out.tokens_est).toBe(2);
        expect(out.steps).toBe(3);
        expect(runner.calls).toHaveLength(1);
        for (const item of [missing, deleted]) {
          expect(out.dispositions?.[item.id]).toEqual({
            source: "runner",
            kind: "invalid",
            reason: "invalid verifier location: missing file",
            successful: true,
            cache_eligible: false,
          });
        }
        expect(memo.items).toHaveLength(1);
        expect(memo.items[0]?.fingerprint).toBe(entry(repo, valid, "real").fingerprint);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  }

  test("missing source does not hide runner, timeout, missing-verdict or malformed-output failures", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ file: "missing.ts" });
      const usage = { input: 7, cache_read: 2, cache_write: 0, output: 3, reasoning: 0, turns: 1 };
      for (const error of [
        new RunFailure("runner failed", { usage, steps: 4, cached_input_tokens: 2 }),
        new RunFailure("verifier timed out", { usage, steps: 4, cached_input_tokens: 2, timed_out: true }),
      ]) {
        const out = await runVerifyStage(
          reviewInput(repo),
          [item],
          new FakeRunner([error]),
          "m",
          {},
          { captureDispositions: true },
        );
        expect(out.complete).toBe(false);
        expect(out.findings).toEqual([item]);
        expect(out.failures).toEqual([{ ids: [item.id], message: error.message }]);
        expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
        expect(out.attempts).toBe(1);
        expect(out.usage).toEqual(usage);
        expect(out.steps).toBe(4);
        expect(out.cached_input_tokens).toBe(2);
        expect(out.usageComplete).toBe(false);
        expect(out.dispositions?.[item.id]).toMatchObject({
          source: "fail-open",
          kind: "failure",
          successful: false,
          cache_eligible: false,
        });
      }
      for (const text of ["[]", "not JSON", JSON.stringify([{ ...v(item), line: 0 }])]) {
        const runner = new FakeRunner([text, text]);
        const out = await runVerifyStage(
          reviewInput(repo),
          [item],
          runner,
          "m",
          {},
          { captureDispositions: true },
        );
        expect(out.complete).toBe(false);
        expect(out.findings).toEqual([item]);
        expect(out.failures).toHaveLength(1);
        expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
        expect(out.attempts).toBe(2);
        expect(out.tokens_est).toBe(4);
        expect(out.steps).toBe(6);
        expect(runner.calls).toHaveLength(2);
        expect(out.dispositions?.[item.id]).toMatchObject({
          source: "fail-open",
          successful: false,
          cache_eligible: false,
        });
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("fails open when verifier source read fails", async () => {
    const repo = await repoWithSource("x");
    try {
      await mkdir(join(repo, "directory"));
      const item = finding({ file: "directory" });
      const missing = finding({ file: "missing.ts" });
      const out = await runVerifyStage(
        reviewInput(repo),
        [item, missing],
        new FakeRunner([verdicts([item, missing], "real")]),
        "m",
        {},
        { captureDispositions: true },
      );
      expect(out.findings).toEqual([item]);
      expect(out.dispositions?.[item.id]).toMatchObject({
        source: "runner",
        kind: "failure",
        cache_eligible: false,
      });
      expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
      expect(out.complete).toBe(false);
      expect(out.failures).toEqual([{ ids: [item.id], message: "verifier source read failed: not a file" }]);
      expect(out.dispositions?.[missing.id]).toMatchObject({ kind: "invalid", cache_eligible: false });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("counts runner and memo EOF-invalid dispositions only", () => {
    expect(invalidVerifierLocationCounts(undefined)).toBeUndefined();
    expect(
      invalidVerifierLocationCounts({
        runner: {
          source: "runner",
          kind: "invalid",
          reason: "invalid verifier location: line beyond EOF",
          successful: false,
          cache_eligible: false,
        },
        memo: {
          source: "memo",
          kind: "invalid",
          reason: "invalid verifier location: end_line beyond EOF",
          successful: false,
          cache_eligible: false,
        },
        missing: {
          source: "runner",
          kind: "invalid",
          reason: "invalid verifier location: missing file",
          successful: false,
          cache_eligible: false,
        },
        unrelated: { source: "runner", kind: "invalid", successful: false, cache_eligible: false },
      }),
    ).toEqual({ line_beyond_eof: 1, end_line_beyond_eof: 1 });
  });

  test("assesses verdicts without mutating input and preserves apply parity", () => {
    for (const severity of ["critical", "high", "medium", "low"] as const) {
      for (const verdict of ["real", "false", "unsure"] as const) {
        const original = finding({ severity, line: 10, end_line: 12 });
        const assessed = assessVerdict(original, { id: original.id, verdict, line: 20, reason: "why" });
        expect(assessed.finding).toMatchObject({ line: 20, end_line: 22, verdict, verifier_reason: "why" });
        expect(assessed.finding.severity).toBe(
          verdict === "unsure" && (severity === "medium" || severity === "low") ? "low" : severity,
        );
        expect(assessed.retained).toBe(verdict !== "false");
        expect(applyVerdict(original, { id: original.id, verdict, line: 20, reason: "why" })).toEqual(
          assessed.retained ? [assessed.finding] : [],
        );
        expect(original).toMatchObject({ line: 10, end_line: 12, verdict: "n/a" });
      }
    }
  });

  test("assesses single-line and undefined verdicts", () => {
    const original = finding({ line: 10 });
    expect(assessVerdict(original, { id: original.id, verdict: "false", line: 20, reason: "why" })).toEqual({
      finding: { ...original, line: 20, verdict: "false", verifier_reason: "why" },
      retained: false,
    });
    expect(assessVerdict(original, undefined)).toEqual({ finding: original, retained: false });
    expect(applyVerdict(original, undefined)).toEqual([]);
  });
});

describe("verification documentation receipts", () => {
  test("does not memo repository-only verifier reasons outside the inventory contract", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ file: "a.ts" });
      const memo = new MemoryMemo();
      const documentation = repositoryDocumentation([item]);
      const out = await runVerifyStage(
        reviewInput(repo),
        [item],
        new FakeRunner([
          JSON.stringify([
            {
              ...v(item),
              reason: "Library API requires a different call.",
              documentation: documentationVerdict(documentation, item),
            },
          ]),
          "[]",
        ]),
        "openai/verifier",
        {},
        {
          memo: { repo: "owner/name", model: "openai/verifier", memo },
          documentation,
          captureDispositions: true,
        },
      );
      expect(out.dispositions?.[item.id]).toMatchObject({ source: "fail-open", cache_eligible: false });
      expect(out.documentation).toBeUndefined();
      expect(memo.items).toEqual([]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("requires typed repository provenance when documentation is present", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ file: "a.ts" });
      const documentation = repositoryDocumentation([item]);
      const response = (provenance: object) =>
        JSON.stringify([
          { ...v(item), documentation: documentationVerdict(documentation, item), ...provenance },
        ]);
      const valid = await runVerifyStage(
        reviewInput(repo),
        [item],
        new FakeRunner([response(documentationProvenance(documentation, item))]),
        "m",
        {},
        { documentation },
      );
      expect(valid.findings).toHaveLength(1);
      const missing = await runVerifyStage(
        reviewInput(repo),
        [item],
        new FakeRunner([response({})]),
        "m",
        {},
        { documentation },
      );
      expect(missing.findings).toEqual([item]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("rejects verifier-added and unknown documentation claim references", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ file: "a.ts" });
      const documentation = externalDocumentation(item);
      const valid = externalVerdict(documentation, item);
      for (const response of [
        { ...valid, evidence_claims: ["verifier-added"] },
        {
          ...valid,
          documentation: {
            ...valid.documentation,
            claims: [
              ...valid.documentation.claims,
              {
                claim_id: "verifier-added",
                disposition: "affirmative",
                evidence_id: "evidence-1",
                excerpt: "excerpt",
              },
            ],
          },
        },
      ]) {
        const out = await runVerifyStage(
          reviewInput(repo),
          [item],
          new FakeRunner([JSON.stringify([response])]),
          "m",
          {},
          { documentation },
        );
        expect(out.findings).toEqual([item]);
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("accepts complete external documentation provenance", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ file: "a.ts" });
      const documentation = externalDocumentation(item);
      const runner = new FakeRunner([JSON.stringify([externalVerdict(documentation, item)])]);
      const out = await runVerifyStage(reviewInput(repo), [item], runner, "m", {}, { documentation });
      expect(out.findings).toHaveLength(1);
      expect(runner.calls[0]?.prompt).toContain('"evidence_id": "evidence-1"');
      expect(runner.calls[0]?.prompt).toContain('"excerpt": "excerpt"');
      expect(runner.calls[0]?.prompt).toContain('"claim_id": "claim-1"');
      expect(out.documentation?.assessments).toMatchObject([
        { claim_id: "claim-1", disposition: "affirmative" },
      ]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("keeps raw documentation occurrences while updating the canonical receipt", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const canonical = finding({ file: "a.ts", line: 1 });
      const raw = finding({ file: "a.ts", line: 1, body: "raw observation" });
      const base = repositoryDocumentation([canonical]);
      const [record] = base.candidates;
      if (!record) throw Error("missing test documentation record");
      const documentation = {
        ...base,
        candidates: [{ ...record, occurrences: [{ task_id: "raw-task", finding: raw }] }],
      };
      const rawGroupId = inventoryGroupId(raw);
      const out = await runVerifyStage(
        reviewInput(repo),
        [canonical],
        new FakeRunner([
          JSON.stringify([
            {
              ...v(canonical, "real", 2),
              reason: "canonical verification reason",
              ...documentationProvenance(documentation, canonical),
              documentation: documentationVerdict(documentation, canonical),
            },
          ]),
        ]),
        "m",
        {},
        { documentation },
      );
      const candidate = out.documentation?.candidates[0];
      const occurrence = candidate?.occurrences[0];
      if (!candidate || !occurrence) throw Error("missing updated documentation candidate");
      expect(candidate.group_id).toBe(record.group_id);
      expect(candidate.finding).toMatchObject({ line: 2, verifier_reason: "canonical verification reason" });
      expect(candidate.digest).toBe(documentationCandidateDigest(candidate.finding));
      expect(candidate.receipt_digest).toBe(documentationReceiptDigest(candidate.finding));
      expect(inventoryGroupId(occurrence.finding)).toBe(rawGroupId);
      expect(occurrence.finding).toEqual(raw);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("keeps canonical winner and raw occurrences across distinct documentation groups", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const canonical = finding({ file: "a.ts", line: 1, body: "canonical winner" });
      const repository = repositoryDocumentation([canonical]);
      const external = externalDocumentation(canonical);
      const repositoryRecord = repository.candidates[0];
      const externalRecord = external.candidates[0];
      const externalClaim = external.claims[0];
      if (!repositoryRecord || !externalRecord || !externalClaim)
        throw Error("missing test documentation records");
      const rawRepository = { ...canonical, body: "repository raw prose" };
      const rawExternal = { ...canonical, body: "external raw prose" };
      const externalCandidate = { ...externalClaim, candidate_id: "external-candidate" };
      const documentation = {
        ...repository,
        candidates: [
          { ...repositoryRecord, occurrences: [{ task_id: "repository-raw", finding: rawRepository }] },
          {
            ...externalRecord,
            candidate_id: "external-candidate",
            group_id: "external-group",
            claims: [externalCandidate],
            occurrences: [{ task_id: "external-raw", finding: rawExternal }],
          },
        ],
        claims: [externalCandidate],
      };
      const out = await runVerifyStage(
        reviewInput(repo),
        [canonical],
        new FakeRunner([
          JSON.stringify([
            {
              ...v(canonical, "real", 2),
              documentation: [
                {
                  candidate_id: repositoryRecord.candidate_id,
                  group_id: repositoryRecord.group_id,
                  reason_source: "repository",
                  evidence_claims: [],
                  claims: [],
                },
                {
                  candidate_id: "external-candidate",
                  group_id: "external-group",
                  reason_source: "documentation",
                  evidence_claims: ["claim-1"],
                  claims: [{ claim_id: "claim-1", disposition: "unknown" }],
                },
              ],
            },
          ]),
        ]),
        "m",
        {},
        { documentation },
      );
      expect(out.findings[0]).toMatchObject({ body: "canonical winner", line: 2 });
      expect(out.documentation?.candidates).toHaveLength(2);
      expect(out.documentation?.candidates.map((item) => item.occurrences[0]?.finding.body)).toEqual([
        "repository raw prose",
        "external raw prose",
      ]);
      expect(out.documentation?.assessments).toMatchObject([
        { candidate_id: "external-candidate", disposition: "unknown" },
      ]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("retries missing documentation with host-owned roster and keeps candidates unassessed on repeat", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const candidateBearing = finding({ file: "a.ts", line: 1 });
      const candidateFree = finding({ file: "a.ts", line: 2 });
      const repository = repositoryDocumentation([candidateBearing]);
      const external = externalDocumentation(candidateBearing);
      const repositoryRecord = repository.candidates[0];
      const externalRecord = external.candidates[0];
      const externalClaim = external.claims[0];
      if (!repositoryRecord || !externalRecord || !externalClaim) throw Error("missing test documentation");
      const secondExternal = {
        ...externalRecord,
        candidate_id: "external-2",
        group_id: "external-group-2",
        claims: [{ ...externalClaim, candidate_id: "external-2", claim_id: "claim-2" }],
      };
      const [secondClaim] = secondExternal.claims;
      if (!secondClaim) throw Error("missing second test documentation claim");
      const documentation = {
        ...repository,
        candidates: [
          repositoryRecord,
          {
            ...externalRecord,
            candidate_id: "external-1",
            group_id: "external-group-1",
            claims: [{ ...externalClaim, candidate_id: "external-1" }],
          },
          secondExternal,
        ],
        claims: [{ ...externalClaim, candidate_id: "external-1" }, secondClaim],
        evidence: external.evidence,
        links: [...external.links, { claim_id: "claim-2", evidence_id: "evidence-1" }],
      };
      const valid = {
        ...v(candidateBearing),
        documentation: [
          {
            candidate_id: repositoryRecord.candidate_id,
            group_id: repositoryRecord.group_id,
            reason_source: "repository",
            evidence_claims: [],
            claims: [],
          },
          {
            candidate_id: "external-1",
            group_id: "external-group-1",
            reason_source: "documentation",
            evidence_claims: ["claim-1"],
            claims: [{ claim_id: "claim-1", disposition: "unknown" }],
          },
          {
            candidate_id: "external-2",
            group_id: "external-group-2",
            reason_source: "documentation",
            evidence_claims: ["claim-2"],
            claims: [{ claim_id: "claim-2", disposition: "unknown" }],
          },
        ],
      };
      const omitted = JSON.stringify([v(candidateBearing), v(candidateFree)]);
      const runner = new FakeRunner([omitted, JSON.stringify([valid, v(candidateFree)])]);
      const out = await runVerifyStage(
        reviewInput(repo),
        [candidateBearing, candidateFree],
        runner,
        "m",
        {},
        { documentation },
      );
      expect(out.complete).toBe(true);
      expect(out.documentation?.candidates).toHaveLength(3);
      expect(runner.calls[1]?.prompt).toContain(
        `${candidateBearing.id}: ${repositoryRecord.candidate_id}/${repositoryRecord.group_id}`,
      );
      expect(runner.calls[1]?.prompt).toContain(
        `${candidateBearing.id}: external-1/external-group-1 claims=claim-1`,
      );
      expect(runner.calls[1]?.prompt).toContain(
        `${candidateBearing.id}: external-2/external-group-2 claims=claim-2`,
      );
      const retryDiagnostic =
        runner.calls[1]?.prompt.match(/required host-owned roster: ([^\n]+)/)?.[1] ?? "";
      expect(retryDiagnostic).not.toContain(candidateFree.id);
      const repeated = await runVerifyStage(
        reviewInput(repo),
        [candidateBearing, candidateFree],
        new FakeRunner([omitted, omitted]),
        "m",
        {},
        { documentation },
      );
      expect(repeated.complete).toBe(false);
      expect(repeated.documentation).toBeUndefined();
      expect(repeated.findings).toEqual([candidateBearing, candidateFree]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("host-owned unknown documentation is omitted or ignored without retry", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ file: "a.ts" });
      const documentation = unknownDocumentation(item);
      const [record] = documentation.candidates;
      if (!record) throw Error("missing test documentation record");
      const omittedRunner = new FakeRunner([JSON.stringify([v(item)])]);
      const omitted = await runVerifyStage(
        reviewInput(repo),
        [item],
        omittedRunner,
        "m",
        {},
        { documentation },
      );
      expect(omittedRunner.calls[0]?.prompt).toContain('"assessment": "host-owned"');
      expect(omittedRunner.calls[0]?.prompt).toContain("omit `classification: unknown` entries");
      expect(omitted.complete).toBe(true);
      expect(omitted.attempts).toBe(1);
      const updatedDocumentation = omitted.documentation;
      if (!updatedDocumentation) throw Error("missing updated documentation");
      expect(updatedDocumentation.candidates).toMatchObject([
        { candidate_id: record.candidate_id, group_id: record.group_id, kind: "unknown", claims: [] },
      ]);
      expect(updatedDocumentation.candidates[0]?.receipt_digest).toBe(
        documentationReceiptDigest(updatedDocumentation.candidates[0]?.finding ?? item),
      );
      expect(qualifyDocumentation({ ...documentation, ...updatedDocumentation }).suppressed).toEqual([
        { candidate_id: record.candidate_id, digest: record.digest, reason: "inventory batch malformed" },
      ]);

      const supplied = await runVerifyStage(
        reviewInput(repo),
        [item],
        new FakeRunner([
          JSON.stringify([
            {
              ...v(item),
              documentation: {
                candidate_id: record.candidate_id,
                group_id: record.group_id,
                reason_source: "repository",
                evidence_claims: ["misleading"],
                claims: [{ claim_id: "misleading", disposition: "affirmative" }],
              },
            },
          ]),
        ]),
        "m",
        {},
        { documentation },
      );
      expect(supplied.attempts).toBe(1);
      expect(supplied.documentation?.candidates[0]).toMatchObject({
        candidate_id: record.candidate_id,
        group_id: record.group_id,
        kind: "unknown",
        claims: [],
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("retries unlisted documentation candidates with a bounded host roster", async () => {
    const repo = await repoWithSource("x");
    try {
      const item = finding({ file: "a.ts" });
      const documentation = unknownDocumentation(item);
      const runner = new FakeRunner([
        JSON.stringify([{ ...v(item), documentation: { candidate_id: "foreign", group_id: "foreign" } }]),
        JSON.stringify([v(item)]),
      ]);
      const out = await runVerifyStage(reviewInput(repo), [item], runner, "m", {}, { documentation });
      expect(out.complete).toBe(true);
      expect(runner.calls).toHaveLength(2);
      expect(runner.calls[1]?.prompt).toContain("unlisted documentation candidate");
      expect(runner.calls[1]?.prompt).toContain("required host-owned roster");
      expect(runner.calls[1]?.prompt).toContain("host-owned");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("preserves repository-only siblings when an external group is unsupported", async () => {
    const repo = await repoWithSource("x\ny\nz\na\nb");
    try {
      const findings = Array.from({ length: 5 }, (_, index) => finding({ file: "a.ts", line: index + 1 }));
      const base = repositoryDocumentation(findings);
      const externalFinding = findings[2];
      if (!externalFinding) throw Error("missing external test finding");
      const external = externalDocumentation(externalFinding);
      const externalRecord = external.candidates[0];
      const externalClaim = external.claims[0];
      if (!externalRecord || !externalClaim) throw Error("missing external test documentation");
      const externalCandidate = { ...externalClaim, candidate_id: "external-candidate" };
      const documentation = {
        ...base,
        candidates: base.candidates.map((record, index) =>
          index === 2
            ? {
                ...externalRecord,
                candidate_id: "external-candidate",
                canonical_finding_id: externalFinding.id,
                finding: externalFinding,
                claims: [externalCandidate],
              }
            : record,
        ),
        claims: [externalCandidate],
        evidence: external.evidence,
        links: external.links,
      };
      const response = findings.map((item, index) => ({
        ...v(item),
        ...(index === 2
          ? {
              documentation: [
                {
                  candidate_id: "external-candidate",
                  group_id: externalRecord.group_id,
                  reason_source: "documentation",
                  evidence_claims: [externalCandidate.claim_id],
                  claims: [{ claim_id: externalCandidate.claim_id, disposition: "unknown" }],
                },
              ],
            }
          : {
              ...documentationProvenance(documentation, item),
              documentation: documentationVerdict(documentation, item),
            }),
      }));
      const out = await runVerifyStage(
        reviewInput(repo),
        findings,
        new FakeRunner([JSON.stringify(response)]),
        "m",
        {},
        { documentation },
      );
      expect(out.findings.map((item) => item.id)).toEqual(findings.map((item) => item.id));
      expect(out.documentation?.assessments).toMatchObject([
        { candidate_id: "external-candidate", disposition: "unknown" },
      ]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("replays true and false repository-only memo documentation updates", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const real = finding({ file: "a.ts", line: 1 });
      const rejected = finding({ file: "a.ts", line: 2 });
      const items = [real, rejected];
      const documentation = repositoryDocumentation(items);
      const memo = new MemoryMemo();
      const response = JSON.stringify([
        {
          ...v(real, "real"),
          ...documentationProvenance(documentation, real),
          documentation: documentationVerdict(documentation, real),
        },
        {
          ...v(rejected, "false"),
          ...documentationProvenance(documentation, rejected),
          documentation: documentationVerdict(documentation, rejected),
        },
      ]);
      await runVerifyStage(
        reviewInput(repo),
        items,
        new FakeRunner([response]),
        "openai/verifier",
        {},
        {
          memo: { repo: "owner/name", model: "openai/verifier", memo },
          documentation,
        },
      );
      const runner = new FakeRunner([new Error("runner called")]);
      const out = await runVerifyStage(
        reviewInput(repo),
        items,
        runner,
        "openai/verifier",
        {},
        {
          memo: { repo: "owner/name", model: "openai/verifier", memo },
          documentation,
          captureDispositions: true,
        },
      );
      expect(runner.calls).toHaveLength(0);
      expect(out.findings.map((item) => item.id)).toEqual([real.id]);
      expect(out.documentation?.assessments).toEqual([]);
      expect(out.documentation?.candidates.map((item) => [item.finding.id, item.finding.verdict])).toEqual([
        [real.id, "real"],
        [rejected.id, "false"],
      ]);
      expect(out.documentation?.candidates.map((item) => item.receipt_digest)).toEqual(
        out.documentation?.candidates.map((item) => documentationReceiptDigest(item.finding)),
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("merges memo and runner repository-only documentation updates", async () => {
    const repo = await repoWithSource("x\ny");
    try {
      const cached = finding({ file: "a.ts", line: 1 });
      const fresh = finding({ file: "a.ts", line: 2 });
      const documentation = repositoryDocumentation([cached, fresh]);
      const memo = new MemoryMemo();
      await runVerifyStage(
        reviewInput(repo),
        [cached],
        new FakeRunner([
          JSON.stringify([
            {
              ...v(cached, "false"),
              ...documentationProvenance(documentation, cached),
              documentation: documentationVerdict(documentation, cached),
            },
          ]),
        ]),
        "openai/verifier",
        {},
        { memo: { repo: "owner/name", model: "openai/verifier", memo }, documentation },
      );
      const runner = new FakeRunner([
        JSON.stringify([
          {
            ...v(fresh, "real"),
            ...documentationProvenance(documentation, fresh),
            documentation: documentationVerdict(documentation, fresh),
          },
        ]),
      ]);
      const out = await runVerifyStage(
        reviewInput(repo),
        [cached, fresh],
        runner,
        "openai/verifier",
        {},
        {
          memo: { repo: "owner/name", model: "openai/verifier", memo },
          documentation,
        },
      );
      expect(runner.calls).toHaveLength(1);
      expect(out.documentation?.candidates.map((item) => item.finding.id)).toEqual([cached.id, fresh.id]);
      expect(out.documentation?.candidates.map((item) => item.finding.verdict)).toEqual(["false", "real"]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("combines only current batch receipt updates", async () => {
    const repo = await repoWithSource("x\ny\nz\na\nb\nc");
    try {
      const items = Array.from({ length: 6 }, (_, index) =>
        finding({ file: "a.ts", line: index + 1, title: `T-${index}` }),
      );
      const documentation = repositoryDocumentation(items);
      const response = (batch: Finding[]) =>
        JSON.stringify(
          batch.map((item) => ({
            ...v(item),
            reason: "Repository evidence verified.",
            ...documentationProvenance(documentation, item),
            documentation: documentationVerdict(documentation, item),
          })),
        );
      const out = await runVerifyStage(
        reviewInput(repo),
        items,
        new FakeRunner([response(items.slice(0, 5)), response(items.slice(5))]),
        "m",
        {},
        { documentation },
      );
      expect(out.documentation).toBeDefined();
      if (!out.documentation) throw Error("missing documentation");
      const candidates = out.documentation.candidates;
      expect(candidates).toHaveLength(6);
      expect(new Set(candidates.map((item) => item.receipt_digest)).size).toBe(6);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("fails closed on conflicting duplicate documentation updates", async () => {
    const repo = await repoWithSource("x\ny\nz\na\nb\nc");
    try {
      const items = Array.from({ length: 6 }, (_, index) =>
        finding({ file: "a.ts", line: index + 1, title: `T-${index}` }),
      );
      const documentation = repositoryDocumentation(items, "shared");
      const response = (batch: Finding[]) =>
        JSON.stringify(
          batch.map((item) => ({
            ...v(item),
            reason: "Repository evidence verified.",
            ...documentationProvenance(documentation, item),
            documentation: documentationVerdict(documentation, item),
          })),
        );
      await expect(
        runVerifyStage(
          reviewInput(repo),
          items,
          new FakeRunner([response(items.slice(0, 5)), response(items.slice(5))]),
          "m",
          {},
          { documentation },
        ),
      ).rejects.toThrow("conflicting documentation candidate update");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

class DeferredRunner implements Runner {
  readonly name = "deferred";
  calls: RunOptions[] = [];
  active = 0;
  peak = 0;
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    await Promise.resolve();
    this.active--;
    const ids = [...opts.prompt.matchAll(/\"id\": \"([^\"]+)/g)].map((match) => match[1]);
    return {
      text: JSON.stringify(ids.map((id) => ({ id, verdict: "real", line: 1, reason: "ok" }))),
      tokens_est: 1,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function finding(overrides: Partial<Finding>): Finding {
  return {
    id: randomUUID(),
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "test/verify.test.ts",
    line: 1,
    title: "T",
    body: "B".repeat(1000),
    suggestion: "S".repeat(1000),
    confidence: 0.9,
    verdict: "n/a",
    ...overrides,
  };
}
function v(finding: Finding, verdict = "real", line = finding.line) {
  return { id: finding.id, verdict, line, reason: "ok" };
}
function verdicts(findings: Finding[], verdict: "real" | "false" | "unsure") {
  return JSON.stringify(findings.map((finding) => v(finding, verdict)));
}
function fence(text: string) {
  return `\`\`\`json\n${text}\n\`\`\``;
}

function learning(overrides: Partial<Learning> = {}): Learning {
  return {
    id: "L-1",
    kind: "exception",
    scope: "path",
    pattern: "**/*",
    statement: "accepted",
    source: { pr: 1, thread: "t", author: "a" },
    hits: 0,
    last_hit: null,
    created: "2026-09-03",
    ...overrides,
  };
}

class MemoryMemo {
  items: VerdictMemoEntry[];
  lookups = 0;
  constructor(items: VerdictMemoEntry[] = []) {
    this.items = [...items];
  }
  lookup(key: Pick<VerdictMemoEntry, "repo" | "fingerprint" | "head_line_text_hash" | "model">) {
    this.lookups++;
    return (
      this.items.find(
        (item) =>
          item.repo === key.repo &&
          item.fingerprint === key.fingerprint &&
          item.head_line_text_hash === key.head_line_text_hash &&
          item.model === key.model,
      ) ?? null
    );
  }
  store(item: VerdictMemoEntry) {
    this.items = this.items.filter(
      (old) =>
        old.repo !== item.repo ||
        old.fingerprint !== item.fingerprint ||
        old.head_line_text_hash !== item.head_line_text_hash ||
        old.model !== item.model,
    );
    this.items.push(item);
  }
}
function entry(
  _cwd: string,
  item: Finding,
  verdict: "real" | "false" | "unsure",
  overrides: Partial<VerdictMemoEntry> = {},
): VerdictMemoEntry {
  const lineText = item.line === 2 ? "y" : "x";
  return {
    repo: "owner/name",
    fingerprint: findingFingerprint({
      repo: "owner/name",
      file: "a.ts",
      ...(item.rule_id ? { rule_id: item.rule_id } : {}),
      kind: item.kind,
      lineText,
    }),
    head_line_text_hash: createHash("sha256").update(lineText).digest("hex"),
    verdict,
    reason: "ok",
    model: "openai/verifier",
    verified_at: new Date(0).toISOString(),
    ...overrides,
  };
}
async function repoWithSource(text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-verify-"));
  await writeFile(join(dir, "a.ts"), text);
  return dir;
}
function reviewInput(cwd: string): ReviewInput {
  return { ...input, repo: cwd, cwd };
}
async function verifyWithMemo(
  cwd: string,
  findings: Finding[],
  runner: Runner,
  memo: MemoryMemo,
  captureDispositions = false,
) {
  return runVerifyStage(
    reviewInput(cwd),
    findings.map((finding) =>
      finding.file === "test/verify.test.ts" ? { ...finding, file: "a.ts" } : finding,
    ),
    runner,
    "openai/verifier",
    {},
    {
      memo: { repo: "owner/name", model: "openai/verifier", memo },
      captureDispositions,
    },
  );
}

function repositoryDocumentation(
  items: readonly Finding[],
  candidateId?: string,
): DocumentationInventoryResult {
  const candidates = items.map((finding, index) => ({
    candidate_id: candidateId ?? `candidate-${index}`,
    group_id: `group-${index}`,
    digest: `digest-${index}`,
    receipt_digest: undefined,
    canonical_finding_id: finding.id,
    finding,
    occurrences: [{ task_id: `task-${index}`, finding }],
    task_ids: [`task-${index}`],
    kind: "repository_only" as const,
    claims: [],
    complete: true,
  }));
  return {
    candidates,
    claims: [],
    evidence: [],
    links: [],
    assessments: [],
    conflicting_evidence_ids: [],
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    tokens_est: 0,
    usageComplete: true,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
    complete: true,
    suppression_reasons: [],
  };
}

function unknownDocumentation(finding: Finding): DocumentationInventoryResult {
  const base = repositoryDocumentation([finding]);
  return {
    ...base,
    candidates: base.candidates.map((record) => ({
      ...record,
      group_id: inventoryGroupId(finding),
      digest: documentationCandidateDigest(finding),
      receipt_digest: documentationReceiptDigest(finding),
      occurrences: [{ task_id: "task-0", raw_id: finding.id, canonical_finding_id: finding.id, finding }],
      kind: "unknown" as const,
      complete: false,
      suppression_reason: "inventory batch malformed",
    })),
    complete: false,
    suppression_reasons: ["inventory batch malformed"],
  };
}

function documentationVerdict(documentation: DocumentationInventoryResult, finding: Finding) {
  const record = documentation.candidates.find((item) => item.canonical_finding_id === finding.id);
  if (!record) throw Error("missing test documentation record");
  return { candidate_id: record.candidate_id, group_id: record.group_id, claims: [] };
}

function documentationProvenance(documentation: DocumentationInventoryResult, finding: Finding) {
  const record = documentation.candidates.find((item) => item.canonical_finding_id === finding.id);
  if (!record) throw Error("missing test documentation record");
  return {
    reason_source: record.kind === "repository_only" ? ("repository" as const) : ("documentation" as const),
    evidence_claims: record.claims.map((claim) => claim.claim_id),
  };
}

function externalDocumentation(finding: Finding): DocumentationInventoryResult {
  const base = repositoryDocumentation([finding]);
  const [record] = base.candidates;
  if (!record) throw Error("missing test documentation record");
  const claim = {
    candidate_id: record.candidate_id,
    claim_id: "claim-1",
    assertion: "assertion",
    span: {
      field: "body" as const,
      start: 0,
      end: 1,
      assertion: "a",
      library: "pkg",
      api: "api",
      version: "1.0.0",
    },
    package: undefined,
    retrieval: { outcome: "ok" as const, reason: "retrieved" },
    resolved_version: "1.0.0",
  };
  return {
    ...base,
    candidates: [{ ...record, kind: "external", claims: [claim] }],
    claims: [claim],
    evidence: [
      {
        evidence_id: "evidence-1",
        source_id: "source-1",
        library_id: "library-1",
        version: "1.0.0",
        excerpt: "excerpt",
        content_sha256: "hash",
        retrieved_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    links: [{ claim_id: "claim-1", evidence_id: "evidence-1" }],
  };
}

function externalVerdict(documentation: DocumentationInventoryResult, finding: Finding) {
  return {
    ...v(finding),
    ...documentationProvenance(documentation, finding),
    documentation: {
      ...documentationVerdict(documentation, finding),
      claims: [
        { claim_id: "claim-1", disposition: "affirmative", evidence_id: "evidence-1", excerpt: "excerpt" },
      ],
    },
  };
}

test("verify prefilter drops only calibrated low/medium misses and keeps state bounded to its hunk", async () => {
  const calls: Record<string, unknown>[] = [];
  const used: string[] = [];
  const decision = {
    ask: async (_question: string, _subject: string, state: Record<string, unknown>) => {
      calls.push(state);
      return { answer: { p_true: 0.03 }, mode: "active", rowId: `row-${calls.length}` };
    },
    dropBelow: () => 0.03,
    markUsed: (id: string) => used.push(id),
    label: () => {},
  } as unknown as DecisionCoordinator;
  const low = finding({ severity: "low", line: 2, body: "b".repeat(500) });
  const medium = finding({ severity: "medium", line: 2 });
  const high = finding({ severity: "high", line: 2 });
  const runner = new FakeRunner([verdicts([high], "real")]);
  const prefilterInput: ReviewInput = {
    ...input,
    hunks: [
      {
        file: "test/verify.test.ts",
        new_start: 1,
        text: "@@ -1,2 +1,2 @@\n+++i;\n+x",
        new_lines: 2,
        added_lines: [1, 2],
      },
    ],
  };
  const out = await runVerifyStage(
    prefilterInput,
    [low, medium, high],
    runner,
    "m",
    {},
    {
      decision,
      captureDispositions: true,
    },
  );
  expect(runner.calls).toHaveLength(1);
  expect(out.findings).toEqual([expect.objectContaining({ id: high.id, verdict: "real" })]);
  expect(out.dispositions?.[low.id]).toMatchObject({
    source: "decision",
    verdict: "false",
    reason: "decision model",
    cache_eligible: false,
  });
  expect(used).toEqual(["row-1", "row-2"]);
  expect(calls).toHaveLength(3);
  expect(calls[0]).toMatchObject({ body: "b".repeat(400), hunk_lines: ["++i;", "x"] });
});

test("canonical open posted fingerprints skip decision and verifier calls", async () => {
  const repo = await repoWithSource("x\ny");
  try {
    const memoHit = finding({ file: "a.ts", line: 1 });
    const posted = finding({ file: "a.ts", line: 1, rule_id: "posted" });
    const postedFingerprint = entry(repo, posted, "real").fingerprint;
    let decisionCalls = 0;
    const decision = {
      ask: async () => {
        decisionCalls++;
        return { answer: { p_true: 0 }, mode: "active" as const, rowId: "unexpected" };
      },
      dropBelow: () => 1,
      markUsed: () => {},
      label: () => {},
    } as unknown as DecisionCoordinator;
    const runner = new FakeRunner([verdicts([posted], "real")]);
    const out = await runVerifyStage(
      {
        ...reviewInput(repo),
        hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
      },
      [memoHit, posted],
      runner,
      "openai/verifier",
      {},
      {
        memo: {
          repo: "owner/name",
          model: "openai/verifier",
          memo: new MemoryMemo([entry(repo, memoHit, "real")]),
        },
        decision,
        openPostedFingerprints: new Set([postedFingerprint]),
        captureDispositions: true,
      },
    );
    expect(decisionCalls).toBe(0);
    expect(runner.calls).toHaveLength(0);
    expect(out.findings.map((item) => item.id)).toEqual([memoHit.id]);
    expect(out.task_counts).toEqual({ planned: 0, completed: 0, successful: 0, failed: 0 });
    expect(out.reused).toBe(1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("open posted fingerprints suppress source-unavailable misses without a decision coordinator", async () => {
  const repo = await repoWithSource("x");
  try {
    const memoHit = finding({ file: "a.ts", line: 1 });
    const posted = finding({ file: "missing.ts", line: 1, fingerprint: "posted" });
    const runner = new FakeRunner([verdicts([posted], "real")]);
    const out = await runVerifyStage(
      reviewInput(repo),
      [memoHit, posted],
      runner,
      "openai/verifier",
      {},
      {
        memo: {
          repo: "owner/name",
          model: "openai/verifier",
          memo: new MemoryMemo([entry(repo, memoHit, "real")]),
        },
        openPostedFingerprints: new Set(["posted"]),
        captureDispositions: true,
      },
    );
    expect(runner.calls).toHaveLength(0);
    expect(out.task_counts).toEqual({ planned: 0, completed: 0, successful: 0, failed: 0 });
    expect(out.usage).toEqual({ input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 });
    expect(out.findings.map((item) => item.id)).toEqual([memoHit.id]);
    expect(out.reused).toBe(1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("documentation receipt findings bypass decision prefilter and retain verifier validation", async () => {
  const repo = await repoWithSource("x");
  try {
    const findingWithReceipt = finding({ file: "a.ts", line: 1 });
    const documentation = repositoryDocumentation([findingWithReceipt]);
    let decisionCalls = 0;
    const decision = {
      ask: async () => {
        decisionCalls++;
        return { answer: { p_true: 0 }, mode: "active" as const, rowId: "unexpected" };
      },
      dropBelow: () => 1,
      markUsed: () => {},
      label: () => {},
    } as unknown as DecisionCoordinator;
    const out = await runVerifyStage(
      reviewInput(repo),
      [findingWithReceipt],
      new FakeRunner([
        JSON.stringify([
          {
            ...v(findingWithReceipt, "real"),
            ...documentationProvenance(documentation, findingWithReceipt),
            documentation: documentationVerdict(documentation, findingWithReceipt),
          },
        ]),
      ]),
      "m",
      {},
      { decision, documentation, captureDispositions: true },
    );
    expect(decisionCalls).toBe(0);
    expect(out.findings).toEqual([expect.objectContaining({ id: findingWithReceipt.id, verdict: "real" })]);
    expect(out.documentation?.candidates).toHaveLength(1);
    expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("shadow prefilter asks every miss but preserves verifier routing and labels", async () => {
  const repo = await repoWithSource("x\ny");
  try {
    const findings = [
      finding({ file: "a.ts", severity: "low", line: 1 }),
      finding({ file: "a.ts", severity: "medium", line: 1 }),
      finding({ file: "a.ts", severity: "high", line: 1 }),
    ];
    const asked: string[] = [];
    const labels: string[] = [];
    const decision = {
      ask: async (_question: string, subject: string) => {
        asked.push(subject);
        return { answer: null, mode: "shadow" as const, rowId: `row-${subject}` };
      },
      dropBelow: () => 1,
      markUsed: () => {},
      label: (rowId: string, label: string, source: string) => labels.push(`${rowId}:${label}:${source}`),
    } as unknown as DecisionCoordinator;
    const out = await runVerifyStage(
      {
        ...reviewInput(repo),
        hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
      },
      findings,
      new FakeRunner([verdicts(findings, "real")]),
      "m",
      {},
      { decision, captureDispositions: true },
    );
    expect(asked).toHaveLength(findings.length);
    expect(out.findings.map((item) => item.id)).toEqual(findings.map((item) => item.id));
    expect(labels).toHaveLength(findings.length);
    expect(labels.every((label) => label.endsWith(":real:verifier"))).toBe(true);
    expect(out).toMatchObject({ attempts: 1, tokens_est: 2, task_counts: { planned: 1, completed: 1 } });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
