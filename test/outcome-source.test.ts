import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, defaultConfigDir } from "../src/config.ts";
import { runFeedback } from "../src/feedback/threads.ts";
import type { Runner } from "../src/runner/runner.ts";
import { type PostedFinding, StateDb } from "../src/state/db.ts";
import type { PrInfo, ReviewThread, ThreadComment, VcsProvider } from "../src/vcs/provider.ts";
import { withTestLearningLock, withTestLearningStore } from "./helpers/learning-lock.ts";

const repo = "owner/repo";
const fp = (value: string) => value.repeat(40);
const config = ConfigSchema.parse({
  models: { classifier: "classifier" },
  repos: [{ path: process.cwd(), learnings: "repo", teachers: ["alice"] }],
});

async function writeReplyCalibration(): Promise<string> {
  const path = join(defaultConfigDir(), "decisions", "calibration.json");
  await mkdir(join(defaultConfigDir(), "decisions"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify([
      {
        model: "laya-http",
        question: "reply",
        options: ["accepted", "fixed", "instruction", "open", "question", "rejected"],
        instructions_version: "2",
        temperature: 1,
      },
    ]),
  );
  return path;
}

function finding(fingerprint: string): PostedFinding {
  return {
    finding: {
      id: fingerprint,
      fingerprint,
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "a.ts",
      line: 1,
      title: "finding",
      body: "body",
      confidence: 1,
      verdict: "real",
    },
    comment_id: `c-${fingerprint[0]}`,
    thread_id: `t-${fingerprint[0]}`,
  };
}

async function seeded(path: string, fingerprint = fp("a")) {
  const db = await StateDb.open(path);
  db.startRun({ id: "run", repo, pr: 1, mode: "pr" });
  db.recordSuccessfulPost({
    repo,
    pr: 1,
    head_sha: "1".repeat(40),
    summary_comment_id: "summary",
    run_id: "run",
    findings: [finding(fingerprint)],
  });
  return db;
}

function source(path: string, fingerprint: string, pr = 1) {
  const raw = new Database(path, { readonly: true });
  try {
    return (
      raw
        .query("SELECT outcome_source FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?")
        .get(repo, pr, fingerprint) as { outcome_source: string | null }
    ).outcome_source;
  } finally {
    raw.close();
  }
}

async function withDb(fn: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "revu-outcome-source-"));
  try {
    await fn(join(dir, "state.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}

async function withRepo(fn: (path: string, base: string) => Promise<void>) {
  const path = await mkdtemp(join(tmpdir(), "revu-outcome-source-repo-"));
  try {
    await git(path, "init", "-q");
    await git(path, "config", "user.email", "test@example.com");
    await git(path, "config", "user.name", "Test");
    await git(path, "remote", "add", "origin", "https://github.com/owner/repo.git");
    await writeFile(join(path, "a.ts"), "before\n");
    await git(path, "add", "a.ts");
    await git(path, "commit", "-qm", "base");
    const base = await git(path, "rev-parse", "HEAD");
    await writeFile(join(path, "a.ts"), "after\n");
    await git(path, "commit", "-am", "change", "-q");
    await fn(path, base);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

test("migrates a legacy findings table with nullable outcome_source idempotently", async () => {
  await withDb(async (path) => {
    const initial = await StateDb.open(path);
    initial.close();
    const legacy = new Database(path);
    legacy.exec("ALTER TABLE findings DROP COLUMN outcome_source");
    legacy.close();
    const migrated = await StateDb.open(path);
    migrated.close();
    const inspected = new Database(path, { readonly: true });
    try {
      const columns = inspected.query("PRAGMA table_info(findings)").all() as {
        name: string;
        notnull: number;
      }[];
      expect(columns.find((column) => column.name === "outcome_source")).toMatchObject({ notnull: 0 });
    } finally {
      inspected.close();
    }
    const reopened = await StateDb.open(path);
    reopened.close();
  });
});

test("outcome writers preserve terminal outcomes, provenance, and timestamps", async () => {
  await withDb(async (path) => {
    const fingerprint = fp("b");
    const db = await seeded(path, fingerprint);
    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    const t3 = "2026-01-01T00:00:03.000Z";
    const findingState = () => {
      const raw = new Database(path, { readonly: true });
      try {
        return raw
          .query(
            "SELECT outcome, outcome_source, outcome_at FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?",
          )
          .get(repo, 1, fingerprint) as {
          outcome: string | null;
          outcome_source: string | null;
          outcome_at: string | null;
        };
      } finally {
        raw.close();
      }
    };
    db.updateFindingOutcome({
      repo,
      pr: 1,
      fingerprint,
      outcome: "accepted",
      outcome_source: "reply_explicit",
      outcome_at: t1,
    });
    db.updateFindingOutcome({
      repo,
      pr: 1,
      fingerprint,
      outcome: "open",
      outcome_source: "reply_llm",
      outcome_at: t2,
    });
    expect(findingState()).toEqual({ outcome: "accepted", outcome_source: "reply_explicit", outcome_at: t1 });
    db.updateFindingOutcome({
      repo,
      pr: 1,
      fingerprint,
      outcome: "question",
      outcome_source: "reply_llm",
      outcome_at: t3,
    });
    expect(findingState()).toEqual({ outcome: "accepted", outcome_source: "reply_explicit", outcome_at: t1 });
    db.updateFindingOutcome({
      repo,
      pr: 1,
      fingerprint,
      outcome: "rejected",
      outcome_source: "reply_decision",
      outcome_at: t2,
    });
    expect(findingState()).toEqual({ outcome: "rejected", outcome_source: "reply_decision", outcome_at: t2 });
    db.close();
  });
});

test("initial weak outcome records its timestamp", async () => {
  await withDb(async (path) => {
    const fingerprint = fp("e");
    const db = await seeded(path, fingerprint);
    const at = "2026-01-01T00:00:01.000Z";
    db.updateFindingOutcome({
      repo,
      pr: 1,
      fingerprint,
      outcome: "question",
      outcome_source: "reply_llm",
      outcome_at: at,
    });
    const raw = new Database(path, { readonly: true });
    try {
      expect(
        raw
          .query(
            "SELECT outcome, outcome_source, outcome_at FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?",
          )
          .get(repo, 1, fingerprint),
      ).toEqual({ outcome: "question", outcome_source: "reply_llm", outcome_at: at });
    } finally {
      raw.close();
    }
    db.close();
  });
});

test("fixcheck, local retention, and TUI commit plus undo clear outcome provenance", async () => {
  await withDb(async (path) => {
    const fingerprint = fp("c");
    const db = await seeded(path, fingerprint);
    db.updateFindingOutcome({ repo, pr: 1, fingerprint, outcome: "question", outcome_source: "reply_llm" });
    expect(
      db.updateFindingOutcomeIfEligible({ repo, pr: 1, fingerprint, outcome: "fixed", from: ["question"] }),
    ).toBe(true);
    expect(source(path, fingerprint)).toBeNull();
    db.retainOutcome(repo, finding(fingerprint).finding, "accepted");
    expect(db.listTuiFindingsForRepo(repo).find((row) => row.pr === 0)?.outcome).toBe("accepted");
    expect(source(path, fingerprint, 0)).toBeNull();
    await withTestLearningStore(async (store) => {
      db.updateFindingOutcome({
        repo,
        pr: 1,
        fingerprint,
        outcome: "rejected",
        outcome_source: "reply_explicit",
      });
      const request = {
        requestId: "outcome-source-action",
        sessionId: "session",
        runId: "run",
        findingId: fingerprint,
        author: "matt",
        outcome: "accepted" as const,
        expectedRevision: 3,
        request: { source: "tui" },
        learningStorePath: store.path,
      };
      const prepared = await withTestLearningLock(store, (locked) => db.prepareTuiAction(request, locked));
      if (!prepared.actionId) throw new Error("missing action");
      const actionId = prepared.actionId;
      const claim = await withTestLearningLock(store, (locked) => db.claimTuiAction(actionId, locked));
      if (!claim) throw new Error("missing claim");
      expect(
        await withTestLearningLock(store, (locked) => db.commitTuiAction(actionId, claim, locked)),
      ).toMatchObject({ status: "committed" });
      expect(source(path, fingerprint, 0)).toBeNull();
      const undo = await withTestLearningLock(store, (locked) =>
        db.prepareTuiUndo(actionId, "undo", 4, locked),
      );
      if (!undo.claimToken) throw new Error("missing undo claim");
      expect(
        await withTestLearningLock(store, (locked) => db.commitTuiUndo(actionId, undo.claimToken, locked)),
      ).toMatchObject({ status: "committed" });
      expect(source(path, fingerprint, 0)).toBeNull();
    });
    db.close();
  });
});

function comment(id: string, body: string, base: string, author = "alice"): ThreadComment {
  return {
    id,
    body,
    author,
    author_is_bot: author === "revu[bot]",
    created_at: "2026-01-01T00:00:01.000Z",
    path: "a.ts",
    original_line: 1,
    original_commit_id: base,
  };
}

function thread(fingerprint: string, body: string, base: string, resolved = false): ReviewThread {
  return {
    id: `thread-${fingerprint[0]}`,
    fingerprint,
    file: "a.ts",
    line: 1,
    resolved,
    comments: [comment("origin", "finding", base, "revu[bot]"), comment("reply", body, base)],
  };
}

function provider(path: string, base: string, item: ReviewThread) {
  return {
    async listThreads() {
      return { status: "ok" as const, threads: [item], notes: [] };
    },
    async prInfo(): Promise<PrInfo> {
      const head = await git(path, "rev-parse", "HEAD");
      return {
        repo,
        number: 1,
        base_sha: base,
        head_sha: head,
        base_ref: "main",
        head_ref: "branch",
        author: "alice",
      };
    },
    async collaboratorPermission() {
      return "write" as const;
    },
    async reply() {},
    async resolveThread() {},
    async checkoutWorktree(_info: PrInfo, cwd: string, repoPath: string) {
      await git(repoPath, "worktree", "add", "--detach", cwd, "HEAD");
    },
  };
}

function runner(text: string): Runner {
  return {
    name: "fake",
    async check() {
      return { ok: true, detail: "" };
    },
    async run() {
      return {
        text,
        tokens_est: 0,
        steps: 0,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    },
  };
}

async function feedbackSource(input: { body: string; kind: "explicit" | "decision" | "llm" | "touched" }) {
  await withRepo(async (repoPath, base) =>
    withTestLearningStore(async (store) =>
      withDb(async (path) => {
        const fingerprint = fp({ explicit: "a", decision: "b", llm: "c", touched: "d" }[input.kind]);
        const db = await seeded(path, fingerprint);
        const item = thread(fingerprint, input.body, base, input.kind === "touched");
        const decision = input.kind === "decision";
        const llm = input.kind === "llm";
        const invalid = input.kind === "touched";
        const fence = String.fromCharCode(96).repeat(3);
        const calibrationPath = decision ? await writeReplyCalibration() : null;
        await runFeedback({
          repoPath,
          repoKey: repo,
          pr: 1,
          config: decision
            ? ConfigSchema.parse({
                ...config,
                decisions: { backend: "laya-http", reply: { mode: "active", threshold: 0.9 } },
              })
            : config,
          provider: provider(repoPath, base, item) as unknown as VcsProvider,
          db,
          store,
          repoConfig: config.repos[0],
          expectedBotLogin: "revu[bot]",
          ...(decision
            ? {
                decisionClient: {
                  model: "laya-http",
                  async decide() {
                    return { answers: { reply: { probs: { accepted: 1 } } }, latency_ms: 1 };
                  },
                },
              }
            : {}),
          ...(llm || invalid
            ? {
                runner: runner(
                  invalid
                    ? "not json"
                    : `${fence}json\n{\"outcome\":\"accepted\",\"confidence\":1}\n${fence}`,
                ),
              }
            : {}),
        });
        expect(source(path, fingerprint)).toBe(
          input.kind === "touched" ? "line_touched" : `reply_${input.kind}`,
        );
        if (calibrationPath) await rm(calibrationPath, { force: true });
        db.close();
      }),
    ),
  );
}

// Each case creates a real Git repository; LLM/touched paths also materialize
// a worktree, so allow filesystem contention without changing the assertions.
for (const kind of ["explicit", "decision", "llm", "touched"] as const) {
  test(`feedback maps ${kind} classifier path to outcome provenance`, async () => {
    await feedbackSource({ body: kind === "explicit" ? "fixed" : "ambiguous", kind });
  }, 30_000);
}
// End of outcome provenance coverage.
