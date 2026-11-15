import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { JsonEventSink, type OutputEvent } from "../src/output/protocol.ts";
import { StateDb } from "../src/state/db.ts";
import { initialTuiState, reduceEvent, replayEvents, replayStoredEvents } from "../src/tui/events.ts";

const plan = {
  chunks: 1,
  reviewers: ["correctness"] as const,
  samples: { correctness: 1, guidelines: 0, security: 0 },
  review_runs: 2,
};

function event(type: OutputEvent["type"], value: Record<string, unknown> = {}): OutputEvent {
  return { type, ts: "2026-09-06T00:00:00.000Z", run_id: "parity", ...value } as OutputEvent;
}

type TaskEvent = Extract<OutputEvent, { type: "task.completed" }>;

function task(value: Omit<TaskEvent, "type" | "ts" | "run_id">): TaskEvent {
  return event("task.completed", value) as TaskEvent;
}

describe("TUI events", () => {
  test("reduces recorded stream-json into screen state", async () => {
    const events = (await readFile("test/fixtures/tui/stream.jsonl", "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as OutputEvent);
    expect(replayEvents(events)).toMatchObject({
      run: { run_id: "run-1", profile: "standard" },
      stages: { review: { state: "completed", duration_ms: 100, counts: { findings: 1 } } },
      review: { completed: 1, total: 1 },
      verifier: { completed: 0, total: 0 },
      findings: [{ file: "src/a.ts", line: 7, severity: "high" }],
      terminal: { type: "run.completed", exit_code: 0 },
    });
  });

  test("retains task fields and keeps reviewer and verifier progress separate", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    const first = task({
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      duration_ms: 12,
      findings_n: 1,
      completed: 1,
      total: 2,
      usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
      cost_usd: 0.01,
      tokens_est: 3,
      cached_input_tokens: 4,
      remaining_est_ms: 50,
    });
    const second = task({
      reviewer: "correctness",
      chunk: 2,
      sample: 2,
      duration_ms: 13,
      findings_n: 0,
      completed: 2,
      total: 2,
      usage: { input: 7, cache_read: 8, cache_write: 9, output: 10, reasoning: 11, turns: 12 },
      cost_usd: null,
      tokens_est: 5,
      cached_input_tokens: 6,
      remaining_est_ms: 25,
    });
    const verifier = task({
      reviewer: "verifier",
      chunk: 1,
      sample: 1,
      duration_ms: 14,
      findings_n: 1,
      completed: 1,
      total: 1,
      usage: { input: 13, cache_read: 14, cache_write: 15, output: 16, reasoning: 17, turns: 18 },
      cost_usd: null,
      tokens_est: 7,
      cached_input_tokens: 8,
      remaining_est_ms: 0,
    });
    let state = reduceEvent(initialTuiState(), started);
    expect(state.review).toEqual({ completed: 0, total: 2 });
    state = reduceEvent(state, first);
    state = reduceEvent(state, second);
    expect(state.review).toEqual({ completed: 2, total: 2 });
    expect(state.verifier).toEqual({ completed: 0, total: 0 });
    expect(state.tasks).toEqual([first, second]);
    state = reduceEvent(state, verifier);
    expect(state.verifier).toEqual({ completed: 1, total: 1 });
    expect(state.review).toEqual({ completed: 2, total: 2 });
    expect(state.tasks).toEqual([first, second, verifier]);
  });

  test("retains gate tasks without changing verifier progress", () => {
    const started = event("run.started", {
      mode: "pr",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    const base = {
      reviewer: "verifier" as const,
      chunk: 1,
      sample: 1,
      duration_ms: 0,
      findings_n: 0,
      completed: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      cost_usd: 0,
      tokens_est: 0,
      remaining_est_ms: 0,
    };
    const gate = task({ ...base, total: 2, chunk_id: "gate", classification: "gate" });
    const verifier = task({ ...base, total: 1 });

    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(state, gate);
    state = reduceEvent(state, verifier);

    expect(state.tasks).toEqual([gate, verifier]);
    expect(state.verifier).toEqual({ completed: 1, total: 1 });
  });

  test("sink persistence replays nontrivial live state exactly", async () => {
    const db = await StateDb.open(":memory:");
    const lines: string[] = [];
    const sink = new JsonEventSink({
      runId: "parity",
      now: () => "2026-09-06T00:00:00.000Z",
      write: (line) => lines.push(line),
      persist: (item) => db.appendOutputEvent(item),
    });
    try {
      sink.emit(
        event("run.started", {
          mode: "branch",
          repo: "owner/repo",
          profile: "standard",
          reason: "test",
          plan,
        }),
      );
      sink.emit(event("stage.started", { stage: "review" }));
      sink.emit(
        event("finding.added", {
          finding: {
            id: "f",
            source: "correctness",
            kind: "bug",
            severity: "high",
            file: "src/a.ts",
            line: 7,
            title: "T",
            body: "B",
            confidence: 1,
            fingerprint: "a".repeat(40),
            verdict: "real",
          },
        }),
      );
      sink.emit(
        event("task.completed", {
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          duration_ms: 12,
          findings_n: 1,
          completed: 1,
          total: 2,
          tokens_est: 3,
          remaining_est_ms: 50,
          usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
          cost_usd: 0.01,
        }),
      );
      sink.emit(
        event("task.completed", {
          reviewer: "correctness",
          chunk: 2,
          sample: 2,
          duration_ms: 13,
          findings_n: 0,
          completed: 2,
          total: 3,
          tokens_est: 4,
          remaining_est_ms: 25,
          usage: { input: 7, cache_read: 8, cache_write: 9, output: 10, reasoning: 11, turns: 12 },
          cost_usd: null,
        }),
      );
      sink.emit(
        event("task.completed", {
          reviewer: "verifier",
          chunk: 1,
          sample: 1,
          duration_ms: 14,
          findings_n: 1,
          completed: 3,
          total: 3,
          tokens_est: 5,
          remaining_est_ms: 0,
          usage: { input: 13, cache_read: 14, cache_write: 15, output: 16, reasoning: 17, turns: 18 },
          cost_usd: 0.02,
        }),
      );
      sink.emit(event("stage.completed", { stage: "review", duration_ms: 39, counts: { findings: 1 } }));
      sink.emit(
        event("run.completed", { stats: { findings_n: 1, tokens_est: 12, cost_usd: null }, exit_code: 1 }),
      );
      const live = replayEvents(lines.map((line) => JSON.parse(line) as OutputEvent));
      const stored = db.listOutputEvents("parity");
      expect(stored.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(replayStoredEvents(stored)).toEqual(live);
      expect(live).toMatchObject({
        review: { completed: 2, total: 3 },
        verifier: { completed: 3, total: 3 },
        terminal: { exit_code: 1 },
        findings: [{ fingerprint: "a".repeat(40) }],
      });
    } finally {
      db.close();
    }
  });

  test("replay preserves completed refusal, failure, and abort facts", async () => {
    for (const terminal of [
      event("run.completed", { stats: { findings_n: 0 }, exit_code: 2 }),
      event("run.failed", { error: "exact failure", stats: { findings_n: 0 } }),
      event("run.failed", { status: "aborted", error: "exact abort", stats: { findings_n: 0 } }),
    ]) {
      const state = replayEvents([
        event("run.started", {
          mode: "branch",
          repo: "owner/repo",
          profile: "standard",
          reason: "test",
          plan,
        }),
        terminal,
      ]);
      expect(state.terminal).toEqual(terminal as typeof state.terminal);
    }
  });

  test("ignores standalone ask completion events", () => {
    const state = initialTuiState();
    expect(
      reduceEvent(
        state,
        event("ask.completed", {
          status: "completed",
          pr: 1,
          answer: "answer",
          citations: [],
          dropped_citations: 0,
          uncited: true,
          answer_truncated: false,
          limitations: [],
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
          cost_usd: 0,
          cost_complete: false,
          exit_code: 0,
        }),
      ),
    ).toBe(state);
  });

  test("aggregates semantic reviewer tasks by task ID and keeps verifier progress separate", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: { ...plan, review_runs: 3 },
    });
    const base = {
      chunk: 1,
      sample: 1,
      duration_ms: 0,
      findings_n: 0,
      completed: 1,
      total: 3,
      remaining_est_ms: 0,
    };
    const correctness = task({ ...base, reviewer: "correctness", task_id: "correctness:1" });
    const verifier = task({ ...base, reviewer: "verifier", task_id: "verifier:1", total: 1 });
    const guidelines = task({ ...base, reviewer: "guidelines", task_id: "guidelines:1", completed: 2 });
    const security = task({ ...base, reviewer: "security", task_id: "security:1", completed: 3 });

    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(state, correctness);
    expect(state.review).toEqual({ completed: 1, total: 3 });
    state = reduceEvent(state, verifier);
    expect(state.verifier).toEqual({ completed: 1, total: 1 });
    expect(state.review).toEqual({ completed: 1, total: 3 });
    state = reduceEvent(state, guidelines);
    expect(state.review).toEqual({ completed: 2, total: 3 });
    state = reduceEvent(state, correctness);
    expect(state.review).toEqual({ completed: 2, total: 3 });
    state = reduceEvent(state, security);
    expect(state.review).toEqual({ completed: 3, total: 3 });
    expect(state.verifier).toEqual({ completed: 1, total: 1 });
    expect(state.tasks).toEqual([correctness, verifier, guidelines, security]);
  });

  test.each([2, 9])(
    "mixed verifier identities preserve live and replay progress across %i batches",
    (total) => {
      const successful = Array.from({ length: total - 1 }, (_, index) =>
        task({
          reviewer: "verifier",
          chunk: index + 1,
          sample: 1,
          duration_ms: 1,
          findings_n: 0,
          completed: index + 1,
          total,
          remaining_est_ms: 0,
        }),
      );
      const failed = task({
        reviewer: "verifier",
        sample: 1,
        duration_ms: 1,
        findings_n: 0,
        total,
        remaining_est_ms: 0,
        chunk: total,
        task_id: "verifier:fatal",
        completed: total,
        failed: true,
        failure: { stage: "verify", fatal_code: "auth", task_id: "verifier:fatal", model: "test/model" },
      });
      const terminal = event("run.failed", { error: "verifier stopped", failure: failed.failure });
      let live = successful.reduce(reduceEvent, initialTuiState());
      expect(live.verifier).toEqual({ completed: total - 1, total });
      live = reduceEvent(live, failed);
      expect(live.verifier).toEqual({ completed: total, total });
      expect(reduceEvent(live, failed)).toBe(live);
      live = reduceEvent(live, terminal);
      expect(live.verifier).toEqual({ completed: total, total });
      expect(live.review).toEqual({ completed: 0, total: 0 });
      expect(replayEvents([...successful, failed, terminal])).toEqual(live);
    },
  );

  test("terminal no-task_id events preserve progress floors", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: { ...plan, review_runs: 5 },
    });
    const completed = task({
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      duration_ms: 0,
      findings_n: 0,
      completed: 3,
      total: 5,
      remaining_est_ms: 0,
    });

    for (const type of ["task.failed", "task.skipped", "task.reused"] as const) {
      const events = [started, completed, event(type, { reviewer: "correctness", chunk: 2, sample: 1 })];
      const live = events.reduce(reduceEvent, initialTuiState());
      expect(live.review).toEqual({ completed: 3, total: 5 });
      expect(replayEvents(events)).toEqual(live);
    }
  });

  test("live reduce and replay project run.completed status and exact task_counts", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    const terminal = event("run.completed", {
      status: "partial",
      stats: { findings_n: 2, task_counts: { planned: 5, completed: 3, successful: 2, failed: 1 } },
      exit_code: 1,
    });
    const live = reduceEvent(reduceEvent(initialTuiState(), started), terminal);
    expect(live.terminal).toMatchObject({
      type: "run.completed",
      status: "partial",
      stats: { task_counts: { planned: 5, completed: 3, successful: 2, failed: 1 } },
    });
    const replayed = replayEvents([started, terminal]);
    expect(replayed).toEqual(live);
  });

  test("legacy run.completed without status or task_counts stays completed and display-compatible", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    const terminal = event("run.completed", { stats: { findings_n: 0 }, exit_code: 0 });
    const state = replayEvents([started, terminal]);
    expect(state.terminal).toMatchObject({ type: "run.completed" });
    expect((state.terminal as { status?: string }).status).toBeUndefined();
    expect(
      state.terminal && "stats" in state.terminal ? state.terminal.stats.task_counts : undefined,
    ).toBeUndefined();
  });

  test("missing terminal event stays incomplete, never partial or completed", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    const state = replayEvents([started]);
    expect(state.terminal).toBeUndefined();
  });

  test("heartbeat updates only the intended reviewer's live turns", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 12, max_turns: 40 }));
    expect(state.liveTurns).toEqual({ correctness: { reviewer: "correctness", turns: 12, max_turns: 40 } });
  });

  test("concurrent reviewer heartbeats stay separate, no cross-talk", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 5, max_turns: 40 }));
    state = reduceEvent(state, event("heartbeat", { reviewer: "guidelines", turns: 30, max_turns: 40 }));
    expect(state.liveTurns).toEqual({
      correctness: { reviewer: "correctness", turns: 5, max_turns: 40 },
      guidelines: { reviewer: "guidelines", turns: 30, max_turns: 40 },
    });
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 6, max_turns: 40 }));
    expect(state.liveTurns).toEqual({
      correctness: { reviewer: "correctness", turns: 6, max_turns: 40 },
      guidelines: { reviewer: "guidelines", turns: 30, max_turns: 40 },
    });
  });

  test("two concurrent tasks for the same reviewer, different task_id, coexist with independent turns", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(
      state,
      event("heartbeat", { reviewer: "correctness", task_id: "correctness:1", turns: 5, max_turns: 40 }),
    );
    state = reduceEvent(
      state,
      event("heartbeat", { reviewer: "correctness", task_id: "correctness:2", turns: 20, max_turns: 60 }),
    );
    expect(state.liveTurns).toEqual({
      "correctness:1": { reviewer: "correctness", turns: 5, max_turns: 40 },
      "correctness:2": { reviewer: "correctness", turns: 20, max_turns: 60 },
    });
    state = reduceEvent(
      state,
      event("heartbeat", { reviewer: "correctness", task_id: "correctness:1", turns: 6, max_turns: 40 }),
    );
    expect(state.liveTurns).toEqual({
      "correctness:1": { reviewer: "correctness", turns: 6, max_turns: 40 },
      "correctness:2": { reviewer: "correctness", turns: 20, max_turns: 60 },
    });
  });

  test("heartbeat missing turns or reviewer fields is a no-op for live turns", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 5, max_turns: 40 }));
    state = reduceEvent(state, event("heartbeat", {}));
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness" }));
    state = reduceEvent(state, event("heartbeat", { turns: 9, max_turns: 40 }));
    expect(state.liveTurns).toEqual({ correctness: { reviewer: "correctness", turns: 5, max_turns: 40 } });
  });

  test("task completion clears live turns for that reviewer only (legacy, no task_id)", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 5, max_turns: 40 }));
    state = reduceEvent(state, event("heartbeat", { reviewer: "guidelines", turns: 30, max_turns: 40 }));
    state = reduceEvent(
      state,
      task({
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        duration_ms: 1,
        findings_n: 0,
        completed: 1,
        total: 2,
        remaining_est_ms: 0,
      }),
    );
    expect(state.liveTurns).toEqual({ guidelines: { reviewer: "guidelines", turns: 30, max_turns: 40 } });
  });

  test("completing one of two same-reviewer tasks by task_id leaves the sibling untouched", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(
      state,
      event("heartbeat", { reviewer: "correctness", task_id: "correctness:1", turns: 5, max_turns: 40 }),
    );
    state = reduceEvent(
      state,
      event("heartbeat", { reviewer: "correctness", task_id: "correctness:2", turns: 20, max_turns: 60 }),
    );
    state = reduceEvent(
      state,
      task({
        reviewer: "correctness",
        task_id: "correctness:1",
        chunk: 1,
        sample: 1,
        duration_ms: 1,
        findings_n: 0,
        completed: 1,
        total: 2,
        remaining_est_ms: 0,
      }),
    );
    expect(state.liveTurns).toEqual({
      "correctness:2": { reviewer: "correctness", turns: 20, max_turns: 60 },
    });
  });

  test("retry clears stale live turns for the retried reviewer (legacy fallback)", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 38, max_turns: 40 }));
    state = reduceEvent(state, event("retry", { reviewer: "correctness", attempt: 2, reason: "timeout" }));
    expect(state.liveTurns).toEqual({});
    expect(state.retries).toBe(1);
  });

  test("retry without task_id only clears the legacy reviewer-keyed entry, not sibling task-id-keyed entries", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    let state = reduceEvent(initialTuiState(), started);
    state = reduceEvent(
      state,
      event("heartbeat", { reviewer: "correctness", task_id: "correctness:1", turns: 38, max_turns: 40 }),
    );
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 10, max_turns: 40 }));
    state = reduceEvent(state, event("retry", { reviewer: "correctness", attempt: 2, reason: "timeout" }));
    expect(state.liveTurns).toEqual({
      "correctness:1": { reviewer: "correctness", turns: 38, max_turns: 40 },
    });
  });

  test("replayed heartbeat after a terminal event cannot resurrect live turns", () => {
    const started = event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    const terminal = event("run.completed", { stats: { findings_n: 0 }, exit_code: 0 });
    const lateHeartbeat = event("heartbeat", { reviewer: "correctness", turns: 39, max_turns: 40 });
    const state = replayEvents([started, terminal, lateHeartbeat]);
    expect(state.liveTurns).toEqual({});
    expect(state.terminal).toMatchObject({ type: "run.completed" });
  });

  test("ignores documentation events, including untrusted replay payloads", () => {
    const state = replayEvents([
      event("documentation.updated", {
        documentation: {
          schema_version: 1,
          enabled: true,
          citations: [],
          evidence: [],
          omitted: { citations: 0, evidence: 0 },
          error: "raw response",
        },
      }),
    ]);
    expect(state).toEqual(initialTuiState());
  });
});
