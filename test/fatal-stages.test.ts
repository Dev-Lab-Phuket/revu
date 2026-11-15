import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

for (const scenario of ["initial", "repair", "siblings", "independent", "observer", "nonfatal"] as const) {
  test(`verifier terminal progress and classification: ${scenario}`, async () => {
    const entries = Array.from(
      { length: ["siblings", "independent", "observer"].includes(scenario) ? 6 : 1 },
      (_, index) => finding(index),
    );
    const progress: import("../src/stages/verify.ts").VerifyProgress[] = [];
    let calls = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = runVerifyStage(
      input,
      entries,
      runner(async () => {
        const call = calls++;
        if (scenario === "nonfatal") throw new Error("ordinary failure");
        if (scenario === "repair" && call === 0) return { text: "invalid", tokens_est: 1, usage, steps: 1 };
        if (scenario === "siblings" && call === 1) {
          await Bun.sleep(10);
          return { text: "[]", tokens_est: 1, usage, steps: 1 };
        }
        if (scenario === "independent" || scenario === "observer") {
          if (call === 1) release();
          await barrier;
        }
        const repair = scenario === "repair";
        throw new RunFailure(
          "SECRET account credential",
          { usage, steps: 1, usageComplete: false },
          repair
            ? new CodexTransportError("protocol", undefined, undefined, undefined, undefined, "sse-framing")
            : new CodexTransportError("exhausted", undefined, 429),
          repair ? "policy" : "exhausted",
        );
      }),
      "m",
      {},
      {
        maxParallel: 2,
        onProgress(event) {
          progress.push(event);
          if (scenario === "observer") throw new Error("observer failed");
        },
      },
    );
    if (scenario === "nonfatal") {
      const result = await pending;
      expect(result.failure).toBeUndefined();
      expect(progress).toHaveLength(1);
      expect(progress[0]).toMatchObject({
        failed: true,
        model: "m",
        failure: {
          stage: "verify",
          model: "m",
          task_id: expect.stringMatching(/^[0-9a-f]{64}$/),
          reason_code: "runner_error",
        },
      });
      expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
      return;
    }
    const error = await rejected(pending);
    expect((error as Error).message).toBe("verifier stopped");
    const partial = partialVerify(error);
    const count = scenario === "independent" || scenario === "observer" ? 2 : 1;
    const task_id = createHash("sha256")
      .update(
        JSON.stringify([
          "verify-task-v1",
          "m",
          entries
            .slice(0, 5)
            .map(({ id }) => id)
            .sort(),
        ]),
      )
      .digest("hex");
    expect(task_id).toMatch(/^[0-9a-f]{64}$/);
    expect(partial?.failure).toEqual({
      stage: "verify",
      task_id,
      model: "m",
      reason_code: "runner_error",
      ...(scenario === "repair"
        ? { fatal_code: "policy", transport_code: "protocol", protocol_origin: "sse-framing" }
        : { fatal_code: "exhausted", transport_code: "exhausted", http_status: 429 }),
    });
    expect(progress).toHaveLength(count);
    expect(progress[0]).toMatchObject({
      failed: true,
      task_id,
      model: "m",
      failure: partial?.failure,
      completed: 1,
      total: Math.ceil(entries.length / 5),
      usageComplete: false,
      findings_n: 0,
      attempts: scenario === "repair" ? 2 : 1,
    });
    expect(progress.every((event) => event.failed === true)).toBe(true);
    expect(partial?.task_counts).toEqual({
      planned: Math.ceil(entries.length / 5),
      completed: count,
      successful: 0,
      failed: count,
    });
    expect(partial?.usage.input).toBe(usage.input * (entries.length > 1 || scenario === "repair" ? 2 : 1));
    expect(partial?.attempts).toBe(entries.length > 1 || scenario === "repair" ? 2 : 1);
    expect(partial?.attempt_costs).toHaveLength(partial?.attempts ?? 0);
  });
}

import { CodexTransportError } from "../src/runner/codex-raw-response.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { RunFailure, type Runner, fatalRunCode, safeRunFailure } from "../src/runner/runner.ts";
import { partialDocumentationInventory, runDocumentationInventory } from "../src/stages/documentation.ts";
import { type GateFile, partialGate, runGate } from "../src/stages/gate.ts";
import { partialReview, runConfiguredReviews } from "../src/stages/review.ts";
import { partialVerify, runVerifyStage, verifyTaskId } from "../src/stages/verify.ts";

test("verify task identity is deterministic, order independent and model bound", () => {
  const ids = ["b", "a"];
  expect(verifyTaskId("m", ids)).toBe(
    createHash("sha256")
      .update(JSON.stringify(["verify-task-v1", "m", ["a", "b"]]))
      .digest("hex"),
  );
  expect(verifyTaskId("m", ids)).toBe(verifyTaskId("m", [...ids].reverse()));
  expect(verifyTaskId("m", ids)).not.toBe(verifyTaskId("other", ids));
  expect(ids).toEqual(["b", "a"]);
});

import { runWalkthrough } from "../src/stages/walkthrough.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { Finding, ReviewInput } from "../src/types.ts";
import { codexOptions, measuredUsage, nativeAnswer } from "./runner-contract/codex-fixture.ts";

for (const maxParallel of [1, 4]) {
  test(`serial review preserves the caller signal across sequential samples, parallelism=${maxParallel}`, async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    await runConfiguredReviews(
      input,
      new Map(),
      runner(async (options) => {
        signals.push(options.signal);
        return { text: "[]", tokens_est: 0, usage, steps: 1 };
      }),
      [{ source: "security", model: "m", variant: "medium", required: false }],
      {},
      {
        signal: controller.signal,
        maxParallel,
        profile: {
          samples: { correctness: 1, guidelines: 1, security: 2 },
          chunk_max_files: 10,
          chunk_max_lines: 1000,
          max_tool_reads: 25,
          max_parallel: maxParallel,
        },
        routing: { reviewTests: "full", correctnessTestsModel: "m" },
      },
    );
    expect(signals).toHaveLength(2);
    for (const signal of signals) expect(signal).toBe(controller.signal);
  });
}

for (const [maxParallel, count] of [
  [1, 6],
  [4, 1],
] as const) {
  test(`serial verifier preserves the caller signal, parallelism=${maxParallel}`, async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const entries = Array.from({ length: count }, (_, index) => finding(index));
    let batch = 0;
    await runVerifyStage(
      input,
      entries,
      runner(async (options) => {
        signals.push(options.signal);
        const current = entries.slice(batch * 5, ++batch * 5);
        return {
          text: JSON.stringify(current.map(({ id }) => ({ id, verdict: "false", line: 1, reason: "no" }))),
          tokens_est: 0,
          usage,
          steps: 1,
        };
      }),
      "m",
      {},
      { signal: controller.signal, maxParallel },
    );
    expect(signals).toHaveLength(Math.ceil(count / 5));
    for (const signal of signals) expect(signal).toBe(controller.signal);
  });
}

test("delayed review pack cancellation never copies the fatal origin's accounting", async () => {
  let calls = 0;
  let packs = 0;
  const progress: import("../src/stages/review.ts").ReviewProgress[] = [];
  const error = await rejected(
    runConfiguredReviews(
      input,
      new Map(),
      runner(async () => {
        calls++;
        throw fatal();
      }),
      [
        { source: "correctness", model: "first", variant: "medium", required: false },
        { source: "security", model: "sibling", variant: "medium", required: false },
      ],
      {},
      {
        maxParallel: 2,
        onProgress: (event) => progress.push(event),
        routing: { reviewTests: "full", correctnessTestsModel: "m" },
        assemblePack: async () => {
          if (packs++ === 1) await Bun.sleep(20);
          return "pack";
        },
      },
    ),
  );
  expect(calls).toBe(1);
  expect(fatalRunCode(error)).toBe("exhausted");
  expect(partialReview(error)?.usage).toEqual(usage);
  expect(partialReview(error)?.attempts).toBe(1);
  expect(partialReview(error)?.steps).toBe(1);
  expect(partialReview(error)?.task_counts).toEqual({ planned: 2, completed: 1, successful: 0, failed: 1 });
  expect(progress).toHaveLength(2);
  const sibling = progress.find((event) => event.model === "sibling");
  expect(sibling).toBeDefined();
  expect(sibling?.provenance?.attempts).toBeUndefined();
  expect(sibling?.failure).toBeUndefined();
  expect(progress.find((event) => event.model === "first")?.failure).toMatchObject({
    stage: "review",
    model: "first",
    reason_code: "runner_error",
    fatal_code: "exhausted",
  });
});

for (const required of [false, true]) {
  for (const timedOut of [false, true]) {
    test(`attempted review repair failure retains safe classification required=${required} timeout=${timedOut}`, async () => {
      const progress: import("../src/stages/review.ts").ReviewProgress[] = [];
      let calls = 0;
      const privateMessage = "PRIVATE_REPAIR_PROVIDER_OUTPUT";
      const pending = runConfiguredReviews(
        input,
        new Map(),
        runner(async () => {
          if (++calls === 1) return { text: "invalid", tokens_est: 1, usage, usageComplete: true, steps: 1 };
          throw new RunFailure(privateMessage, {
            usage,
            steps: 2,
            usageComplete: false,
            timed_out: timedOut,
          });
        }),
        [{ source: "correctness", model: "m", variant: "medium", required }],
        {},
        {
          routing: { reviewTests: "full", correctnessTestsModel: "m" },
          assemblePack: async () => "pack",
          onProgress: (event) => progress.push(event),
        },
      );
      const result = required ? partialReview(await rejected(pending)) : await pending;
      expect(calls).toBe(2);
      expect(result?.attempts).toBe(2);
      expect(result?.steps).toBe(3);
      expect(result?.usage.input).toBe(usage.input * 2);
      expect(result?.usageComplete).toBe(false);
      expect(result?.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
      expect(progress).toHaveLength(1);
      expect(progress[0]?.failure).toMatchObject({
        stage: "review",
        model: "m",
        task_id: expect.stringMatching(/^[0-9a-f]{64}$/),
        reason_code: timedOut ? "timeout" : "runner_error",
      });
      expect(progress[0]?.provenance?.attempts).toHaveLength(2);
      if (timedOut) expect(progress[0]?.timed_out).toBe(true);
      expect(JSON.stringify(progress)).not.toContain(privateMessage);
    });
  }
}
test("initial fatal verifier counts the originating terminal task, not a cancellation", async () => {
  const error = await rejected(
    runVerifyStage(
      input,
      [finding()],
      runner(async () => {
        throw fatal();
      }),
      "m",
    ),
  );
  expect(partialVerify(error)?.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
  expect(partialVerify(error)?.usage).toEqual(usage);
  expect(partialVerify(error)?.findings).toEqual([]);
});

for (const stage of ["review", "verify", "documentation", "walkthrough", "gate"] as const) {
  for (const repair of stage === "review" || stage === "verify" ? [false, true] : [false]) {
    test(`real Codex DirectRunner fatal survives ${stage}, repair=${repair}`, async () => {
      let calls = 0;
      const fixture = await codexOptions(async () => {
        if (calls++ === 0 && repair) return nativeAnswer("invalid");
        throw new CodexTransportError("policy", measuredUsage);
      });
      const realRunner = new DirectRunner({
        ...fixture.options,
        registry: loadAgentRegistry(),
        policy: normalizeToolPolicy({ ignore: [] }),
      });
      let pending: Promise<unknown>;
      switch (stage) {
        case "review":
          pending = runConfiguredReviews(
            input,
            new Map(),
            realRunner,
            [{ source: "correctness", model: "openai/gpt", variant: "medium", required: false }],
            {},
            { routing: { reviewTests: "full", correctnessTestsModel: "openai/gpt" } },
          );
          break;
        case "verify":
          pending = runVerifyStage(input, [finding()], realRunner, "openai/gpt");
          break;
        case "walkthrough":
          pending = runWalkthrough(input, realRunner, "openai/gpt", "pack", { timeoutMs: 1000 });
          break;
        case "documentation": {
          const entry = finding();
          pending = runDocumentationInventory({
            cwd: input.cwd,
            approvedPackages: new Set(),
            model: "openai/gpt",
            runner: realRunner,
            contributors: [
              {
                task_id: entry.id,
                raw_id: entry.id,
                canonical_finding_id: entry.id,
                finding: entry,
                canonical_finding: entry,
              },
            ],
          });
          break;
        }
        case "gate":
          pending = runGate({
            mode: "on",
            profile: "standard",
            repo: input.repo,
            cwd: input.cwd,
            model: "openai/gpt",
            engineSignature: "engine",
            runner: realRunner,
            files: [
              {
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
              },
            ],
            store: {
              lookupGateVerdict: () => null,
              upsertGateVerdict: () => {
                throw new Error("must not persist");
              },
            },
          });
          break;
      }
      const error = await rejected(pending);
      expect(fatalRunCode(error)).toBe("policy");
      expect(calls).toBe(repair ? 2 : 1);
      const partial =
        stage === "review"
          ? partialReview(error)
          : stage === "verify"
            ? partialVerify(error)
            : stage === "gate"
              ? partialGate(error)
              : stage === "documentation"
                ? partialDocumentationInventory(error)
                : (error as RunFailure).partial;
      expect(partial?.usage?.input).toBe(repair ? 14 : 7);
      if (stage !== "review") {
        expect(partial && "attempt_costs" in partial ? partial.attempt_costs : undefined).toHaveLength(
          repair ? 2 : 1,
        );
        expect(partial && "attempt_costs" in partial ? partial.attempt_costs : undefined).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ billing: "subscription", usage_complete: false }),
          ]),
        );
      }
    });
  }
}

test("safe failure projection trusts only typed allowlisted bounded error causes", () => {
  const typed = new CodexTransportError("protocol", undefined, 502, undefined, undefined, "sse-framing");
  typed.message = "SECRET BODY headers account /private/path";
  typed.stack = "SECRET STACK";
  const failure = new RunFailure("SECRET", { usage, steps: 1 }, typed, "policy");
  expect(safeRunFailure(new Error("SECRET", { cause: failure }))).toEqual({
    fatal_code: "policy",
    transport_code: "protocol",
    protocol_origin: "sse-framing",
    http_status: 502,
  });
  expect(safeRunFailure({ fatalCode: "auth", code: "auth", status: 401 })).toEqual({});
  const lookalike = Object.assign(new Error("SECRET"), {
    name: "CodexTransportError",
    code: "auth",
    status: 401,
    fatalCode: "auth",
  });
  lookalike.cause = lookalike;
  expect(safeRunFailure(lookalike)).toEqual({});
  failure.cause = failure;
  expect(safeRunFailure(failure)).toEqual({ fatal_code: "policy" });
  for (const status of [Number.NaN, Number.POSITIVE_INFINITY, 99, 600, 401.5])
    expect(safeRunFailure(new CodexTransportError("http", undefined, status))).toEqual({
      transport_code: "http",
    });
  const bad = new CodexTransportError("SECRET" as "policy", undefined, 401);
  expect(safeRunFailure(bad)).toEqual({});
  let deep: Error = typed;
  for (let index = 0; index < 20; index++) deep = new Error("SECRET", { cause: deep });
  expect(safeRunFailure(deep)).toEqual({});
});

for (const recover of [true, false]) {
  test(`provider transient ${recover ? "recovery" : "exhausted retries"} exposes only fixed diagnostics`, async () => {
    let calls = 0;
    const retries: string[] = [];
    const { options } = await codexOptions(
      async () => {
        calls++;
        if (recover && calls === 2) return nativeAnswer();
        const error = new CodexTransportError("provider_transient", measuredUsage);
        error.message = "SECRET provider body /private/account";
        error.stack = "SECRET stack";
        throw error;
      },
      { random: () => 0, sleep: async () => {} },
    );
    const pending = new DirectRunner({
      ...options,
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
    }).run({
      agent: "reviewer",
      model: "openai/gpt",
      prompt: "[]",
      cwd: process.cwd(),
      telemetry: { onRetry: (event) => retries.push(event.reason) },
    });
    if (recover) expect((await pending).text).toBe("[]");
    else {
      const error = await rejected(pending);
      expect(error).toBeInstanceOf(RunFailure);
      expect(safeRunFailure(error)).toEqual({ transport_code: "provider_transient" });
      expect(fatalRunCode(error)).toBeUndefined();
      expect((error as RunFailure).partial.usage.input).toBe(28);
      expect((error as RunFailure).partial.usageComplete).toBe(false);
      expect(JSON.stringify(safeRunFailure(error))).not.toContain("SECRET");
    }
    expect(calls).toBe(recover ? 2 : 4);
    expect(retries).toEqual(Array(recover ? 1 : 3).fill("provider transient"));
    for (const code of ["server_error", "provider_transient SECRET", "unknown"])
      expect(safeRunFailure(new CodexTransportError(code as "protocol"))).toEqual({});
  });
}

const usage = { input: 7, output: 2, reasoning: 1, cache_read: 3, cache_write: 0, turns: 1 };
const input: ReviewInput = {
  repo: process.cwd(),
  cwd: process.cwd(),
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["src/runner/runner.ts"],
  hunks: [
    {
      file: "src/runner/runner.ts",
      text: "@@ -1 +1 @@\n+changed",
      new_start: 1,
      new_lines: 1,
      added_lines: [1],
    },
  ],
};
const finding = (index = 0): Finding => ({
  id: `finding-${index}`,
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/runner/runner.ts",
  line: index + 1,
  title: `claim ${index}`,
  body: `claim ${index}`,
  confidence: 1,
  verdict: "n/a",
});
function fatal(code: "auth" | "exhausted" | "quota_uncertain" | "policy" = "exhausted") {
  return new RunFailure("subscription stopped", { usage, steps: 1, usageComplete: false }, undefined, code);
}
function runner(run: Runner["run"]): Runner {
  return { name: "fake", check: async () => ({ ok: true, detail: "" }), run };
}
async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected fatal rejection");
}
test("fatal classification survives nested wrappers but never trusts text or plain objects", () => {
  const failure = fatal("policy");
  expect(fatalRunCode(new Error("stage", { cause: new Error("batch", { cause: failure }) }))).toBe("policy");
  expect(fatalRunCode(new Error("Codex request exhausted"))).toBeUndefined();
  expect(fatalRunCode({ fatalCode: "auth" })).toBeUndefined();
  const cycle = new Error("cycle");
  cycle.cause = cycle;
  expect(fatalRunCode(cycle)).toBeUndefined();
});
for (const code of ["auth", "exhausted", "quota_uncertain", "policy"] as const) {
  test(`walkthrough cannot omit fatal ${code}`, async () => {
    const error = fatal(code);
    await expect(
      runWalkthrough(
        input,
        runner(async () => {
          throw error;
        }),
        "model",
        "pack",
        { timeoutMs: 1000 },
      ),
    ).rejects.toBe(error);
  });
}
test("optional review fatal cancels queued tasks and drains started accounting", async () => {
  let calls = 0;
  const error = await rejected(
    runConfiguredReviews(
      input,
      new Map(),
      runner(async () => {
        calls++;
        throw fatal();
      }),
      [
        { source: "correctness", model: "first", variant: "medium", required: false },
        { source: "security", model: "queued", variant: "medium", required: false },
      ],
      {},
      { maxParallel: 1, routing: { reviewTests: "full", correctnessTestsModel: "m" } },
    ),
  );
  expect(calls).toBe(1);
  expect(fatalRunCode(error)).toBe("exhausted");
  expect(partialReview(error)?.usage).toEqual(usage);
  expect(partialReview(error)?.complete).toBe(false);
});
test("review fatal aborts in-flight dispatch signals and drains sibling partials", async () => {
  let calls = 0;
  let siblingStopped = false;
  const error = await rejected(
    runConfiguredReviews(
      input,
      new Map(),
      runner(async (options) => {
        const call = calls++;
        await Bun.sleep(call === 0 ? 1 : 10);
        if (call === 0) throw fatal();
        siblingStopped = options.signal?.aborted === true;
        throw new RunFailure("aborted sibling", { usage, steps: 1, usageComplete: false });
      }),
      [
        { source: "correctness", model: "first", variant: "medium", required: false },
        { source: "security", model: "sibling", variant: "medium", required: false },
      ],
      {},
      { maxParallel: 2, routing: { reviewTests: "full", correctnessTestsModel: "m" } },
    ),
  );
  expect(siblingStopped).toBe(true);
  expect(calls).toBe(2);
  expect(partialReview(error)?.usage?.input).toBe(14);
  expect(fatalRunCode(error)).toBe("exhausted");
});
test("review repair fatal retains initial and failed repair usage", async () => {
  let calls = 0;
  const error = await rejected(
    runConfiguredReviews(
      input,
      new Map(),
      runner(async () => {
        if (calls++ === 0) return { text: "invalid", tokens_est: 1, usage, steps: 1, usageComplete: true };
        throw fatal("auth");
      }),
      [{ source: "correctness", model: "m", variant: "medium", required: false }],
      {},
      { routing: { reviewTests: "full", correctnessTestsModel: "m" } },
    ),
  );
  expect(calls).toBe(2);
  expect(partialReview(error)?.usage?.input).toBe(14);
});
test("verifier fatal drains its started sibling and never admits the next group", async () => {
  let calls = 0;
  const entries = Array.from({ length: 11 }, (_, index) => finding(index));
  const error = await rejected(
    runVerifyStage(
      input,
      entries,
      runner(async () => {
        const call = calls++;
        if (call === 0) throw fatal();
        await Bun.sleep(5);
        return {
          text: JSON.stringify(
            entries.slice(5, 10).map(({ id }) => ({ id, verdict: "real", line: 1, reason: "yes" })),
          ),
          tokens_est: 1,
          usage,
          steps: 1,
          usageComplete: true,
        };
      }),
      "model",
      {},
      { maxParallel: 2 },
    ),
  );
  expect(calls).toBe(2);
  expect(fatalRunCode(error)).toBeDefined();
  expect((error as Error).name).not.toBe("AbortError");
  expect(partialVerify(error)?.usage.input).toBe(14);
  expect(partialVerify(error)?.complete).toBe(false);
});
test("verifier repair fatal retains both attempts instead of fail-open", async () => {
  let calls = 0;
  const error = await rejected(
    runVerifyStage(
      input,
      [finding()],
      runner(async () => {
        if (calls++ === 0) return { text: "invalid", tokens_est: 1, usage, steps: 1 };
        throw fatal("policy");
      }),
      "m",
    ),
  );
  expect(calls).toBe(2);
  expect(fatalRunCode(error)).toBeDefined();
  expect((error as Error).name).not.toBe("AbortError");
  expect(partialVerify(error)?.usage.input).toBe(14);
  expect(partialVerify(error)?.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
  expect(partialVerify(error)?.findings).toEqual([]);
});
test("documentation fatal stops later inventory batches and preserves partial usage", async () => {
  let calls = 0;
  const entries = Array.from({ length: 6 }, (_, index) => finding(index));
  const error = await rejected(
    runDocumentationInventory({
      cwd: input.cwd,
      approvedPackages: new Set(),
      model: "m",
      runner: runner(async () => {
        calls++;
        throw fatal();
      }),
      contributors: entries.map((entry) => ({
        task_id: entry.id,
        raw_id: entry.id,
        canonical_finding_id: entry.id,
        finding: entry,
        canonical_finding: entry,
      })),
    }),
  );
  expect(calls).toBe(1);
  expect(error).toBeInstanceOf(RunFailure);
  expect((error as RunFailure).partial.usage).toEqual(usage);
  expect(partialDocumentationInventory(error)?.task_counts).toEqual({
    planned: 2,
    completed: 1,
    successful: 0,
    failed: 1,
  });
});
test("gate fatal does not fall back to full or continue another batch", async () => {
  let calls = 0;
  const files: GateFile[] = Array.from({ length: 21 }, (_, index) => ({
    path: `a${index}.ts`,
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
  }));
  const error = await rejected(
    runGate({
      mode: "on",
      profile: "standard",
      repo: input.repo,
      cwd: input.cwd,
      model: "m",
      engineSignature: "engine",
      files,
      runner: runner(async () => {
        calls++;
        throw new RunFailure(
          "safe",
          { usage, steps: 1 },
          new CodexTransportError(
            "protocol",
            undefined,
            undefined,
            undefined,
            undefined,
            "sse-event-type",
            "other",
          ),
          "policy",
        );
      }),
      store: {
        lookupGateVerdict: () => null,
        upsertGateVerdict: () => {
          throw new Error("must not persist fatal verdict");
        },
      },
    }),
  );
  expect(calls).toBe(1);
  expect(error).toBeInstanceOf(RunFailure);
  expect((error as RunFailure).partial.usage).toEqual(usage);
  expect(partialGate(error)?.task_counts).toMatchObject({ completed: 1, successful: 0, failed: 1 });
  expect((error as Error).message).toBe("gate stopped (policy, protocol, sse-event-type, other)");
});
