import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import { HindsightClient, type RecallHit } from "../src/memory/hindsight.ts";
import { LearningStore } from "../src/memory/learnings.ts";
import { buildMemoryProvider } from "../src/providers.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";
import { withTestLearningLock } from "./helpers/learning-lock.ts";

const repo = "owner/repo";
const run = "projection-run";
const nonTui: RecallHit = { id: "plain", text: "ordinary history", score: 1, tags: [], source: "review" };

test("Hindsight provider exposes only authoritative current TUI projections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-hindsight-projection-"));
  const state = await StateDb.open(":memory:");
  const store = new LearningStore(join(await realpath(dir), "learnings.yaml"));
  let hits: RecallHit[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__repo",
    fetch: async (_url, init) =>
      Response.json({ results: hits.slice(0, (JSON.parse(String(init?.body)) as { limit: number }).limit) }),
  });
  const memory = buildMemoryProvider(
    ConfigSchema.parse({ memory: { provider: "hindsight" } }),
    repo,
    dir,
    undefined,
    { state, learningStore: store, hindsightClient: client },
  );
  try {
    state.startRun({ id: run, repo, mode: "branch" });
    const first = await commit(state, store, "a".repeat(40));
    const stale = Array.from({ length: 5 }, (_, index) => ({
      ...tui({ actionId: `stale-${index}`, target: `stale-${index}`.padEnd(40, "0") }),
      text: `stale ${index}`,
    }));
    hits = [...stale, nonTui, tui(first)];
    expect((await memory.recall(repo, ["q"])).map((hit) => hit.id)).toEqual(["plain", first.actionId]);

    const undo = await withTestLearningLock(store, (locked) =>
      state.prepareTuiUndo(first.actionId, "session", 1, locked),
    );
    expect(undo.status).toBe("pending");
    expect(
      (
        await withTestLearningLock(store, (locked) =>
          state.commitTuiUndo(first.actionId, undo.claimToken, locked),
        )
      ).status,
    ).toBe("committed");
    hits = [tui(first)];
    expect(await memory.recall(repo, ["q"])).toEqual([]);

    const superseded = await commit(state, store, "b".repeat(40));
    const current = await commit(state, store, "b".repeat(40), 1, false);
    hits = [tui(superseded), tui(current)];
    expect((await memory.recall(repo, ["q"])).map((hit) => hit.id)).toEqual([current.actionId]);

    const replaced = await commit(state, store, "c".repeat(40));
    state.retainOutcome(repo, finding("c".repeat(40)), "accepted");
    const independent = await commit(state, store, "d".repeat(40));
    hits = [tui(current), tui(independent)];
    expect((await memory.recall(repo, ["q"])).map((hit) => hit.id).sort()).toEqual(
      [current.actionId, independent.actionId].sort(),
    );
    expect(await memory.recall("other/repo", ["q"])).toEqual([]);

    state.retainOutcome(repo, finding("e".repeat(40)), "question");
    const prepared = await withTestLearningLock(store, (locked) =>
      state.prepareTuiAction(request("e".repeat(40), 0, store.path), locked),
    );
    if (!prepared.actionId) throw new Error("missing prepared action");
    const actionId = prepared.actionId;
    const claimToken = await withTestLearningLock(store, (locked) => state.claimTuiAction(actionId, locked));
    if (!claimToken) throw new Error("missing action claim");
    expect(
      (await withTestLearningLock(store, (locked) => state.abortTuiAction(actionId, claimToken, locked)))
        .status,
    ).toBe("failed");
    state.retainOutcome(repo, finding("e".repeat(40)), "accepted");
    hits = [
      tui(replaced),
      tui({ actionId: prepared.actionId, target: "e".repeat(40) }),
      { ...tui(independent), id: "wrong-run", tags: tags(independent, "apply", "other-run") },
      {
        ...tui(independent),
        id: "wrong-action",
        tags: tags(independent).map((tag) => (tag.startsWith("action:") ? "action:other" : tag)),
      },
      { ...tui(independent), id: "wrong-target", tags: tags(independent, "apply", run, "f".repeat(40)) },
      { ...tui(independent), id: "missing-tags", tags: ["source:tui", "phase:apply"] },
      nonTui,
    ];
    expect((await memory.recall(repo, ["q"])).map((hit) => hit.id)).toEqual(["plain"]);
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("provider fails closed for TUI hits without state and leaves file memory unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-hindsight-projection-"));
  let hits: RecallHit[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__repo",
    fetch: async () => Response.json({ results: hits }),
  });
  const store = new LearningStore(join(dir, "learnings.yaml"));
  try {
    const hindsight = buildMemoryProvider(
      ConfigSchema.parse({ memory: { provider: "hindsight" } }),
      repo,
      dir,
      undefined,
      { learningStore: store, hindsightClient: client },
    );
    hits = [tui({ actionId: "action", target: "a".repeat(40) }), nonTui];
    expect((await hindsight.recall(repo, ["q"])).map((hit) => hit.id)).toEqual(["plain"]);
    expect(
      buildMemoryProvider(ConfigSchema.parse({}), repo, dir, undefined, { learningStore: store }).name,
    ).toBe("file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function commit(
  state: StateDb,
  store: LearningStore,
  target: string,
  expectedRevision = 0,
  retain = true,
) {
  if (retain) state.retainOutcome(repo, finding(target), "question");
  const prepared = await withTestLearningLock(store, (locked) =>
    state.prepareTuiAction(request(target, expectedRevision, store.path), locked),
  );
  if (!prepared.actionId) throw new Error("missing prepared action");
  const actionId = prepared.actionId;
  const claimToken = await withTestLearningLock(store, (locked) => state.claimTuiAction(actionId, locked));
  if (!claimToken) throw new Error("missing action claim");
  expect(
    (await withTestLearningLock(store, (locked) => state.commitTuiAction(actionId, claimToken, locked)))
      .status,
  ).toBe("committed");
  return { actionId: prepared.actionId, target };
}

function request(target: string, expectedRevision: number, learningStorePath: string) {
  return {
    requestId: crypto.randomUUID(),
    sessionId: "session",
    runId: run,
    findingId: target,
    author: "matt",
    outcome: "accepted" as const,
    expectedRevision,
    learningStorePath,
  };
}

function tui(value: { actionId: string; target: string }): RecallHit {
  return { id: value.actionId, text: "TUI projection", score: 1, tags: tags(value), source: "review" };
}

function tags(
  value: { actionId: string; target: string },
  phase = "apply",
  runId = run,
  target = value.target,
): string[] {
  return [
    "source:tui",
    `target:${target}`,
    `action:${value.actionId}`,
    `run:${runId}`,
    `phase:${phase}`,
    "outcome:accepted",
    "retention:2",
  ];
}

function finding(fingerprint: string): Finding {
  return {
    id: fingerprint,
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 1,
    title: "Bug",
    body: "body",
    confidence: 1,
    fingerprint,
    verdict: "real",
  };
}
