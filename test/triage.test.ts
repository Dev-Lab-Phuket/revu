import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ApplyTriageInput,
  applyTriage,
  proposeReject,
  recoverTriage,
  undoLastTriage,
} from "../src/feedback/triage.ts";
import {
  LearningStore,
  __learningTestHooks,
  assertLearningMutationLock,
  withMutationLock,
} from "../src/memory/learnings.ts";
import type { MemoryProvider } from "../src/memory/provider.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

const finding: Finding = {
  id: "finding",
  fingerprint: "a".repeat(40),
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/a.ts",
  line: 1,
  title: "title",
  body: "body",
  confidence: 1,
  verdict: "real",
};

test("recovery leaves another store pending and its owner later recovers and undoes exactly once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-triage-stores-"));
  const dbPath = join(dir, "state.sqlite");
  let db = await StateDb.open(dbPath);
  const a = new LearningStore(join(dir, "src/.revu/learnings.yaml"));
  const b = new LearningStore(join(dir, ".revu/learnings.yaml"));
  const retainedA: string[] = [];
  const retainedB: string[] = [];
  const findingB = { ...finding, id: "finding-B", fingerprint: "b".repeat(40) };
  try {
    for (const [id, mode, item] of [
      ["run", "scan", finding],
      ["branch", "branch", findingB],
    ] as const) {
      db.startRun({ id, repo: "owner/name", mode });
      db.retainOutcome("owner/name", item, "open");
      db.appendOutputEvent({
        type: "finding.added",
        ts: new Date().toISOString(),
        run_id: id,
        finding: item,
      });
    }
    // Simulate interruption immediately after the durable prepare transaction, before any claim/write.
    const inputA = { ...triageInput(db), requestId: "interrupted", sessionId: "scan-session" };
    const prepared = await withMutationLock(a.path, async (locked) => {
      const request = { ...inputA, learningStorePath: assertLearningMutationLock(locked) };
      return db.prepareTuiAction({ ...request, request }, locked);
    });
    expect(prepared.status).toBe("pending");
    const pendingBefore = db.listPendingTuiActions("owner/name");
    db.close();
    db = await StateDb.open(dbPath);
    const depsA = {
      db,
      learnings: a,
      repo: "owner/name",
      cwd: dir,
      memory: memoryFor((outcome) => retainedA.push(outcome)),
    };
    const depsB = { ...depsA, learnings: b, memory: memoryFor((outcome) => retainedB.push(outcome)) };
    const raw = (db as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
    const journal = JSON.parse(pendingBefore[0]?.request_json ?? "null") as {
      request: { learningStorePath?: string | undefined };
    };
    journal.request.learningStorePath = undefined;
    raw.run("UPDATE tui_actions SET request_json = ? WHERE id = ?", [
      JSON.stringify(journal),
      prepared.actionId,
    ]);
    expect(await recoverTriage(depsB)).toMatchObject({ status: "conflict", error: "learning store changed" });
    expect(await Bun.file(b.path).exists()).toBe(false);
    raw.run("UPDATE tui_actions SET request_json = ? WHERE id = ?", [
      pendingBefore[0]?.request_json,
      prepared.actionId,
    ]);
    expect(await recoverTriage(depsB)).toEqual({ status: "committed" });
    expect(db.listPendingTuiActions("owner/name")).toEqual(pendingBefore);
    expect(await Bun.file(a.path).exists()).toBe(false);
    const inputB: ApplyTriageInput = {
      ...inputA,
      requestId: "branch-action",
      sessionId: "branch-session",
      runId: "branch",
      findingId: findingB.id,
      finding: findingB,
      expectedRevision: 0,
    };
    expect((await applyTriage(depsB, inputB)).status).toBe("committed");
    expect((await undoLastTriage(depsB, { sessionId: "branch-session" })).status).toBe("committed");
    const bBefore = await Bun.file(b.path).text();
    expect((await recoverTriage(depsA)).status).toBe("committed");
    expect((await a.list()).map((record) => record.source.thread)).toEqual([`tui:${prepared.actionId}`]);
    expect(await Bun.file(b.path).text()).toBe(bBefore);
    expect(retainedA).toEqual(["rejected"]);
    expect(retainedB).toEqual(["rejected", "open"]);
    expect((await recoverTriage(depsA)).status).toBe("committed");
    expect(await a.list()).toHaveLength(1);
    expect(retainedA).toEqual(["rejected"]);
    expect((await undoLastTriage(depsA, { sessionId: "scan-session" })).status).toBe("committed");
    expect(await a.list()).toEqual([]);
    expect(db.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome).toBe("open");
    expect(await Bun.file(b.path).text()).toBe(bBefore);
    expect((await recoverTriage(depsB)).status).toBe("committed");
    expect(db.listPendingTuiActions("owner/name")).toEqual([]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("reject proposal remains editable and makes no writes", async () => {
  const proposal = await proposeReject({ finding, reason: "intentional", cwd: process.cwd() });
  expect(proposal).toEqual({
    reason: "intentional",
    candidate: { kind: "preference", statement: "intentional" },
  });
});

test("triage reuses journal request, records one learning, and undoes an already removed learning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-triage-"));
  const db = await StateDb.open(":memory:");
  const learnings = new LearningStore(join(dir, "learnings.yaml"));
  const retained: Array<{ outcome: string; context?: unknown }> = [];
  const deps = {
    db,
    learnings,
    repo: "owner/name",
    cwd: dir,
    memory: memoryFor((outcome, context) => retained.push({ outcome, context })),
  };
  try {
    db.startRun({ id: "run", repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", finding, "open");
    db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: "run", finding });
    const input = {
      requestId: "request",
      sessionId: "session",
      runId: "run",
      findingId: finding.id,
      expectedRevision: db.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome_revision ?? 0,
      author: "matt",
      finding,
      outcome: "rejected",
      learning: { kind: "preference", statement: "intentional" },
    } satisfies ApplyTriageInput;
    expect((await applyTriage(deps, input)).status).toBe("committed");
    expect((await applyTriage(deps, { ...input, reason: "changed caller payload" })).status).toBe("conflict");
    const [learning] = await learnings.list();
    expect(learning?.source.thread).toContain("tui:");
    expect(await learnings.list()).toHaveLength(1);
    if (!learning) throw new Error("learning missing");
    await learnings.remove(learning.id);
    expect((await undoLastTriage(deps, { sessionId: "session" })).status).toBe("committed");
    expect(db.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome).toBe("open");
    expect(retained).toMatchObject([
      {
        outcome: "rejected",
        context: { source: "tui", runId: "run", targetFingerprint: finding.fingerprint, phase: "apply" },
      },
      { outcome: "open", context: { source: "tui", phase: "undo" } },
    ]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("undo selects latest committed action when timestamps tie", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-triage-"));
  const db = await StateDb.open(":memory:");
  const learnings = new LearningStore(join(dir, "learnings.yaml"));
  const deps = { db, learnings, repo: "owner/name", cwd: dir, memory: memoryFor(() => {}) };
  try {
    db.startRun({ id: "run", repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", finding, "open");
    db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: "run", finding });
    const first = await applyTriage(deps, { ...triageInput(db), outcome: "accepted" });
    expect(first.status).toBe("committed");
    const second = await applyTriage(deps, { ...triageInput(db), outcome: "question" });
    expect(second.status).toBe("committed");
    if (!first.actionId || !second.actionId) throw new Error("action ids missing");

    const raw = (db as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
    const timestamp = "2026-01-01T00:00:00.000Z";
    raw.run("UPDATE tui_actions SET id = ?, updated_at = ? WHERE id = ?", [
      "z-first",
      timestamp,
      first.actionId,
    ]);
    raw.run("UPDATE tui_actions SET id = ?, updated_at = ? WHERE id = ?", [
      "a-second",
      timestamp,
      second.actionId,
    ]);
    raw.run("UPDATE findings SET outcome_action_id = ? WHERE outcome_action_id = ?", [
      "a-second",
      second.actionId,
    ]);

    expect((await undoLastTriage(deps, { sessionId: "session" })).actionId).toBe("a-second");
    expect(db.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome).toBe("accepted");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("pre-rename file fsync failure publishes no learning or outcome", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-triage-fsync-"));
  const db = await StateDb.open(join(dir, "state.sqlite"));
  const learnings = new LearningStore(join(dir, "learnings.yaml"));
  const retained: string[] = [];
  const deps = {
    db,
    learnings,
    repo: "owner/name",
    cwd: dir,
    memory: memoryFor((outcome) => retained.push(outcome)),
  };
  try {
    db.startRun({ id: "run", repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", finding, "open");
    db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: "run", finding });
    let beforeRename = false;
    __learningTestHooks.beforeRename = () => {
      beforeRename = true;
    };
    __learningTestHooks.fsync = (path) => {
      if (path !== dirname(learnings.path)) throw new Error("pre-rename fsync failed");
    };
    const receipt = await applyTriage(deps, triageInput(db));
    expect(receipt.status).toBe("failed");
    expect(beforeRename).toBe(false);
    expect(await learnings.list()).toEqual([]);
    expect(db.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome).toBe("open");
    expect(db.listPendingTuiActions("owner/name")[0]).toMatchObject({ phase: "aborted", cleanup_pending: 1 });
    expect(retained).toEqual([]);
  } finally {
    __learningTestHooks.fsync = undefined;
    __learningTestHooks.beforeRename = undefined;
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("post-rename directory fsync failure aborts, cleans exact intent, and never reapplies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-triage-fsync-"));
  const dbPath = join(dir, "state.sqlite");
  const db = await StateDb.open(dbPath);
  const learnings = new LearningStore(join(dir, "learnings.yaml"));
  const retained: string[] = [];
  const deps = {
    db,
    learnings,
    repo: "owner/name",
    cwd: dir,
    memory: memoryFor((outcome) => retained.push(outcome)),
  };
  try {
    db.startRun({ id: "run", repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", finding, "open");
    db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: "run", finding });
    let beforeRename = false;
    __learningTestHooks.beforeRename = () => {
      beforeRename = true;
    };
    __learningTestHooks.fsync = (path) => {
      if (path === dirname(learnings.path)) throw new Error("post-rename fsync failed");
    };
    const receipt = await applyTriage(deps, triageInput(db));
    expect(receipt.status).toBe("failed");
    expect(beforeRename).toBe(true);
    expect((await learnings.list()).map((learning) => learning.source.thread)).toHaveLength(1);
    expect(db.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome).toBe("open");
    expect(db.listPendingTuiActions("owner/name")[0]).toMatchObject({ phase: "aborted", cleanup_pending: 1 });
    expect(retained).toEqual([]);

    __learningTestHooks.fsync = undefined;
    db.close();
    const reopened = await StateDb.open(dbPath);
    const recovered = { ...deps, db: reopened, learnings: new LearningStore(learnings.path) };
    expect((await recoverTriage(recovered)).status).toBe("failed");
    expect(await recovered.learnings.list()).toEqual([]);
    expect(reopened.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome).toBe("open");
    expect(reopened.listPendingTuiActions("owner/name")).toEqual([]);
    expect((await recoverTriage(recovered)).status).toBe("committed");
    expect(retained).toEqual([]);
    reopened.close();
  } finally {
    __learningTestHooks.fsync = undefined;
    __learningTestHooks.beforeRename = undefined;
    try {
      db.close();
    } catch {}
    await rm(dir, { recursive: true, force: true });
  }
});

function triageInput(db: StateDb): ApplyTriageInput {
  return {
    requestId: crypto.randomUUID(),
    sessionId: "session",
    runId: "run",
    findingId: finding.id,
    expectedRevision: db.getTuiFinding({ runId: "run", findingId: finding.id })?.outcome_revision ?? 0,
    author: "matt",
    finding,
    outcome: "rejected",
    learning: { kind: "preference", statement: "intentional" },
  };
}

function memoryFor(retain: (outcome: string, context?: unknown) => void): MemoryProvider {
  return {
    name: "test",
    matchLearnings: async () => [],
    addLearning: async () => {},
    listLearnings: async () => [],
    removeLearning: async () => {},
    recordHit: async () => {},
    recall: async () => [],
    retainOutcome: async (_repo, _finding, outcome, _note, context) => {
      retain(outcome, context);
      return { retained: true, notes: [] };
    },
    check: async () => ({ ok: true, detail: "" }),
  };
}
