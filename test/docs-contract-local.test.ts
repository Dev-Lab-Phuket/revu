import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview, safeRepoKey } from "../src/cli/local.ts";
import { proposeMiss } from "../src/cli/missed-finding.ts";
import { ConfigSchema } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { type RecordedRunInput, recordedRunInputRef } from "../src/input/chunk.ts";
import { docsContractSurcharge, selectDocsContract } from "../src/input/docs-contract.ts";
import { type PreparedReviewInput, git } from "../src/input/git.ts";
import type { RunOptions, RunResult, Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";

const claim = "The scheduler preserves pending reservations during cancellation.";
function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("missing fixture value");
  return value;
}
const code = "export function preserveReservations() { return pendingReservations.clear(); }";
const lenses =
  "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n";
const context: ContextProvider = {
  name: "mock",
  toolHints: () => "mock",
  riskReport: async () => ({ status: "ok", entries: [], summary: "" }),
  excerpt: async () => "",
  check: async () => ({ ok: true, detail: "mock" }),
};
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "revu-docs-contract-local-"));
  await git(root, ["init", "-b", "fixture"]);
  await git(root, ["config", "user.email", "fixture@example.invalid"]);
  await git(root, ["config", "user.name", "Fixture"]);
  await writeFile(join(root, "README.md"), "# Current\n");
  await writeFile(join(root, "scheduler.ts"), "export const baseline = true;\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "base"]);
  const base_sha = await git(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, "README.md"), `# Current\n${claim}\nThis is background prose only.\n`);
  await writeFile(join(root, "scheduler.ts"), `export const baseline = true;\n${code}\n`);
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "head"]);
  const head_sha = await git(root, ["rev-parse", "HEAD"]);
  const head_blobs = new Map([["README.md", await git(root, ["rev-parse", "HEAD:README.md"])]]);
  const input: PreparedReviewInput = {
    repo: root,
    cwd: root,
    mode: "branch",
    base_sha,
    head_sha,
    head_blobs,
    changed_files: ["README.md", "scheduler.ts"],
    cleanup: async () => {},
    hunks: [
      {
        file: "README.md",
        text: `@@ -1 +1,3 @@\n # Current\n+${claim}\n+This is background prose only.`,
        new_start: 1,
        new_lines: 3,
        added_lines: [2, 3],
      },
      {
        file: "scheduler.ts",
        text: `@@ -1 +1,2 @@\n export const baseline = true;\n+${code}`,
        new_start: 1,
        new_lines: 2,
        added_lines: [2],
      },
    ],
  };
  return { root, input };
}
function config(gate: "off" | "on" | "shadow" = "off", verify = false, max = 40) {
  const cfg = ConfigSchema.parse({
    hindsight: { enabled: false },
    models: { correctness: "m", gate: "m", verifier: "m" },
    prices: { m: { input: 3, output: 1 } },
    profiles: { standard: { reviewers: ["correctness"], samples: 1, verify, max_tool_reads: 0 } },
    review: {
      gate,
      reviewers: ["correctness"],
      samples: { correctness: 1 },
      max_tool_reads: 0,
      max_planned_runs: max,
    },
    review_explicit_overrides: ["reviewers", "samples", "max_tool_reads"],
  });
  return cfg;
}
class MockRunner implements Runner {
  name = "docs-contract-fixture";
  calls: RunOptions[] = [];
  constructor(
    readonly report = false,
    readonly relocate = 2,
  ) {}
  check = async () => ({ ok: true, detail: "mock" });
  signature = async () => "a".repeat(64);
  async run(options: RunOptions): Promise<RunResult> {
    this.calls.push(options);
    let text = `${lenses}[]`;
    if (options.agent === "gate")
      text = JSON.stringify([{ path: "scheduler.ts", treatment: "light", reason: "fixture" }]);
    else if (options.prompt.includes("# Documentation inventory")) {
      const ids = [
        ...new Set(
          [...options.prompt.matchAll(/"candidate_id"\s*:\s*"(documentation-\d+)/g)].map((m) => m[1]),
        ),
      ];
      text = JSON.stringify(
        ids.map((candidate_id) => ({ candidate_id, classification: "repository_only", claims: [] })),
      );
    } else if (options.agent === "verifier") {
      const ids = [
        ...new Set([...options.prompt.matchAll(/"id"\s*:\s*"([a-f0-9-]{36})"/g)].map((m) => m[1])),
      ];
      const candidateIds = [...options.prompt.matchAll(/"candidate_id"\s*:\s*"(documentation-\d+)/g)].map(
        (m) => m[1],
      );
      const groupIds = [...options.prompt.matchAll(/"group_id"\s*:\s*"([^"\n]+)/g)].map((m) => m[1]);
      text = JSON.stringify(
        ids.map((id, index) => ({
          id,
          verdict: "real",
          line: this.relocate,
          reason: "confirmed",
          ...(candidateIds[index]
            ? {
                reason_source: "repository",
                evidence_claims: [],
                documentation: { candidate_id: candidateIds[index], group_id: groupIds[index], claims: [] },
              }
            : {}),
        })),
      );
    } else if (this.report && options.prompt.includes("Documentation-contract correctness task"))
      text =
        lenses +
        JSON.stringify([
          {
            id: crypto.randomUUID(),
            source: "correctness",
            kind: "bug",
            severity: "high",
            file: "README.md",
            line: 2,
            title: "Reservations discarded",
            body: "Cancellation clears the reservations that the claim promises to preserve.",
            confidence: 1,
            verdict: "n/a",
          },
        ]);
    return {
      text,
      tokens_est: Math.ceil(Buffer.byteLength(options.prompt) / 3),
      steps: 1,
      usage: {
        input: Buffer.byteLength(options.prompt),
        output: 1,
        reasoning: 0,
        cache_read: 0,
        cache_write: 0,
        turns: 1,
      },
      usageComplete: true,
    };
  }
}

test("local undefined and false options preserve prompts, tasks and cache identities", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  try {
    const a = new MockRunner();
    const b = new MockRunner();
    const shared = {
      mode: "branch" as const,
      repo: root,
      preparedInput: input,
      state,
      config: config(),
      context,
      noCache: true,
    };
    const first = await runLocalReview({ ...shared, runner: a, runId: "off-undefined" });
    const second = await runLocalReview({ ...shared, runner: b, runId: "off-false", docsContract: false });
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(a.calls.map((call) => call.prompt)).toEqual(b.calls.map((call) => call.prompt));
    expect(a.calls.some((call) => call.prompt.includes("Documentation-contract correctness task"))).toBe(
      false,
    );
    expect(state.getRun("off-undefined")?.planned).toBe(state.getRun("off-false")?.planned);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["off", "on", "shadow"] as const)(
  "local %s appends once across gate replans and records known task inventory",
  async (gate) => {
    const { root, input } = await fixture();
    const state = await StateDb.open(":memory:");
    const runner = new MockRunner();
    const runId = `contract-${gate}`;
    try {
      const result = await runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        state,
        config: config(gate),
        context,
        runner,
        docsContract: true,
        runId,
      });
      expect(result.exitCode).toBe(0);
      expect(
        runner.calls.filter((call) => call.prompt.includes("Documentation-contract correctness task")),
      ).toHaveLength(1);
      const events = state.listOutputEvents(runId).map((item) => item.event);
      const started = events.find((event) => event.type === "run.started");
      if (started?.type !== "run.started") throw Error("missing inventory");
      const ref = started.rerun?.chunks.find(
        (item) => "chunk_id" in item && item.chunk_id.startsWith("docs-contract-v1:"),
      );
      if (!ref || !("chunk_id" in ref)) throw Error("missing synthetic inventory");
      const run = required(state.getRun(runId));
      expect(
        state
          .getRunInput(runId, run.repo, ref.input_ref)
          ?.chunks.some((item) => item.chunk.id === ref.chunk_id),
      ).toBe(true);
      expect(
        events.filter((event) => event.type === "task.completed" && event.reviewer === "correctness"),
      ).toHaveLength(2);
    } finally {
      state.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("opt-in task reaches size guard before reviewer dispatch", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner();
  try {
    const result = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: config("off", false, 1),
      context,
      runner,
      docsContract: true,
    });
    expect(result.exitCode).toBe(2);
    expect(runner.calls).toHaveLength(0);
    expect(result.plannedRuns).toBeGreaterThanOrEqual(2);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("local verifier relocation is removed, verify-off retains owned claim", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  try {
    const retained = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: config(),
      context,
      runner: new MockRunner(true),
      docsContract: true,
      runId: "owned-off",
      noCache: true,
    });
    expect(retained.findings).toBe(1);
    const moved = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: config("off", true),
      context,
      runner: new MockRunner(true, 3),
      docsContract: true,
      runId: "moved",
      noCache: true,
    });
    expect(moved.findings).toBe(0);
    const diagnostics = state
      .listOutputEvents("moved")
      .map((item) => JSON.stringify(item.event))
      .join("\n");
    expect(diagnostics).toContain("dropped 1 relocated verifier findings");
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("unsupported local modes and exact chunks fail closed", async () => {
  const common = { config: config(), docsContract: true };
  await expect(runLocalReview({ ...common, mode: "scan" })).rejects.toThrow("branch mode");
  await expect(runLocalReview({ ...common, mode: "staged" })).rejects.toThrow("branch mode");
  await expect(runLocalReview({ ...common, mode: "branch", exactChunks: [] })).rejects.toThrow("branch mode");
});

test("ordinary cache reuse survives while contract task runs fresh", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  try {
    const shared = {
      mode: "branch" as const,
      repo: root,
      preparedInput: input,
      state,
      config: config("off", true),
      context,
      docsContract: true,
    };
    await runLocalReview({ ...shared, runner: new MockRunner(), runId: "cache-seed" });
    const runner = new MockRunner();
    const result = await runLocalReview({ ...shared, runner, runId: "cache-hit" });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
    expect(runner.calls[0]?.prompt).toContain("Documentation-contract correctness task");
    expect(state.getRun("cache-hit")?.tasks_reused).toBe(1);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("gate guard uses surcharge, keeps unknown price null, and excludes subscription real spend", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  try {
    const known = config("on");
    known.review.max_cost_usd = 0.000001;
    const charged = new MockRunner();
    expect(
      (
        await runLocalReview({
          mode: "branch",
          repo: root,
          preparedInput: input,
          state,
          config: known,
          context,
          runner: charged,
          docsContract: true,
          runId: "byte-refusal",
        })
      ).exitCode,
    ).toBe(2);
    expect(charged.calls).toHaveLength(0);
    for (const subscription of [false, true]) {
      const unknown = config("on");
      unknown.review.max_cost_usd = 0.000001;
      unknown.prices = ConfigSchema.parse({}).prices;
      const runner = new MockRunner();
      if (subscription) Object.assign(runner, { billingForModel: () => "subscription" as const });
      const execution = runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        state,
        config: unknown,
        context,
        runner,
        docsContract: true,
        runId: `price-${subscription}`,
      });
      if (subscription) {
        await execution;
        expect(runner.calls[0]?.agent).toBe("gate");
      } else {
        const result = await execution;
        expect(result.exitCode).toBe(2);
        expect(result.text).toContain("accounting is incomplete");
        expect(state.getRun(`price-${subscription}`)?.status).toBe("refused");
        expect(runner.calls).toHaveLength(0);
      }
    }
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("opt-in rejects a profile with no active correctness reviewer", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  try {
    const cfg = config();
    cfg.review.reviewers = ["guidelines"];
    await expect(
      runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        state,
        config: cfg,
        context,
        runner: new MockRunner(),
        docsContract: true,
      }),
    ).rejects.toThrow("active correctness reviewer");
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("partial verification gates relocated contract IDs before abort propagation", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  const runner = new MockRunner(true, 3);
  const messages: string[] = [];
  try {
    await expect(
      runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        state,
        config: config("off", true),
        context,
        runner,
        docsContract: true,
        noCache: true,
        runId: "partial-owned",
        signal: controller.signal,
        stderr: (message) => {
          messages.push(message);
          if (
            /verifier chunk .*1 findings/.test(message) &&
            runner.calls.some(
              (call) => call.agent === "verifier" && !call.prompt.includes("# Documentation inventory"),
            )
          )
            controller.abort(new Error("fixture abort after verdict"));
        },
      }),
    ).rejects.toThrow();
    expect(messages.join("\n")).toContain("dropped 1 relocated verifier findings");
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("contract refuses reviewer dispatch without durable inventory", async () => {
  const { root, input } = await fixture();
  const runner = new MockRunner();
  try {
    await expect(
      runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        noState: true,
        config: config("on"),
        context,
        runner,
        docsContract: true,
      }),
    ).rejects.toThrow("inventory storage");
    expect(runner.calls).toHaveLength(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unknown contract price refuses even with a known over-budget review median", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner();
  const cfg = config();
  cfg.prices = ConfigSchema.parse({}).prices;
  cfg.review.max_cost_usd = 1;
  state.estimatedReviewCost = () => 10;
  try {
    const result = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: cfg,
      context,
      runner,
      docsContract: true,
      runId: "unknown-price-refused",
      force: true,
    });
    expect(result.exitCode).toBe(2);
    expect(result.text).toContain("accounting is incomplete");
    expect(state.getRun("unknown-price-refused")?.status).toBe("refused");
    const terminal = state.listOutputEvents("unknown-price-refused").at(-1)?.event;
    expect(terminal).toMatchObject({ type: "run.completed", exit_code: 2 });
    expect(runner.calls).toHaveLength(0);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("measured contract spend is not surcharged again before verifier at budget boundary", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner(true);
  const cfg = config("off", true);
  cfg.review.max_cost_usd = 10;
  state.estimatedReviewCost = () => 0;
  const run = runner.run.bind(runner);
  let measuredReviewCost = 0;
  let budgetSetAfterContract = false;
  cfg.review.max_parallel = 1;
  runner.run = async (options) => {
    const result = await run(options);
    if (options.agent === "reviewer") {
      measuredReviewCost += (result.usage.input * 3 + result.usage.output) / 1e6;
      if (options.prompt.includes("Documentation-contract correctness task")) {
        // Contract bytes alone cost more than epsilon; mutating here precedes the post-review guard.
        expect((Buffer.byteLength(options.prompt) * 3) / 3 / 1e6).toBeGreaterThan(0.000001);
        cfg.review.max_cost_usd = measuredReviewCost + 0.000001;
        budgetSetAfterContract = true;
      }
    }
    // Keep later inventory spend from obscuring the specific pre-verifier boundary under test.
    if (options.agent === "verifier" && options.prompt.includes("# Documentation inventory"))
      return {
        ...result,
        usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 },
      };
    return result;
  };
  const surcharge = docsContractSurcharge(await selectDocsContract(input), "m", 5, {}, cfg.prices);
  expect(surcharge).not.toBeNull();
  expect(surcharge ?? 0).toBeGreaterThan(0.000001);
  try {
    await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: cfg,
      context,
      runner,
      docsContract: true,
      noCache: true,
    });
    expect(budgetSetAfterContract).toBe(true);
    expect(
      runner.calls.some(
        (call) => call.agent === "verifier" && !call.prompt.includes("# Documentation inventory"),
      ),
    ).toBe(true);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("merged ordinary/contract contributors are conservatively claim-gated after verification", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner(true, 3);
  const run = runner.run.bind(runner);
  runner.run = (options) =>
    run(
      options.agent === "reviewer"
        ? { ...options, prompt: `${options.prompt}\nDocumentation-contract correctness task` }
        : options,
    );
  try {
    const result = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: config("off", true),
      context,
      runner,
      docsContract: true,
      noCache: true,
      runId: "merged-ownership",
    });
    expect(result.findings).toBe(0);
    expect(
      state
        .listOutputEvents("merged-ownership")
        .map((item) => JSON.stringify(item.event))
        .join("\n"),
    ).toContain("dropped 1 relocated verifier findings");
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("gate pre-admission reserves only gate plus contract, not every reviewer sample", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner();
  const cfg = config("on", false, 2);
  cfg.review.samples = { correctness: 3 };
  try {
    const result = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: cfg,
      context,
      runner,
      docsContract: true,
      noCache: false,
    });
    expect(runner.calls[0]?.agent).toBe("gate");
    expect(result.exitCode).toBe(2);
    expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["off", "shadow"] as const)(
  "fresh history %s refuses a priced contract lower bound before any dispatch",
  async (gate) => {
    const { root, input } = await fixture();
    const state = await StateDb.open(":memory:");
    const runner = new MockRunner();
    const cfg = config(gate);
    cfg.review.max_cost_usd = 0.000001;
    expect(
      state.estimatedReviewCost({
        repo: await safeRepoKey(root),
        prices: cfg.prices,
        reviewers: [{ reviewer: "correctness", model: "m", instances: 1 }],
      }),
    ).toBeNull();
    try {
      const result = await runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        state,
        config: cfg,
        context,
        runner,
        docsContract: true,
        runId: `fresh-bound-${gate}`,
      });
      expect(result.exitCode).toBe(2);
      expect(result.text).toContain("Refusing estimated cost");
      expect(state.getRun(`fresh-bound-${gate}`)?.status).toBe("refused");
      expect(state.listOutputEvents(`fresh-bound-${gate}`).at(-1)?.event).toMatchObject({
        type: "run.completed",
        exit_code: 2,
      });
      expect(runner.calls).toHaveLength(0);
    } finally {
      state.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("miss proposals reconcile actual commit producer storage with its immutable event mode", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const cfg = ConfigSchema.parse({ ...config(), repos: [{ path: root, learnings: "repo" }] });
  try {
    const result = await runLocalReview({
      mode: "commit",
      ref: input.head_sha,
      repo: root,
      state,
      config: cfg,
      context,
      runner: new MockRunner(),
      runId: "actual-commit",
      noCache: true,
    });
    expect(result.exitCode).toBe(0);
    expect(state.getRun("actual-commit")?.mode).toBe("commit");
    expect(state.listOutputEvents("actual-commit")[0]?.event).toMatchObject({
      type: "run.started",
      mode: "commit",
      head_sha: input.head_sha,
    });
    const proposal = await proposeMiss({
      config: cfg,
      state,
      repo: root,
      runId: "actual-commit",
      commit: input.head_sha,
      file: "scheduler.ts",
      line: 2,
      source: "human",
      externalRef: "offline",
      title: "Missing guard",
      reason: "Verified missing guard",
      evidence: "scheduler.ts:2",
    });
    expect(proposal.run.mode).toBe("commit");
    expect(proposal.run.head_sha).toBe(input.head_sha);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["construction", "on"],
  ["persistence", "on"],
  ["persistence", "off"],
  ["persistence", "shadow"],
] as const)("inventory %s preflight failure with gate %s spends no model tokens", async (kind, gate) => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner();
  if (kind === "construction") Object.assign(required(input.hunks[1]), { unsupported: true });
  else
    state.assertRunInputRecordable = () => {
      throw new Error("unavailable storage");
    };
  try {
    await expect(
      runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        state,
        config: config(gate),
        context,
        runner,
        docsContract: true,
        runId: `preflight-${kind}`,
      }),
    ).rejects.toThrow("inventory preflight failed");
    expect(runner.calls).toHaveLength(0);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("preflight is read-only and final gate-replanned inventory supplies exact refs once", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner();
  let initial: RecordedRunInput | undefined;
  let final: RecordedRunInput | undefined;
  let writes = 0;
  const check = state.assertRunInputRecordable.bind(state);
  const put = state.putRunInput.bind(state);
  state.assertRunInputRecordable = (id, value) => {
    check(id, value);
    initial = value;
    expect(state.getRunInput(id, value.repo, recordedRunInputRef(value))).toBeNull();
  };
  state.putRunInput = (id, value) => {
    writes++;
    final = value;
    return put(id, value);
  };
  const run = runner.run.bind(runner);
  runner.run = async (options) => {
    if (options.agent === "gate") {
      expect(initial).toBeDefined();
      expect(writes).toBe(0);
    }
    return run(options);
  };
  try {
    const result = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: config("on"),
      context,
      runner,
      docsContract: true,
      runId: "replanned-input",
    });
    expect(result.exitCode).toBe(0);
    expect(writes).toBe(1);
    const before = required(initial);
    const after = required(final);
    expect(recordedRunInputRef(after)).not.toBe(recordedRunInputRef(before));
    expect(after.chunks.filter((item) => item.chunk.id.startsWith("docs-contract-v1:"))).toHaveLength(1);
    const started = state
      .listOutputEvents("replanned-input")
      .find(({ event }) => event.type === "run.started")?.event;
    if (started?.type !== "run.started") throw new Error("missing start");
    for (const ref of started.rerun?.chunks ?? []) {
      if (!("chunk_id" in ref)) throw new Error("missing chunk ref");
      expect(ref.input_ref).toBe(recordedRunInputRef(after));
      expect(after.chunks.some((item) => item.chunk.id === ref.chunk_id)).toBe(true);
    }
    expect(
      runner.calls.filter((call) => call.prompt.includes("Documentation-contract correctness task")),
    ).toHaveLength(1);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("final inventory write failure retains measured gate spend and blocks reviewers", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner();
  state.putRunInput = () => {
    throw new Error("disk write failed");
  };
  try {
    await expect(
      runLocalReview({
        mode: "branch",
        repo: root,
        preparedInput: input,
        state,
        config: config("on"),
        context,
        runner,
        docsContract: true,
        runId: "late-input-failure",
      }),
    ).rejects.toThrow("inventory could not be recorded");
    expect(runner.calls.length).toBeGreaterThan(0);
    expect(runner.calls.every((call) => call.agent === "gate")).toBe(true);
    const run = required(state.getRun("late-input-failure"));
    expect(run.status).toBe("failed");
    expect(run.tokens_input).toBe(
      runner.calls.reduce((sum, call) => sum + Buffer.byteLength(call.prompt), 0),
    );
    expect(run.cost_usd).toBeGreaterThan(0);
    const terminal = state.listOutputEvents("late-input-failure").at(-1)?.event;
    expect(terminal).toMatchObject({
      type: "run.failed",
      stats: { tokens_input: run.tokens_input, cost_usd: run.cost_usd },
    });
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("gate-on fresh history guards measured gate spend plus known contract lower bound", async () => {
  const { root, input } = await fixture();
  const state = await StateDb.open(":memory:");
  const runner = new MockRunner();
  const cfg = config("on");
  const surcharge = required(docsContractSurcharge(await selectDocsContract(input), "m", 5, {}, cfg.prices));
  cfg.review.max_cost_usd = surcharge * 1.25;
  const gateInput = Math.ceil((surcharge * 0.75 * 1e6) / 3);
  const measuredGate = (gateInput * 3 + 1) / 1e6;
  expect(surcharge).toBeLessThan(cfg.review.max_cost_usd);
  expect(measuredGate).toBeLessThan(cfg.review.max_cost_usd);
  expect(surcharge + measuredGate).toBeGreaterThan(cfg.review.max_cost_usd);
  const run = runner.run.bind(runner);
  runner.run = async (options) => {
    const result = await run(options);
    return options.agent === "gate" ? { ...result, usage: { ...result.usage, input: gateInput } } : result;
  };
  try {
    const result = await runLocalReview({
      mode: "branch",
      repo: root,
      preparedInput: input,
      state,
      config: cfg,
      context,
      runner,
      docsContract: true,
      runId: "gate-contract-bound",
    });
    expect(result.exitCode).toBe(2);
    expect(runner.calls.length).toBeGreaterThan(0);
    expect(runner.calls.every((call) => call.agent === "gate")).toBe(true);
    expect(state.getRun("gate-contract-bound")?.status).toBe("refused");
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});
