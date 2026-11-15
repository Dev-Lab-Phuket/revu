import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TriageCoordinator, createTriageCallbacks } from "../src/cli/tui-triage.ts";
import { chunkRerunManifest, chunkReviewInput } from "../src/input/chunk.ts";
import { LearningStore } from "../src/memory/learnings.ts";
import type { OutputEvent } from "../src/output/protocol.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding, ReviewInput } from "../src/types.ts";

const finding: Finding = {
  id: "finding-1",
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
const ref = { runId: "run-1", id: finding.id };

function fixture(receipts: { recover?: unknown; apply?: unknown; undo?: unknown } = {}) {
  const calls: Array<{ name: string; value?: unknown }> = [];
  const coordinator: TriageCoordinator = {
    async recover() {
      calls.push({ name: "recover" });
      const receipt = receipts.recover instanceof Promise ? await receipts.recover : receipts.recover;
      return (receipt ?? { status: "committed" }) as never;
    },
    async propose(input) {
      calls.push({ name: "propose", value: input });
      return { reason: input.reason, candidate: { kind: "preference", statement: input.reason } };
    },
    async apply(_deps, input) {
      calls.push({ name: "apply", value: input });
      return (receipts.apply ?? { status: "committed", actionId: "action", revision: 2 }) as never;
    },
    async undo(_deps, input) {
      calls.push({ name: "undo", value: input });
      return (receipts.undo ?? { status: "committed", actionId: "undo", revision: 3 }) as never;
    },
  };
  const state = {
    getRun: () => ({ id: "run-1", repo: "owner/name", pr: 0 }),
    listOutputEvents: () => [{ sequence: 1, event: { type: "finding.added", run_id: "run-1", finding } }],
    getTuiFinding: () => ({ fingerprint: finding.fingerprint, outcome: "question", outcome_revision: 7 }),
  } as never;
  return {
    calls,
    callbacks: createTriageCallbacks({
      state,
      triage: { cwd: "/repo" } as never,
      sessionId: "session-1",
      author: "matt",
      uuid: () => "generated-id",
      coordinator,
    }),
  };
}

test("loads outcome/revision and proposes without mutation", async () => {
  const { callbacks, calls } = fixture();
  expect(await callbacks.loadTriage(ref)).toEqual({ finding: ref, outcome: "question", revision: 7 });
  expect(await callbacks.proposeReject({ finding: ref, reason: "intentional" })).toEqual({
    reason: "intentional",
    candidate: { kind: "preference", statement: "intentional" },
  });
  expect(calls.map((call) => call.name)).toEqual(["recover", "propose"]);
});

test("shares recovery and retries failed recovery", async () => {
  let release: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const shared = fixture({ recover: pending });
  const loads = [shared.callbacks.loadTriage(ref), shared.callbacks.loadTriage(ref)];
  expect(shared.calls.map((call) => call.name)).toEqual(["recover"]);
  release();
  await Promise.all(loads);

  const failed = fixture({ recover: { status: "failed", error: "retry" } });
  await expect(failed.callbacks.loadTriage(ref)).rejects.toThrow("retry");
  await expect(failed.callbacks.loadTriage(ref)).rejects.toThrow("retry");
  expect(failed.calls.map((call) => call.name)).toEqual(["recover", "recover"]);
});

test("forwards triage mutations, confirmed proposal, request id, and undo", async () => {
  const { callbacks, calls } = fixture();
  const proposal = {
    reason: "intentional",
    candidate: { kind: "preference" as const, statement: "intentional" },
  };
  await callbacks.applyTriage({ finding: ref, outcome: "accepted", expectedRevision: 7 });
  await callbacks.applyTriage({
    finding: ref,
    outcome: "rejected",
    expectedRevision: 8,
    requestId: "same-id",
    proposal,
  });
  await callbacks.applyTriage({
    finding: ref,
    outcome: "question",
    expectedRevision: 9,
    requestId: "same-id",
  });
  await callbacks.undoLast({ finding: ref });
  expect(calls.map((call) => call.name)).toEqual(["recover", "apply", "apply", "apply", "undo"]);
  expect(calls[1]?.value).toMatchObject({
    requestId: "generated-id",
    sessionId: "session-1",
    author: "matt",
    outcome: "accepted",
  });
  expect(calls[2]?.value).toMatchObject({
    requestId: "same-id",
    learning: proposal.candidate,
    reason: proposal.reason,
  });
  expect(calls[3]?.value).toMatchObject({ requestId: "same-id", outcome: "question" });
  expect(calls[4]?.value).toMatchObject({ sessionId: "session-1" });
});

test("propagates backend conflicts and failures unchanged", async () => {
  const conflict = fixture({
    apply: { status: "conflict", actionId: "pending", revision: 11, error: "stale" },
  });
  expect(
    await conflict.callbacks.applyTriage({ finding: ref, outcome: "accepted", expectedRevision: 7 }),
  ).toEqual({
    status: "conflict",
    actionId: "pending",
    refreshedRevision: 11,
    message: "stale",
  });
  expect(conflict.calls.map((call) => call.name)).toEqual(["recover", "apply"]);

  const failure = fixture({ undo: { status: "failed", actionId: "undo", error: "no action" } });
  expect(await failure.callbacks.undoLast({ finding: ref })).toEqual({
    status: "failed",
    actionId: "undo",
    message: "no action",
  });
});

test("maps authoritative undo target and restored outcome", async () => {
  const { callbacks } = fixture({
    undo: {
      status: "committed",
      actionId: "undo",
      runId: "run-A",
      findingId: "finding-A",
      repo: "owner/name",
      pr: 42,
      fingerprint: "b".repeat(40),
      outcome: "accepted",
    },
  });
  expect(await callbacks.undoLast({ finding: ref })).toMatchObject({
    status: "committed",
    affected: {
      runId: "run-A",
      findingId: "finding-A",
      repo: "owner/name",
      pr: 42,
      fingerprint: "b".repeat(40),
      restoredOutcome: "accepted",
    },
  });
});

test("normalizes authoritative null undo outcome to open", async () => {
  const { callbacks } = fixture({
    undo: { status: "committed", runId: "run-A", findingId: "finding-A", outcome: null },
  });
  expect(await callbacks.undoLast({ finding: ref })).toMatchObject({
    affected: { runId: "run-A", findingId: "finding-A", restoredOutcome: "open" },
  });
});

test("rejection preserves source:tui context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-tui-"));
  const db = await StateDb.open(":memory:");
  const retained: unknown[] = [];
  try {
    db.startRun({ id: ref.runId, repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", finding, "open");
    db.appendOutputEvent({
      type: "finding.added",
      ts: new Date().toISOString(),
      run_id: ref.runId,
      finding,
    });
    const callbacks = createTriageCallbacks({
      state: db,
      triage: {
        cwd: dir,
        learnings: new LearningStore(join(dir, "learnings.yaml")),
        memory: {
          retainOutcome: async (...args: unknown[]) => {
            retained.push(args);
            return { retained: true, notes: [] };
          },
        } as never,
      },
      sessionId: "session-1",
      author: "matt",
      uuid: () => "request-1",
    });
    await callbacks.applyTriage({
      finding: ref,
      outcome: "rejected",
      expectedRevision: 0,
      proposal: { reason: "intentional", candidate: { kind: "preference", statement: "intentional" } },
    });
    expect(retained[0]).toMatchObject([
      "owner/name",
      finding,
      "rejected",
      undefined,
      { source: "tui", author: "matt", runId: ref.runId, targetFingerprint: finding.fingerprint },
    ]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("local branch triage persists accept, reject, question, and undo through the TUI adapter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-local-triage-"));
  const path = join(dir, "state.db");
  const retained: unknown[] = [];
  let db = await StateDb.open(path);
  const learnings = new LearningStore(join(dir, "learnings.yaml"));
  const callbacks = () =>
    createTriageCallbacks({
      state: db,
      triage: {
        cwd: dir,
        learnings,
        memory: {
          retainOutcome: async (...args: unknown[]) => {
            retained.push(args);
            return { retained: true, notes: [] };
          },
        } as never,
      },
      sessionId: "local-session",
      author: "matt",
      uuid: () => crypto.randomUUID(),
    });
  try {
    db.startRun({ id: ref.runId, repo: "owner/name", mode: "branch" });
    db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: ref.runId, finding });
    await callbacks().applyTriage({ finding: ref, outcome: "accepted", expectedRevision: 0 });
    expect(db.getTuiFinding({ runId: ref.runId, findingId: finding.id })).toMatchObject({
      outcome: "accepted",
      outcome_revision: 1,
    });
    db.close();

    db = await StateDb.open(path);
    await callbacks().applyTriage({
      finding: ref,
      outcome: "rejected",
      expectedRevision: 1,
      proposal: { reason: "intentional", candidate: { kind: "preference", statement: "intentional" } },
    });
    expect(db.getTuiFinding({ runId: ref.runId, findingId: finding.id })).toMatchObject({
      outcome: "rejected",
      outcome_revision: 2,
    });
    expect(await learnings.list()).toMatchObject([{ source: { thread: expect.stringContaining("tui:") } }]);
    db.close();

    db = await StateDb.open(path);
    await callbacks().applyTriage({ finding: ref, outcome: "question", expectedRevision: 2 });
    expect(db.getTuiFinding({ runId: ref.runId, findingId: finding.id })).toMatchObject({
      outcome: "question",
      outcome_revision: 3,
    });
    db.close();

    db = await StateDb.open(path);
    expect(await callbacks().undoLast({ finding: ref })).toMatchObject({
      status: "committed",
      affected: { runId: ref.runId, findingId: finding.id, restoredOutcome: "rejected" },
    });
    expect(db.getTuiFinding({ runId: ref.runId, findingId: finding.id })).toMatchObject({
      outcome: "rejected",
      outcome_revision: 4,
    });
    const raw = (db as unknown as { db: { query(sql: string): { get(...args: unknown[]): unknown } } }).db;
    expect(
      raw
        .query("SELECT pr, comment_id FROM findings WHERE repo = ? AND fingerprint = ?")
        .get("owner/name", finding.fingerprint),
    ).toEqual({ pr: 0, comment_id: null });
    expect(retained).toMatchObject([
      ["owner/name", finding, "accepted", undefined, { source: "tui", runId: ref.runId }],
      ["owner/name", finding, "rejected", undefined, { source: "tui", runId: ref.runId }],
      ["owner/name", finding, "question", undefined, { source: "tui", runId: ref.runId }],
      ["owner/name", finding, "rejected", undefined, { source: "tui", runId: ref.runId, phase: "undo" }],
    ]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function git(dir: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: dir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(err || "git failed");
  return out.trim();
}

test("classifies recorded rejects from isolated source and cleans every runner exit", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-triage-repo-"));
  try {
    await git(repo, ["init"]);
    await git(repo, ["config", "user.email", "a@b.c"]);
    await git(repo, ["config", "user.name", "A"]);
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src/a.ts"), "base\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "base"]);
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await writeFile(join(repo, "src/a.ts"), "changed\n");
    await symlink("/etc/passwd", join(repo, "src/linked.ts"));
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "change"]);
    const head = await git(repo, ["rev-parse", "HEAD"]);
    const input: ReviewInput = {
      repo: "owner/repo",
      cwd: repo,
      mode: "branch",
      base_sha: base,
      head_sha: head,
      changed_files: ["src/a.ts"],
      hunks: [{ file: "src/a.ts", new_start: 1, new_lines: 1, added_lines: [1], text: "@@ -1 +1 @@" }],
    };
    const [chunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
    if (!chunk) throw new Error("missing chunk");
    const manifest = chunkRerunManifest(chunk);
    const cases = [
      { finding, ruleText: undefined, excerpt: "changed" },
      {
        finding: { ...finding, source: "security", kind: "security", title: "security title" },
        ruleText: undefined,
        excerpt: "changed",
      },
      {
        finding: { ...finding, rule_id: "rule-1" },
        ruleText: "Use the required helper.",
        excerpt: "changed",
      },
      { finding: { ...finding, file: "missing.ts" }, ruleText: undefined, excerpt: "missing" },
      { finding: { ...finding, file: "../escape.ts" }, ruleText: undefined, excerpt: "missing" },
      { finding: { ...finding, file: "src/linked.ts" }, ruleText: undefined, excerpt: "missing" },
    ];
    for (const current of cases) {
      const events = [
        {
          sequence: 1,
          event: {
            type: "run.started",
            ts: "now",
            run_id: ref.runId,
            mode: "branch",
            repo: "owner/repo",
            profile: "standard",
            reason: "test",
            plan: {
              chunks: 1,
              reviewers: [],
              samples: { correctness: 0, guidelines: 0, security: 0 },
              review_runs: 0,
            },
            rerun: { chunks: [manifest] },
          },
        },
        {
          sequence: 2,
          event: {
            type: "finding.added",
            ts: "now",
            run_id: ref.runId,
            finding: current.finding,
            ...(current.ruleText ? { rule_text: current.ruleText } : {}),
            chunk_id: chunk.chunk.id,
            manifest_digest: manifest.source.digest,
          },
        },
      ] as { sequence: number; event: OutputEvent }[];
      for (const result of ["not json", undefined]) {
        const calls: Array<{ cwd: string; model?: string; prompt: string }> = [];
        const runner = {
          name: "test",
          check: async () => ({ ok: true, detail: "ok" }),
          run: async (opts: { cwd: string; model?: string; prompt: string }) => {
            calls.push(opts);
            if (result === undefined) throw new Error("runner failed");
            return {
              text: result,
              tokens_est: 0,
              steps: 1,
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            };
          },
        };
        const callbacks = createTriageCallbacks({
          state: {
            getRun: () => ({ id: ref.runId, repo: "owner/repo", pr: 0 }),
            getTuiFinding: () => null,
            listOutputEvents: () => events,
            listPendingTuiActions: () => [],
          } as never,
          triage: {
            cwd: repo,
            runner,
            model: "openai/configured",
            learnings: new LearningStore(join(repo, "learnings.yaml")),
            memory: {} as never,
          } as never,
        });
        await callbacks.proposeReject({ finding: ref, reason: "intentional because compatibility" });
        const call = calls[0];
        expect(call?.cwd).not.toBe(repo);
        expect(call?.cwd).toContain("revu-rerun-");
        expect(call?.model).toBe("openai/configured");
        expect(call?.prompt).toContain("intentional because compatibility");
        expect(call?.prompt).toContain(current.finding.title);
        expect(call?.prompt).toContain(current.finding.body);
        expect(call?.prompt).toContain(`${current.finding.source}/${current.finding.kind}`);
        expect(call?.prompt).toContain(`${current.finding.file}:${current.finding.line}`);
        expect(call?.prompt).toContain(current.excerpt);
        if (current.ruleText) expect(call?.prompt).toContain(current.ruleText);
        else expect(call?.prompt).not.toContain("Matched rule:");
        if (current.finding.rule_id) expect(call?.prompt).toContain(current.finding.rule_id);
        await expect(stat(call?.cwd ?? repo)).rejects.toThrow();
      }
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("does not call classifier for unavailable recorded input", async () => {
  let called = false;
  const callbacks = createTriageCallbacks({
    state: {
      getRun: () => ({ id: ref.runId, repo: "owner/repo", pr: 0 }),
      getTuiFinding: () => null,
      listOutputEvents: () => [
        { sequence: 1, event: { type: "run.started", run_id: ref.runId, rerun: { chunks: [] } } },
        { sequence: 2, event: { type: "finding.added", run_id: ref.runId, finding, rule_text: "rule" } },
      ],
      listPendingTuiActions: () => [],
    } as never,
    triage: {
      cwd: "/repo",
      runner: {
        run: async () => {
          called = true;
          throw new Error("must not run");
        },
      },
      learnings: new LearningStore(join(tmpdir(), "revu-tui-unused.yaml")),
      memory: {} as never,
    } as never,
  });
  await expect(callbacks.proposeReject({ finding: ref, reason: "intentional" })).rejects.toThrow(
    "rerun input unavailable",
  );
  expect(called).toBe(false);
});
