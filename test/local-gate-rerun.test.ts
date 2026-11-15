import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { ConfigSchema } from "../src/config.ts";
import { type ChunkRerunManifestV3, reconstructRecordedChunk } from "../src/input/chunk.ts";
import type { OutputEvent } from "../src/output/protocol.ts";
import type { RunOptions, RunResult, Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";

const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };

test("trivial local review finalizes complete zero instead of aborting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-local-trivial-cost-"));
  const state = await StateDb.open(":memory:");
  const runner = new GateRunner();
  try {
    const prepared = {
      ...input(dir),
      changed_files: ["package.json", "bun.lock"],
      hunks: [
        {
          file: "package.json",
          text: '@@ -1 +1 @@\n-"version": "1.0.0"\n+"version": "1.0.1"',
          new_start: 1,
          new_lines: 1,
          added_lines: [1],
        },
      ],
    };
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      runId: "trivial",
      preparedInput: prepared,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      state,
      runner,
    });
    expect(result.exitCode).toBe(0);
    expect(runner.calls).toHaveLength(0);
    expect(state.getRun("trivial")).toMatchObject({ status: "completed", cost_usd: 0, cost_complete: 1 });
    expect(state.dailyRunCostAccounting({ repo: state.getRun("trivial")?.repo ?? "missing" })).toEqual({
      cost_usd: 0,
      cost_complete: true,
    });
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const modelStarted of [false, true]) {
  test(`local finalization recovery preserves lifecycle cost proof (model started ${modelStarted})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-local-finish-recovery-"));
    const state = await StateDb.open(":memory:");
    const finishRun = state.finishRun.bind(state);
    let finishes = 0;
    state.finishRun = (id, receipt) => {
      if (++finishes === 1) throw new Error("injected finalization failure");
      finishRun(id, receipt);
    };
    const prepared = input(dir);
    const runner = new GateRunner();
    if (!modelStarted)
      Object.defineProperty(prepared, "cwd", {
        get() {
          throw new Error("preparation failure");
        },
      });
    else
      runner.run = async (options) => {
        runner.calls.push(options);
        throw new Error("model failure");
      };
    try {
      try {
        await runLocalReview({
          mode: "branch",
          repo: dir,
          runId: "recovery",
          preparedInput: prepared,
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            profiles: { standard: { verify: false } },
            review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          }),
          state,
          runner,
        });
      } catch {
        /* The original failure must not prevent receipt recovery. */
      }
      expect(finishes).toBeGreaterThanOrEqual(2);
      expect(runner.calls.length > 0).toBe(modelStarted);
      expect(state.getRun("recovery")).toMatchObject({
        cost_usd: modelStarted ? null : 0,
        cost_complete: modelStarted ? 0 : 1,
      });
    } finally {
      state.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

class GateRunner implements Runner {
  readonly name = "gate-test";
  signature = async (_model?: string, agent?: string) => (agent === "gate" ? "a" : "b").repeat(64);
  calls: RunOptions[] = [];
  constructor(private readonly gate = false) {}

  async run(options: RunOptions): Promise<RunResult> {
    this.calls.push(options);
    const text =
      options.agent === "gate"
        ? JSON.stringify([
            { path: "a.ts", treatment: "light", reason: "test routing" },
            { path: "b.ts", treatment: "skip", reason: "test routing" },
          ])
        : "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]";
    if (options.agent !== "gate" || this.gate)
      return { text, tokens_est: 0, usage, steps: 1, usageComplete: true };
    return { text: "[]", tokens_est: 0, usage, steps: 1, usageComplete: true };
  }

  async check() {
    return { ok: true, detail: "ok" };
  }
}

function input(cwd: string, a = "a", b = "b") {
  return {
    repo: cwd,
    cwd,
    mode: "branch" as const,
    base_sha: "base",
    head_sha: "head",
    changed_files: ["a.ts", "b.ts"],
    head_blobs: new Map([
      ["a.ts", a.repeat(40)],
      ["b.ts", b.repeat(40)],
    ]),
    hunks: [
      { file: "a.ts", text: "@@ -1 +1,2 @@\n+one\n+two", new_start: 1, new_lines: 2, added_lines: [1, 2] },
      { file: "b.ts", text: "@@ -1 +1,2 @@\n+one\n+two", new_start: 1, new_lines: 2, added_lines: [1, 2] },
    ],
    cleanup: async () => {},
  };
}

function started(state: StateDb, runId: string) {
  const events = state.listOutputEvents(runId).map(({ event }) => event);
  expect(events.filter((event) => event.type === "run.started")).toHaveLength(1);
  const event = events[0] as OutputEvent | undefined;
  if (event?.type !== "run.started") throw new Error("missing run.started");
  return event;
}

function completed(state: StateDb, runId: string) {
  const event = state
    .listOutputEvents(runId)
    .map(({ event }) => event)
    .find((event) => event.type === "run.completed");
  if (event?.type !== "run.completed") throw new Error("missing run.completed");
  return event;
}

function attempts(event: Extract<OutputEvent, { type: "run.completed" }>, stageAttempts: number) {
  expect(event.stats.attempts).toBe(stageAttempts);
  return stageAttempts;
}

function rerunIds(event: Extract<OutputEvent, { type: "run.started" }>) {
  return event.rerun?.chunks.map((chunk) =>
    "chunk_id" in chunk ? chunk.chunk_id : "unavailable" in chunk ? chunk.unavailable : chunk.chunk.id,
  );
}

describe("local gate rerun event", () => {
  test("persists one final post-gate rerun reference while no-gate remains correct", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-local-gate-rerun-"));
    const state = await StateDb.open(join(dir, "state.sqlite"));
    try {
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await writeFile(join(dir, "b.ts"), "one\ntwo\n");
      const base = {
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"] as const, max_parallel: 1 },
      };
      const noGateRunner = new GateRunner();
      await runLocalReview({
        mode: "branch",
        repo: dir,
        runId: "no-gate",
        preparedInput: input(dir),
        config: ConfigSchema.parse(base),
        runner: noGateRunner,
        state,
      });
      const shadowFirstRunner = new GateRunner(true);
      const shadowConfig = ConfigSchema.parse({ ...base, review: { ...base.review, gate: "shadow" } });
      await runLocalReview({
        mode: "branch",
        repo: dir,
        runId: "shadow-first",
        preparedInput: input(dir, "c", "d"),
        config: shadowConfig,
        runner: shadowFirstRunner,
        state,
        noCache: true,
      });
      const shadowSecondRunner = new GateRunner(true);
      await runLocalReview({
        mode: "branch",
        repo: dir,
        runId: "shadow-second",
        preparedInput: input(dir, "c", "d"),
        config: shadowConfig,
        runner: shadowSecondRunner,
        state,
        noCache: true,
      });
      expect(shadowFirstRunner.calls.filter(({ agent }) => agent === "gate")).toHaveLength(1);
      expect(shadowSecondRunner.calls.filter(({ agent }) => agent === "gate")).toHaveLength(0);
      expect(state.listGateRunDecisions("shadow-second").map(({ source }) => source)).toEqual([
        "memo",
        "memo",
      ]);
      const activeGateRunner = new GateRunner(true);
      await runLocalReview({
        mode: "branch",
        repo: dir,
        runId: "with-gate",
        preparedInput: input(dir),
        config: ConfigSchema.parse({ ...base, review: { ...base.review, gate: "on" } }),
        runner: activeGateRunner,
        state,
      });

      const noGate = started(state, "no-gate");
      const gated = started(state, "with-gate");
      const shadow = started(state, "shadow-first");
      expect(rerunIds(shadow)).toEqual(rerunIds(noGate));
      const noGateRef = noGate.rerun?.chunks[0] as ChunkRerunManifestV3 | undefined;
      const gateRef = gated.rerun?.chunks[0] as ChunkRerunManifestV3 | undefined;
      expect(noGateRef?.version).toBe(3);
      expect(gateRef?.version).toBe(3);
      expect(gateRef?.input_ref).not.toBe(noGateRef?.input_ref);
      expect(rerunIds(gated)).not.toEqual(rerunIds(noGate));
      expect(gated.plan.chunks).toBe(gated.rerun?.chunks.length ?? 0);
      expect(gated.plan.review_runs).toBe(2);
      if (gateRef?.version !== 3 || !gated.repo) throw new Error("missing gated rerun reference");
      const recorded = state.getRunInput("with-gate", gated.repo, gateRef.input_ref);
      expect(reconstructRecordedChunk(recorded ?? undefined, gateRef, dir).available).toBe(true);

      const noGateCompleted = completed(state, "no-gate");
      const shadowFirstCompleted = completed(state, "shadow-first");
      const shadowSecondCompleted = completed(state, "shadow-second");
      const gatedCompleted = completed(state, "with-gate");
      const noGateAttempts = attempts(noGateCompleted, noGateRunner.calls.length);
      const shadowFirstAttempts = attempts(shadowFirstCompleted, shadowFirstRunner.calls.length);
      const shadowSecondAttempts = attempts(shadowSecondCompleted, shadowSecondRunner.calls.length);
      attempts(gatedCompleted, activeGateRunner.calls.length);
      expect(noGateRunner.calls.filter(({ agent }) => agent === "gate")).toHaveLength(0);
      expect(shadowFirstAttempts).toBe(noGateAttempts + 1);
      expect(shadowSecondAttempts).toBe(noGateAttempts);
      expect(activeGateRunner.calls.filter(({ agent }) => agent === "gate")).toHaveLength(1);

      const gateGuardRunner = new GateRunner(true);
      const stderr: string[] = [];
      const gateGuardConfig = ConfigSchema.parse({
        ...base,
        review: { ...base.review, gate: "on", max_planned_runs: 1 },
      });
      gateGuardConfig.review.max_planned_runs = 1;
      const gateGuard = await runLocalReview({
        mode: "branch",
        repo: dir,
        runId: "gate-guard",
        preparedInput: input(dir, "e", "f"),
        noCache: true,
        config: gateGuardConfig,
        runner: gateGuardRunner,
        state,
        stderr: (line) => stderr.push(line),
      });
      expect(gateGuard.exitCode).toBe(2);
      expect(gateGuard.plannedRuns).toBe(3);
      expect(gateGuardRunner.calls).toHaveLength(0);
      expect(state.getRun("gate-guard")).toMatchObject({ status: "refused", planned: 3 });
      expect(state.listOutputEvents("gate-guard").map(({ event }) => event.type)).toEqual([
        "run.started",
        "run.completed",
      ]);
      expect(started(state, "gate-guard").plan.review_runs).toBe(3);
      const jsonOutput: string[] = [];
      expect(state.listOutputEvents("gate-guard").at(-1)?.event).toMatchObject({
        type: "run.completed",
        exit_code: 2,
        stats: { refusal: { planned: 3, max: 1 } },
      });
      expect(stderr.join("\n")).toContain("Refusing");
      const gateGuardJsonState = await StateDb.open(":memory:");
      try {
        const gateGuardJson = await runLocalReview({
          mode: "branch",
          repo: dir,
          runId: "gate-guard-json",
          preparedInput: input(dir, "e", "f"),
          config: gateGuardConfig,
          runner: gateGuardRunner,
          state: gateGuardJsonState,
          outputFormat: "json",
          stdout: (line) => jsonOutput.push(line),
        });
        expect(JSON.parse(jsonOutput[0] ?? "{}").plan.review_runs).toBe(2);
        expect(gateGuardJson).toMatchObject({ exitCode: 2, plannedRuns: 4 });
        expect(gateGuardRunner.calls.map(({ agent }) => agent)).toEqual(["gate"]);
        // Logical work includes three skipped reviewer identities; only four runs are chargeable.
        expect(gateGuardJsonState.getRun("gate-guard-json")).toMatchObject({
          status: "refused",
          planned: 7,
          completed: 1,
          successful: 1,
          failed: 0,
        });
        const jsonStarted = started(gateGuardJsonState, "gate-guard-json");
        expect(jsonStarted.plan.review_runs).toBe(2);
        expect(jsonStarted.rerun?.chunks).toHaveLength(jsonStarted.plan.chunks);
        const jsonEvents = gateGuardJsonState.listOutputEvents("gate-guard-json").map(({ event }) => event);
        expect(jsonEvents.filter((event) => event.type.startsWith("run.")).map(({ type }) => type)).toEqual([
          "run.started",
          "run.completed",
        ]);
        const jsonCompleted = completed(gateGuardJsonState, "gate-guard-json");
        expect(jsonCompleted).toMatchObject({
          exit_code: 2,
          stats: { refusal: { planned: 4, max: 1, reason: "size" }, chunks_reused: 0, tasks_reused: 0 },
        });
        expect(jsonCompleted.stats.task_counts).toEqual({
          planned: 7,
          completed: 1,
          successful: 1,
          failed: 0,
        });
      } finally {
        gateGuardJsonState.close();
      }

      const shadowGuardRunner = new GateRunner(true);
      const shadowGuard = await runLocalReview({
        mode: "branch",
        repo: dir,
        runId: "shadow-guard",
        preparedInput: input(dir, "1", "2"),
        config: ConfigSchema.parse({
          ...base,
          review_explicit_overrides: ["samples"],
          review: { ...base.review, gate: "shadow", max_planned_runs: 1, samples: { correctness: 2 } },
        }),
        runner: shadowGuardRunner,
        state,
      });
      expect(shadowGuard.exitCode).toBe(2);
      expect(shadowGuardRunner.calls).toHaveLength(0);
      expect(
        state
          .listOutputEvents("shadow-guard")
          .filter(({ event }) => event.type.startsWith("run."))
          .map(({ event }) => event.type),
      ).toEqual(["run.started", "run.completed"]);
    } finally {
      state.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("no-state skips configured gate and decision calibration engines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-local-no-state-gate-"));
  const engine = join(dir, "user-engine");
  try {
    await Promise.all([
      writeFile(join(dir, "a.ts"), "one\ntwo\n"),
      writeFile(join(dir, "b.ts"), "one\ntwo\n"),
    ]);
    await mkdir(join(engine, "decisions"), { recursive: true });
    await Promise.all([
      writeFile(
        join(engine, "decisions/calibration.json"),
        JSON.stringify([
          {
            model: "decision-test",
            question: "gate",
            options: ["full", "light", "skip"],
            instructions_version: "1",
            temperature: 1,
          },
        ]),
      ),
    ]);
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], max_parallel: 1, gate: "on" },
    });
    const runner = new GateRunner(true);
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      preparedInput: input(dir),
      config,
      runner,
      noState: true,
      noCache: true,
    });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.filter(({ agent }) => agent === "gate")).toHaveLength(0);
    expect(runner.calls.filter(({ agent }) => agent === "reviewer")).toHaveLength(2);

    let decisionCalls = 0;
    await runLocalReview({
      mode: "branch",
      repo: dir,
      preparedInput: input(dir, "c", "d"),
      config: ConfigSchema.parse({
        ...config,
        decisions: { backend: "laya-http", gate: { mode: "active" } },
      }),
      decisionClient: {
        model: "decision-test",
        async decide() {
          decisionCalls++;
          return { answers: { gate: { probs: { full: 0, light: 0, skip: 1 } } }, latency_ms: 1 };
        },
      },
      runner,
      noState: true,
      noCache: true,
    });
    expect(decisionCalls).toBe(2);
    expect(runner.calls.filter(({ agent }) => agent === "gate")).toHaveLength(0);
    expect(runner.calls.filter(({ agent }) => agent === "reviewer")).toHaveLength(4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("active gate decisions route local off and shadow reviews", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-local-gate-decision-"));
  const calibrationDir = join(dir, "config");
  const state = await StateDb.open(join(dir, "state.sqlite"));
  try {
    await Promise.all([
      writeFile(join(dir, "a.ts"), "one\ntwo\n"),
      writeFile(join(dir, "b.ts"), "one\ntwo\n"),
    ]);
    await mkdir(join(calibrationDir, "decisions"), { recursive: true });
    await Promise.all([
      writeFile(
        join(calibrationDir, "decisions/calibration.json"),
        JSON.stringify([
          {
            model: "decision-test",
            question: "gate",
            options: ["full", "light", "skip"],
            instructions_version: "2",
            temperature: 1,
          },
        ]),
      ),
    ]);
    const decisionClient = {
      model: "decision-test",
      async decide() {
        return { answers: { gate: { probs: { full: 0, light: 0.95, skip: 0.05 } } }, latency_ms: 1 };
      },
    };
    for (const gate of ["off", "shadow"] as const) {
      const runId = `decision-${gate}`;
      const runner = new GateRunner(true);
      await runLocalReview({
        mode: "branch",
        repo: dir,
        runId,
        preparedInput: input(dir, gate === "off" ? "a" : "c", gate === "off" ? "b" : "d"),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], max_parallel: 1, gate },
          decisions: { backend: "laya-http", gate: { mode: "active" } },
        }),
        decisionClient,
        runner,
        state,
        configDir: calibrationDir,
        noCache: true,
      });
      expect(runner.calls.filter(({ agent }) => agent === "reviewer")).toHaveLength(1);
      expect(state.listGateRunDecisions(runId)).toEqual([
        expect.objectContaining({ path: "a.ts", treatment: "light", source: "decision" }),
        expect.objectContaining({ path: "b.ts", treatment: "light", source: "decision" }),
      ]);
    }
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});
