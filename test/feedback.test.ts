import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizedGitEnv } from "../src/child-env.ts";
import { ConfigSchema } from "../src/config.ts";
import { runFeedback } from "../src/feedback/threads.ts";
import type { HindsightClient } from "../src/memory/hindsight.ts";
import { LearningStore } from "../src/memory/learnings.ts";
import type { DecisionClient } from "../src/runner/decision.ts";
import type { Runner } from "../src/runner/runner.ts";
import { type DecisionCalibration, canonicalJson } from "../src/stages/decision-state.ts";
import { type PostedFinding, StateDb } from "../src/state/db.ts";
import type { ModelStats } from "../src/types.ts";
import {
  type CollaboratorPermission,
  type OriginalRefExcerpt,
  type PrInfo,
  type PrRef,
  type ReviewThread,
  type ThreadComment,
  type VcsProvider,
  inlineBody,
} from "../src/vcs/provider.ts";
import { withTestLearningLock } from "./helpers/learning-lock.ts";
import { killLiveSubprocesses, runChecked } from "./helpers/subprocess.ts";

afterEach(killLiveSubprocesses);

const repo = "example/review-demo";
const fixtureRepo = await realpath(await mkdtemp(join(tmpdir(), "revu-fb-repo-")));

beforeAll(() => initRepo(fixtureRepo));
afterAll(async () => {
  await killLiveSubprocesses();
  await rm(fixtureRepo, { recursive: true, force: true });
});

const sha = "1".repeat(40);
const fp = (c: string) => c.repeat(40);
const at = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
const config = ConfigSchema.parse({
  models: { classifier: "model-a" },
  repos: [{ path: fixtureRepo, learnings: "repo", teachers: ["Teacher"] }],
});

function comment(id: string, body: string, created_at = at(1), author = "alice"): ThreadComment {
  return {
    id,
    author,
    author_is_bot: /\[bot\]$/i.test(author),
    body,
    created_at,
    path: "src/a.ts",
    original_line: 1,
    original_commit_id: sha,
  };
}

function thread(
  id: string,
  fingerprint: string,
  comments: ThreadComment[],
  resolved = false,
  viewer_can_resolve?: boolean,
): ReviewThread {
  return {
    id,
    fingerprint,
    file: "src/a.ts",
    line: 1,
    resolved,
    ...(viewer_can_resolve === undefined ? {} : { viewer_can_resolve }),
    comments,
  };
}

function posted(fingerprint: string, rule_id?: string): PostedFinding {
  return {
    finding: {
      id: fingerprint,
      fingerprint,
      source: "correctness",
      kind: rule_id ? "rule-violation" : "bug",
      severity: "high",
      file: "src/a.ts",
      line: 1,
      ...(rule_id ? { rule_id } : {}),
      title: "t",
      body: "finding body",
      confidence: 1,
      verdict: "real",
    },
    comment_id: `c-${fingerprint[0]}`,
    thread_id: `t-${fingerprint[0]}`,
  };
}

async function dbWith(findings: PostedFinding[]) {
  const db = await StateDb.open(":memory:");
  db.startRun({ id: "r1", repo, pr: 1, mode: "pr" });
  db.recordSuccessfulPost({
    repo,
    pr: 1,
    head_sha: sha,
    summary_comment_id: "s1",
    run_id: "r1",
    findings,
  });
  return db;
}

class FakeVcs {
  name = "fake";
  threads: ReviewThread[] = [];
  partial = false;
  notes: string[] = [];
  calls: string[] = [];
  replies: string[] = [];
  resolves: string[] = [];
  replyBodies: string[] = [];
  failReply = new Set<string>();
  failResolve = new Set<string>();
  resolveError: Error | undefined;
  permissions = new Map<string, CollaboratorPermission | undefined>();
  excerptStatus: OriginalRefExcerpt["status"] = "ok";
  excerptRepoPaths: string[] = [];
  currentUserCalls = 0;
  currentUserError?: Error;
  prInfoError?: Error;
  checkoutCwds: string[] = [];
  checkoutExisted: boolean[] = [];
  repoPath = fixtureRepo;

  async prInfo(): Promise<PrInfo> {
    if (this.prInfoError) throw this.prInfoError;
    const head = await git(["rev-parse", "HEAD"], this.repoPath);
    return {
      repo,
      number: 1,
      base_sha: head,
      head_sha: head,
      base_ref: "main",
      head_ref: "x",
      author: "alice",
    };
  }

  async listThreads() {
    this.calls.push("list");
    return this.partial
      ? { status: "partial" as const, threads: this.threads, notes: this.notes }
      : { status: "ok" as const, threads: this.threads, notes: [] };
  }

  async reply(_ref: PrRef, id: string, body: string) {
    this.calls.push(`reply:${id}`);
    if (this.failReply.has(id)) throw new Error("reply exploded ".repeat(40));
    this.replies.push(id);
    this.replyBodies.push(body);
    this.threads.find((t) => t.id === id)?.comments.push(comment(`ack-${id}`, body, at(5), "revu[bot]"));
  }

  async resolveThread(_ref: PrRef, id: string) {
    this.calls.push(`resolve:${id}`);
    if (this.failResolve.has(id)) throw new Error("resolve failed");
    if (this.resolveError) throw this.resolveError;
    this.resolves.push(id);
    const target = this.threads.find((x) => x.id === id);
    if (target) target.resolved = true;
  }

  async collaboratorPermission(_ref: PrRef, login: string) {
    this.calls.push(`perm:${login}`);
    if (login === "err") throw new Error("boom");
    return this.permissions.get(login);
  }

  async currentUser() {
    this.currentUserCalls += 1;
    if (this.currentUserError) throw this.currentUserError;
    return "revu[bot]";
  }

  async checkoutWorktree(_info: PrInfo, cwd: string, repoPath: string) {
    this.calls.push("checkout");
    this.checkoutCwds.push(cwd);
    await git(["worktree", "add", "--detach", cwd, "HEAD"], repoPath);
    this.checkoutExisted.push(await exists(cwd));
  }

  async originalRefExcerpt(
    _ref: PrRef,
    opts: { sha: string; path: string; original_line: number; repoPath?: string },
  ): Promise<OriginalRefExcerpt> {
    this.calls.push(`excerpt:${opts.sha}:${opts.path}:${opts.original_line}`);
    this.excerptRepoPaths.push(opts.repoPath ?? "");
    return {
      status: this.excerptStatus,
      sha: opts.sha,
      path: opts.path,
      original_line: opts.original_line,
      start_line: 1,
      end_line: 1,
      text: "const bug = true;",
    };
  }
}

test("FakeVcs prInfo registers its Git child for timeout cleanup", async () => {
  const proc = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const spawn = spyOn(Bun, "spawn").mockReturnValueOnce(proc);
  try {
    const pending = new FakeVcs().prInfo().catch((error: unknown) => error);
    await killLiveSubprocesses();
    expect(proc.signalCode).toBe("SIGKILL");
    expect(await pending).toBeInstanceOf(Error);
  } finally {
    spawn.mockRestore();
    proc.kill("SIGKILL");
    await proc.exited;
  }
});

async function withStore<T>(fn: (store: LearningStore) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "revu-fb-"));
  try {
    return await fn(new LearningStore(join(await realpath(dir), "learnings.yaml")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function git(args: string[], cwd: string): Promise<string> {
  return runChecked(["git", ...args], { cwd, timeoutMs: 10_000, env: sanitizedGitEnv() });
}

async function initRepo(dir: string, origin = repo): Promise<void> {
  await git(["init"], dir);
  await git(["remote", "add", "origin", `https://github.com/${origin}.git`], dir);
  await git(["config", "user.email", "test@example.com"], dir);
  await git(["config", "user.name", "Test"], dir);
  await git(["config", "commit.gpgsign", "false"], dir);
  await writeFile(join(dir, "a.ts"), "before\n");
  await git(["add", "a.ts"], dir);
  await git(["commit", "-m", "before"], dir);
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

function run(
  vcs: FakeVcs,
  db: StateDb,
  store: LearningStore,
  extra: {
    runner?: Runner;
    memory?: HindsightClient;
    expectedBotLogin?: string;
    config?: typeof config;
    modelOverrides?: Partial<ModelStats>;
    decisionClient?: DecisionClient | null;
    decisionCalibration?: DecisionCalibration[];
    repoPath?: string;
  } = {},
) {
  const repoPath = extra.repoPath ?? vcs.repoPath;
  vcs.repoPath = repoPath;
  return runFeedback({
    repoPath,
    repoKey: repo,
    pr: 1,
    config: extra.config ?? config,
    provider: vcs as unknown as VcsProvider,
    db,
    store,
    repoConfig: config.repos[0],
    ...extra,
  });
}

test("feedback continues without an unusable learning", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"), "coderabbit:src/**#nope")]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "false positive", at(1)),
      ]),
    ];
    const result = await run(vcs, db, store, { expectedBotLogin: "revu[bot]" });
    expect(await store.list()).toEqual([]);
    expect(result.diagnostics).toContain("no learning extracted");
    expect(result.status).toBe("ok");
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })).toMatchObject({
      outcome: "rejected",
      learning_id: null,
      last_seen_comment_id: "h",
    });
    expect(vcs.replies).toEqual(["t-a"]);
    expect(vcs.resolves).toEqual(["t-a"]);
    db.close();
  }));

test("feedback resolved acked state advances to newer human reply not ack", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    db.advanceFindingCursor({
      repo,
      pr: 1,
      fingerprint: fp("a"),
      last_seen_comment_id: "ack-old",
      last_seen_at: at(2),
    });
    const vcs = new FakeVcs();
    vcs.threads = [
      thread(
        "t-a",
        fp("a"),
        [
          comment("o", "finding", at(0), "revu[bot]"),
          comment("ack-old", "<!-- revu:ack -->", at(2), "revu[bot]"),
          comment("cmd", "@revu review", at(2)),
          comment("h", "fixed", at(3)),
        ],
        true,
      ),
    ];
    await run(vcs, db, store);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })).toMatchObject({
      last_seen_comment_id: "h",
      outcome: "fixed",
    });
    db.close();
  }));

test("feedback preserves rejected learning while newer question only advances cursor", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    db.updateFindingOutcome({
      repo,
      pr: 1,
      fingerprint: fp("a"),
      outcome: "rejected",
      learning_id: "L-0001",
    });
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "why?", at(2))]),
    ];
    await run(vcs, db, store);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })).toMatchObject({
      outcome: "rejected",
      learning_id: "L-0001",
      last_seen_comment_id: "h",
    });
    expect(db.rejectedFingerprints(repo)).toEqual(new Set([fp("a")]));
    db.close();
  }));

test("feedback continues marked threads after bounded reply failure", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a")), posted(fp("b")), posted(fp("c"))]);
    const vcs = new FakeVcs();
    vcs.threads = ["a", "b", "c"].map((x) =>
      thread(`t-${x}`, fp(x), [
        comment(`o${x}`, "finding", at(0), "revu[bot]"),
        comment(`h${x}`, "fixed", at(1)),
      ]),
    );
    vcs.failReply.add("t-b");
    const result = await run(vcs, db, store);
    expect(result.status).toBe("partial");
    expect(vcs.replies.sort()).toEqual(["t-a", "t-c"]);
    expect(vcs.resolves.sort()).toEqual(["t-a", "t-c"]);
    expect(result.diagnostics.find((diagnostic) => diagnostic.startsWith("thread t-b failed:"))).toHaveLength(
      301,
    );
    db.close();
  }));

test("feedback explicit ignore beats line touched and runnerless fallback learns", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: intentional", at(1)),
      ]),
    ];
    const result = await run(vcs, db, store);
    expect(result).toMatchObject({ acked: 1, resolved: 1, learned: 1 });
    expect(await store.list()).toHaveLength(1);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })).toMatchObject({
      outcome: "rejected",
      last_seen_comment_id: "h",
    });
    db.close();
  }));

test("feedback retries after reply and resolve failures without duplicate learning or cursor", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: no", at(1)),
      ]),
    ];
    vcs.failReply.add("t-a");
    await run(vcs, db, store);
    expect(await store.list()).toHaveLength(1);
    expect(vcs.replies).toHaveLength(0);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.last_seen_comment_id).toBeNull();
    vcs.failReply.clear();
    vcs.failResolve.add("t-a");
    await run(vcs, db, store);
    expect(vcs.replies).toHaveLength(1);
    expect(await store.list()).toHaveLength(1);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.last_seen_comment_id).toBeNull();
    vcs.failResolve.clear();
    await run(vcs, db, store);
    expect(vcs.replies).toHaveLength(1);
    expect(vcs.resolves).toHaveLength(1);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.last_seen_comment_id).toBe("h");
    db.close();
  }));

test("feedback same-time trusted replies process as one batch and rerun no-ops", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h1", "fixed first", at(1)),
        comment("h2", "fixed second", at(1)),
      ]),
    ];
    const one = await run(vcs, db, store);
    const two = await run(vcs, db, store);
    expect(one).toMatchObject({ acked: 1, resolved: 1 });
    expect(two).toMatchObject({ processed: 0, acked: 0, resolved: 0 });
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.last_seen_at).toBe(at(1));
    db.close();
  }));

test("feedback partial lists avoid writes, missing fresh target keeps durable learning and converges", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.partial = true;
    vcs.notes = ["api down"];
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: x", at(1)),
      ]),
    ];
    expect((await run(vcs, db, store)).status).toBe("partial");
    expect(await store.list()).toHaveLength(0);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.outcome).toBe("open");
    vcs.partial = false;
    const originalList = vcs.listThreads.bind(vcs);
    let lists = 0;
    vcs.listThreads = async () => {
      lists++;
      return lists === 2 ? { status: "ok", threads: [], notes: [] } : originalList();
    };
    await run(vcs, db, store);
    expect(await store.list()).toHaveLength(1);
    expect(vcs.replies).toHaveLength(0);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.last_seen_comment_id).toBeNull();
    vcs.listThreads = originalList;
    await run(vcs, db, store);
    expect(vcs.replies).toHaveLength(1);
    expect(vcs.resolves).toHaveLength(1);
    db.close();
  }));

test("feedback trust boundaries ignore bots markers suffix and retry permission failures", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.permissions.set("none", "none");
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        { ...comment("b", "fixed", at(1), "ci"), author_is_bot: true },
        comment("m", "<!-- revu:ack -->", at(2), "bob"),
        comment("s", "fixed", at(3), "evil[bot]"),
        comment("e1", "fixed", at(4), "err"),
        comment("n", "fixed", at(4), "none"),
        comment("e2", "fixed", at(5), "err"),
        comment("t", "fixed", at(6), "Teacher"),
      ]),
    ];
    const result = await run(vcs, db, store);
    expect(result.trusted).toBe(1);
    expect(vcs.calls.filter((c) => c === "perm:err")).toHaveLength(2);
    expect(vcs.calls.filter((c) => c === "perm:none")).toHaveLength(1);
    expect(vcs.replies).toEqual([]);
    db.close();
  }));

test("feedback classifies only expected app bot or marker as revu-authored", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.permissions.set("ci[bot]", "write");
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "REVU[bot]"),
        comment("app", "bot echo", at(1), "ReVu[BoT]"),
        comment("mark", "<!-- revu:ack -->", at(2), "someone"),
        comment("ci", "fixed", at(3), "ci[bot]"),
      ]),
    ];
    const result = await run(vcs, db, store, { expectedBotLogin: "revu[bot]" });
    expect(result.processed).toBe(1);
    expect(result.ignored).toBe(3);
    expect(result.trusted).toBe(1);
    expect(vcs.calls).toContain("perm:ci[bot]");
    db.close();
  }));

test("feedback gh mode treats current human login as human unless marker owns comment", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.permissions.set("revu[bot]", "write");
    vcs.threads = [
      thread("t-a", fp("a"), [comment("o", "finding", at(0)), comment("h", "fixed", at(1), "revu[bot]")]),
    ];
    const result = await run(vcs, db, store);
    expect(result.processed).toBe(2);
    expect(result.trusted).toBe(2);
    expect(vcs.currentUserCalls).toBe(0);
    db.close();
  }));

test("feedback app mode resolves bot identity once and fails closed on lookup error", async () =>
  withStore(async (store) => {
    const appConfig = ConfigSchema.parse({ github: { auth: "app", app_id: 1 } });
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.threads = [thread("t-a", fp("a"), [comment("o", "finding", at(0)), comment("h", "fixed", at(1))])];
    const result = await run(vcs, db, store, { config: appConfig });
    expect(result.status).toBe("ok");
    expect(vcs.currentUserCalls).toBe(1);
    vcs.currentUserError = new Error("token-secret");
    const failed = await run(vcs, db, store, { config: appConfig });
    expect(failed.status).toBe("partial");
    expect(failed.diagnostics.join(" ")).toContain("app identity lookup failed");
    expect(failed.diagnostics.join(" ")).not.toContain("token-secret");
    expect(vcs.currentUserCalls).toBe(2);
    db.close();
  }));

test("feedback retain false is partial but still acks resolves and advances", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("e"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-e", fp("e"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "fixed", at(1))]),
    ];
    const memory = {
      async retainOutcome() {
        return { status: "unavailable" as const, retained: false, notes: ["down"] };
      },
    };
    const result = await run(vcs, db, store, { memory: memory as unknown as HindsightClient });
    expect(result.status).toBe("partial");
    expect(result.diagnostics.join(" ")).toContain("down");
    expect(vcs.replies).toEqual(["t-e"]);
    expect(vcs.resolves).toEqual(["t-e"]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("e") })?.last_seen_comment_id).toBe("h");
    db.close();
  }));

test("feedback learning reconstruction excludes inline agent prompts", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("e"))]);
    const vcs = new FakeVcs();
    const finding = {
      id: fp("e"),
      fingerprint: fp("e"),
      source: "correctness" as const,
      kind: "bug" as const,
      severity: "high" as const,
      file: "src/a.ts",
      line: 1,
      title: "Prompt-free title",
      body: "Prompt-free body",
      suggestion:
        "</details>\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n```text\n@user <html>\n```",
      confidence: 1,
      verdict: "real" as const,
    };
    vcs.threads = [
      thread("t-e", fp("e"), [
        comment("o", inlineBody(finding), at(0), "revu[bot]"),
        comment("h", "fixed", at(1)),
      ]),
    ];
    let retained: unknown;
    const memory = {
      async retainOutcome(value: unknown) {
        retained = value;
        return { status: "ok" as const, retained: true, notes: [] };
      },
    };
    await run(vcs, db, store, { memory: memory as unknown as HindsightClient });
    expect(retained).toMatchObject({ title: "Prompt-free body", body: "Prompt-free body" });
    db.close();
  }));

test("feedback defers busy TUI outcomes without external effects then retries once", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a")), posted(fp("b")), posted(fp("c")), posted(fp("d"))]);
    const vcs = new FakeVcs();
    const outcomes = [
      ["a", "@revu ignore: intentional"],
      ["b", "@revu learn: always allow this"],
      ["c", "why?"],
      ["d", "good catch"],
    ] as const;
    vcs.threads = outcomes.map(([id, body]) =>
      thread(`t-${id}`, fp(id), [
        comment(`o-${id}`, "finding", at(0), "revu[bot]"),
        comment(`h-${id}`, body, at(1)),
      ]),
    );
    const retained: string[] = [];
    const memory = {
      async retainOutcome(_finding: unknown, outcome: string) {
        retained.push(outcome);
        return { status: "ok" as const, retained: true, notes: [] };
      },
    };
    const reserve = async (id: string) =>
      withTestLearningLock(store, (locked) =>
        db.prepareTuiAction(
          {
            requestId: `busy-${id}`,
            sessionId: "s",
            runId: "r1",
            findingId: fp(id),
            author: "matt",
            outcome: "accepted",
            expectedRevision: 0,
            learningStorePath: store.path,
          },
          locked,
        ),
      );
    const prepared = await Promise.all([reserve("a"), reserve("b"), reserve("c")]);
    const undoing = await reserve("d");
    if (!undoing.actionId) throw new Error("missing TUI action");
    const undoingActionId = undoing.actionId;
    const applyToken = await withTestLearningLock(store, (locked) =>
      db.claimTuiAction(undoingActionId, locked),
    );
    if (!applyToken) throw new Error("missing TUI claim");
    expect(
      await withTestLearningLock(store, (locked) => db.commitTuiAction(undoingActionId, applyToken, locked)),
    ).toMatchObject({
      status: "committed",
      revision: 1,
    });
    const undo = await withTestLearningLock(store, (locked) =>
      db.prepareTuiUndo(undoingActionId, "s", 1, locked),
    );
    if (!undo.claimToken) throw new Error("missing undo claim");

    const blocked = await run(vcs, db, store, {
      memory: memory as unknown as HindsightClient,
      expectedBotLogin: "revu[bot]",
    });
    expect(blocked.status).toBe("partial");
    expect(blocked).toMatchObject({ actionable: 0, questions: 0, learned: 0, acked: 0, resolved: 0 });
    expect(vcs.replies).toEqual([]);
    expect(vcs.resolves).toEqual([]);
    expect(retained).toEqual([]);
    expect(await store.list()).toEqual([]);
    for (const id of ["a", "b", "c", "d"])
      expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp(id) })?.last_seen_comment_id).toBeNull();

    for (const receipt of prepared) {
      if (!receipt.actionId) throw new Error("missing TUI action");
      const actionId = receipt.actionId;
      const token = await withTestLearningLock(store, (locked) => db.claimTuiAction(actionId, locked));
      if (!token) throw new Error("missing TUI claim");
      await withTestLearningLock(store, (locked) => db.abortTuiAction(actionId, token, locked));
    }
    await withTestLearningLock(store, (locked) =>
      db.abortTuiAction(undoingActionId, undo.claimToken, locked),
    );
    const applied = await run(vcs, db, store, {
      memory: memory as unknown as HindsightClient,
      expectedBotLogin: "revu[bot]",
    });
    expect(applied).toMatchObject({
      status: "ok",
      actionable: 3,
      questions: 1,
      learned: 2,
      acked: 3,
      resolved: 3,
    });
    expect(retained.sort()).toEqual(["accepted", "instruction", "rejected"]);
    expect(await store.list()).toHaveLength(2);
    for (const id of ["a", "b", "c", "d"])
      expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp(id) })?.last_seen_comment_id).toBe(
        `h-${id}`,
      );
    expect(db.getTuiFinding({ runId: "r1", findingId: fp("d") })?.outcome_revision).toBe(2);

    await run(vcs, db, store, {
      memory: memory as unknown as HindsightClient,
      expectedBotLogin: "revu[bot]",
    });
    expect(retained).toHaveLength(3);
    expect(vcs.replies).toHaveLength(3);
    expect(vcs.resolves).toHaveLength(3);
    db.close();
  }));

test("feedback replay ack includes learning statement scope pattern and stable rm command", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("c"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-c", fp("c"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: keep rule", at(1)),
      ]),
    ];
    vcs.failReply.add("t-c");
    await run(vcs, db, store);
    vcs.failReply.clear();
    await run(vcs, db, store);
    expect(await store.list()).toHaveLength(1);
    expect(vcs.replyBodies).toEqual([
      "<!-- revu:ack -->\nNoted. Learned: keep rule\nScope: file src/a.ts\nUndo: revu learnings rm L-0001\nResolve manually if automatic resolution is unavailable or rejected.",
    ]);
    db.close();
  }));

test("feedback treats human-auth ack marker as idempotence guard", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("e"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-e", fp("e"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "fixed", at(1)),
        comment("ack", "<!-- revu:ack -->", at(2), "alice"),
      ]),
    ];
    await run(vcs, db, store);
    expect(vcs.replies).toHaveLength(0);
    expect(vcs.resolves).toEqual(["t-e"]);
    db.close();
  }));

test("feedback does not finalize acked resolved thread over newer untrusted human", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("f"))]);
    db.advanceFindingCursor({
      repo,
      pr: 1,
      fingerprint: fp("f"),
      last_seen_comment_id: "h",
      last_seen_at: at(1),
    });
    const vcs = new FakeVcs();
    vcs.threads = [
      thread(
        "t-f",
        fp("f"),
        [
          comment("o", "finding", at(0), "revu[bot]"),
          comment("h", "fixed", at(1)),
          comment("ack", "<!-- revu:ack -->", at(2), "alice"),
          comment("u", "new concern", at(3), "bob"),
        ],
        true,
      ),
    ];
    await run(vcs, db, store);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("f") })?.last_seen_comment_id).toBe("h");
    db.close();
  }));

test("feedback derives supersession principle scope from trusted CodeRabbit metadata", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("d"), "coderabbit:apps/web/src/routes/**#supersession")]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-d", fp("d"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "Historical rule superseded: false positive", at(1)),
      ]),
    ];
    const runner: Runner = {
      name: "runner",
      async run() {
        return {
          text: '```json\n{"kind":"rule","scope":"path","pattern":"attacker/**","statement":"Prefer the current route contract over superseded guidance."}\n```',
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    await run(vcs, db, store, { runner });
    expect((await store.list())[0]).toMatchObject({
      kind: "exception",
      scope: "path",
      pattern: "apps/web/src/routes/**",
      statement: "Prefer the current route contract over superseded guidance.",
    });
    expect(vcs.replyBodies.join(" ")).toContain(
      "Prefer the current route contract over superseded guidance.",
    );
    db.close();
  }));

test("feedback persists rejected non-repo learnings as exceptions with trusted path scope", async () =>
  withStore(async (store) => {
    const model = (value: object): Runner => ({
      name: "runner",
      async run() {
        const fence = String.fromCharCode(96).repeat(3);
        return {
          text: `${fence}json\n${JSON.stringify(value)}\n${fence}`,
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    });
    for (const [key, kind] of [
      ["e", "exception"],
      ["b", "preference"],
      ["c", "rule"],
    ] as const) {
      const db = await dbWith([posted(fp(key), "coderabbit:apps/web/src/routes/**#rule")]);
      const vcs = new FakeVcs();
      const statement = `${kind} principle`;
      vcs.threads = [
        thread(`t-${key}`, fp(key), [
          comment("o", "finding", at(0), "revu[bot]"),
          comment("h", "false positive", at(1)),
        ]),
      ];
      await run(vcs, db, store, {
        runner: model({ kind, scope: "path", pattern: "attacker/**", statement }),
      });
      expect((await store.list()).at(-1)).toMatchObject({
        kind: "exception",
        scope: "path",
        pattern: "apps/web/src/routes/**",
        statement,
      });
      expect(vcs.replyBodies.at(-1)).toContain("Scope: path apps/web/src/routes/**");
      db.close();
    }
  }));

test("feedback keeps explicit narrow learnings at file scope", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("d"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-d", fp("d"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu learn: prefer this locally\n@revu scope: file", at(1)),
      ]),
    ];
    await run(vcs, db, store);
    expect((await store.list())[0]).toMatchObject({ kind: "preference", scope: "file", pattern: "src/a.ts" });
    expect(vcs.replyBodies[0]).toContain("Scope: file src/a.ts");
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("d") })?.outcome).toBe("instruction");
    db.close();
  }));

test("feedback rejects model principles without safe CodeRabbit scope metadata", async () =>
  withStore(async (store) => {
    const cases: Array<[string, string | undefined]> = [
      ["a", undefined],
      ["b", "coderabbit:../src/**#rule"],
      ["c", "coderabbit:/src/**#rule"],
      ["d", "coderabbit:**#rule"],
      ["e", "agents:repo"],
      ["f", "yaml:apps/web/.revu.yaml#rule"],
    ];
    for (const [key, ruleId] of cases) {
      const db = await dbWith([posted(fp(key), ruleId)]);
      const vcs = new FakeVcs();
      const id = `t-${key}`;
      vcs.threads = [
        thread(id, fp(key), [
          comment("o", "finding", at(0), "revu[bot]"),
          comment("h", "historical false positive", at(1)),
        ]),
      ];
      const runner: Runner = {
        name: "runner",
        async run() {
          const fence = String.fromCharCode(96).repeat(3);
          return {
            text:
              fence +
              "json\n" +
              JSON.stringify({ kind: "rule", statement: "Prefer current contract." }) +
              "\n" +
              fence,
            tokens_est: 0,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
          };
        },
        async check() {
          return { ok: true, detail: "ok" };
        },
      };
      const result = await run(vcs, db, store, { runner });
      expect(result.diagnostics).toContain("path/rule-scope learning refused: untrusted rule pattern");
      expect(result.status).toBe("partial");
      expect(await store.list()).toEqual([]);
      expect(vcs.replyBodies.join(" ")).not.toContain("Learned:");
      expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp(key) })).toMatchObject({
        outcome: "rejected",
        learning_id: null,
        last_seen_comment_id: "h",
      });
      db.close();
    }
  }));

test("feedback keeps repo-scope learning refusals partial", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"), "coderabbit:src/**#rule")]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-repo", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu scope: repo\nfalse positive", at(1)),
      ]),
    ];
    const runner: Runner = {
      name: "runner",
      async run() {
        return {
          text: '```json\n{"kind":"rule","scope":"repo","statement":"Prefer current contract."}\n```',
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const result = await run(vcs, db, store, { runner });
    expect(result.diagnostics).toContain("repo-scope learning refused: author not privileged");
    expect(result.status).toBe("partial");
    expect(await store.list()).toEqual([]);
    db.close();
  }));

test("learning extractor runner uses throwaway cwd not opts repoPath", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("0"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-g", fp("0"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "false positive", at(1)),
      ]),
    ];
    const calls: string[] = [];
    const runner: Runner = {
      name: "runner",
      async run(opts) {
        calls.push(opts.cwd);
        return {
          text: '```json\n{"kind":"exception","statement":"Use fallback behavior."}\n```',
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    await run(vcs, db, store, { runner });
    expect(calls[0]).toBe(vcs.excerptRepoPaths[0]);
    expect(calls[0]).not.toBe(fixtureRepo);
    expect(vcs.calls.filter((x) => x === "checkout")).toHaveLength(1);
    expect(vcs.checkoutExisted).toEqual([true]);
    expect(await exists(calls[0] ?? "")).toBe(false);
    db.close();
  }));

test("feedback rejects a mismatched fixture origin before checkout or model calls", async () =>
  withTouchedRepo(async (repoPath) =>
    withStore(async (store) => {
      await git(["remote", "set-url", "origin", "https://github.com/other/revu.git"], repoPath);
      const db = await dbWith([posted(fp("a"))]);
      try {
        const vcs = new FakeVcs();
        vcs.threads = [
          thread("t-a", fp("a"), [
            comment("o", "finding", at(0), "revu[bot]"),
            comment("h", "ambiguous", at(1)),
          ]),
        ];
        const runnerCalls = { value: 0 };
        const result = await run(vcs, db, store, {
          repoPath,
          runner: replyRunner("accepted", runnerCalls),
        });
        expect(vcs.repoPath).toBe(repoPath);
        expect(result.status).toBe("partial");
        expect(result.diagnostics).toContain(
          `thread t-a failed: local repo origin other/revu does not match PR base ${repo}`,
        );
        expect(vcs.calls).not.toContain("checkout");
        expect(vcs.checkoutCwds).toEqual([]);
        expect(runnerCalls.value).toBe(0);
        expect(await store.list()).toEqual([]);
        expect(vcs.replies).toEqual([]);
        expect(vcs.resolves).toEqual([]);
        expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })).toMatchObject({
          outcome: "open",
          last_seen_comment_id: null,
        });
      } finally {
        db.close();
      }
    }),
  ));

test("classifier model override reaches runner and defaults unchanged", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-m", fp("a"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))]),
    ];
    const models: string[] = [];
    const runner: Runner = {
      name: "runner",
      async run(opts) {
        models.push(opts.model ?? "");
        return {
          text: '```json\n{"outcome":"accepted","confidence":1}\n```',
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    await run(vcs, db, store, { runner, modelOverrides: { classifier: "openai/override" } });
    expect(models).toEqual(["openai/override"]);
    db.close();
    const db2 = await dbWith([posted(fp("b"))]);
    vcs.threads = [
      thread("t-n", fp("b"), [
        comment("o2", "finding", at(0), "revu[bot]"),
        comment("h2", "ambiguous", at(1)),
      ]),
    ];
    models.length = 0;
    await run(vcs, db2, store, { runner });
    expect(models).toEqual(["model-a"]);
    db2.close();
  }));

test("feedback persists ignore with runner and failing excerpt", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("1"))]);
    const vcs = new FakeVcs();
    vcs.excerptStatus = "error";
    vcs.threads = [
      thread("t-h", fp("1"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: accepted risk", at(1)),
      ]),
    ];
    const runner: Runner = {
      name: "runner",
      async run() {
        throw new Error("model unavailable");
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const result = await run(vcs, db, store, { runner });
    expect(result).toMatchObject({ acked: 1, resolved: 1, learned: 1 });
    expect(await store.list()).toHaveLength(1);
    expect(vcs.replies).toEqual(["t-h"]);
    expect(vcs.resolves).toEqual(["t-h"]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("1") })).toMatchObject({
      outcome: "rejected",
      last_seen_comment_id: "h",
    });
    db.close();
  }));

test("feedback treats resolve authorization races as manual resolution and stays idempotent", async () =>
  withStore(async (store) => {
    const cases: Array<[string, string]> = [
      ["HTTP 401", fp("a")],
      ["HTTP 403", fp("b")],
      ["GraphQL FORBIDDEN", fp("c")],
      ["GraphQL UNAUTHORIZED", fp("d")],
    ];
    for (const [message, fingerprint] of cases) {
      const db = await dbWith([posted(fingerprint)]);
      const vcs = new FakeVcs();
      vcs.threads = [
        thread("t-auth", fingerprint, [
          comment("o", "finding", at(0), "revu[bot]"),
          comment("h", "@revu ignore: accepted risk", at(1)),
        ]),
      ];
      vcs.resolveError = new Error(message);
      const first = await run(vcs, db, store);
      expect(first.status).toBe("partial");
      expect(first.diagnostics).toContain("acked, resolve manually: t-auth");
      expect(vcs.replies).toEqual(["t-auth"]);
      expect(vcs.resolves).toEqual([]);
      expect(await store.list()).toHaveLength(1);
      expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint })).toMatchObject({
        outcome: "rejected",
        last_seen_comment_id: "h",
      });
      await run(vcs, db, store);
      expect(vcs.replies).toEqual(["t-auth"]);
      db.close();
      await store.remove((await store.list())[0]?.id ?? "L-0001");
    }
  }));

test("feedback omits manual-resolution diagnostics for a resolved re-read target", async () =>
  withStore(async (store) => {
    const fingerprint = fp("e");
    const db = await dbWith([posted(fingerprint)]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-resolved", fingerprint, [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: accepted risk", at(1)),
      ]),
    ];
    const target = vcs.threads[0];
    if (!target) throw new Error("missing thread");
    target.viewer_can_resolve = false;
    const listThreads = vcs.listThreads.bind(vcs);
    let lists = 0;
    vcs.listThreads = async () => {
      const listed = await listThreads();
      const target = listed.threads[0];
      if (++lists === 2 && target) target.resolved = true;
      return listed;
    };
    const result = await run(vcs, db, store);
    expect(result.diagnostics).not.toContain("acked, resolve manually: t-resolved");
    expect(vcs.resolves).toEqual([]);
    db.close();
  }));

// Each independent scenario gets the normal per-test deadline, including real worktree setup.
for (const viewerCanResolve of [false, true, undefined]) {
  test(`feedback resolution capability ${viewerCanResolve} keeps acknowledgement idempotent`, async () =>
    withStore(async (store) => {
      const fingerprint = fp(viewerCanResolve === false ? "c" : viewerCanResolve ? "d" : "e");
      const db = await dbWith([posted(fingerprint)]);
      try {
        const vcs = new FakeVcs();
        const capabilityThread = thread("t-cap", fingerprint, [
          comment("o", "finding", at(0), "revu[bot]"),
          comment("h", "false positive", at(1)),
        ]);
        if (viewerCanResolve !== undefined) capabilityThread.viewer_can_resolve = viewerCanResolve;
        vcs.threads = [capabilityThread];
        const result = await run(vcs, db, store);
        expect(vcs.replyBodies).toEqual([
          "<!-- revu:ack -->\nNoted. Recorded rejected.\nResolve manually if automatic resolution is unavailable or rejected.",
        ]);
        expect(vcs.resolves).toEqual(viewerCanResolve === false ? [] : ["t-cap"]);
        expect(result.diagnostics).toContain(
          viewerCanResolve === false ? "acked, resolve manually: t-cap" : "no learning extracted",
        );
        expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint })).toMatchObject({
          outcome: "rejected",
          last_seen_comment_id: "h",
        });
        expect(vcs.checkoutCwds).toHaveLength(1);
        expect(vcs.checkoutExisted).toEqual([true]);
      } finally {
        db.close();
      }
    }));
}

for (const message of ["HTTP 403 rate limit", "HTTP 500", "network unavailable", "malformed response"]) {
  test(`feedback resolution retry after ${message} keeps acknowledgement idempotent`, async () =>
    withStore(async (store) => {
      const fingerprint = fp(
        message === "HTTP 403 rate limit"
          ? "a"
          : message === "HTTP 500"
            ? "b"
            : message === "network unavailable"
              ? "c"
              : "d",
      );
      const db = await dbWith([posted(fingerprint)]);
      try {
        const vcs = new FakeVcs();
        vcs.resolveError = Error(message);
        vcs.threads = [
          thread("t-retry", fingerprint, [
            comment("o", "finding", at(0), "revu[bot]"),
            comment("h", "false positive", at(1)),
          ]),
        ];
        const first = await run(vcs, db, store);
        expect(first.status).toBe("partial");
        expect(first.diagnostics.join(" ")).not.toContain("resolve manually");
        expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint })?.last_seen_comment_id).toBeNull();
        vcs.resolveError = undefined;
        const retried = await run(vcs, db, store);
        expect(vcs.replyBodies).toEqual([
          "<!-- revu:ack -->\nNoted. Recorded rejected.\nResolve manually if automatic resolution is unavailable or rejected.",
        ]);
        expect(vcs.resolves).toEqual(["t-retry"]);
        expect(retried.diagnostics.join(" ")).not.toContain("resolve manually");
        expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint })).toMatchObject({
          outcome: "rejected",
          last_seen_comment_id: "h",
        });
        expect(vcs.checkoutCwds).toHaveLength(2);
        expect(vcs.checkoutExisted).toEqual([true, true]);
      } finally {
        db.close();
      }
    }));
}

test("feedback retries a learning-store failure without advancing the cursor", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("e"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-store", fp("e"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: intentional", at(1)),
      ]),
    ];
    const add = store.addLearning.bind(store);
    let fail = true;
    store.addLearning = async (input) => {
      if (fail) {
        fail = false;
        throw new Error("learning store unavailable");
      }
      return add(input);
    };
    const failed = await run(vcs, db, store);
    expect(failed.status).toBe("partial");
    expect(await store.list()).toEqual([]);
    expect(vcs.replies).toEqual([]);
    expect(vcs.resolves).toEqual([]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("e") })).toMatchObject({
      outcome: "rejected",
      learning_id: null,
      last_seen_comment_id: null,
    });
    const retried = await run(vcs, db, store);
    expect(retried).toMatchObject({ acked: 1, resolved: 1, learned: 1 });
    expect(await store.list()).toHaveLength(1);
    expect(vcs.replies).toEqual(["t-store"]);
    expect(vcs.resolves).toEqual(["t-store"]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("e") })?.last_seen_comment_id).toBe("h");
    db.close();
  }));

test("feedback reports transient resolve failures without permission wording", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("f"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-transient", fp("f"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu ignore: intentional", at(1)),
      ]),
    ];
    vcs.resolveError = new Error("HTTP 429 rate limited");
    const result = await run(vcs, db, store);
    expect(result.status).toBe("partial");
    expect(result.diagnostics.join(" ")).toContain("HTTP 429");
    expect(result.diagnostics.join(" ")).not.toContain("resolve manually");
    expect(result.resolved).toBe(0);
    expect(vcs.replies).toEqual(["t-transient"]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("f") })?.last_seen_comment_id).toBeNull();
    db.close();
  }));

test("feedback prInfo failure is partial and releases claim without writes", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    const vcs = new FakeVcs();
    vcs.prInfoError = new Error("x".repeat(500));
    vcs.threads = [
      thread("t-a", fp("a"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "fixed", at(1))]),
    ];
    const result = await run(vcs, db, store);
    expect(result.status).toBe("partial");
    expect(result.diagnostics.join(" ").length).toBeLessThan(400);
    expect(vcs.replies).toEqual([]);
    expect(vcs.resolves).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(db.claimFeedback({ repo, pr: 1, owner: "next" })).toBe(true);
    db.releaseFeedbackClaim({ repo, pr: 1, owner: "next" });
    db.close();
  }));

test("feedback uses cursor id inside same timestamp", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    db.advanceFindingCursor({
      repo,
      pr: 1,
      fingerprint: fp("a"),
      last_seen_comment_id: "h1",
      last_seen_at: at(1),
    });
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h1", "old", at(1)),
        comment("h2", "fixed", at(1)),
      ]),
    ];
    const result = await run(vcs, db, store);
    expect(result.trusted).toBe(1);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.last_seen_comment_id).toBe("h2");
    db.close();
  }));

test("feedback missing cursor keeps equal-time unseen comments", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    db.advanceFindingCursor({
      repo,
      pr: 1,
      fingerprint: fp("a"),
      last_seen_comment_id: "gone",
      last_seen_at: at(1),
    });
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [comment("o", "finding", at(0), "revu[bot]"), comment("h2", "fixed", at(1))]),
    ];
    const result = await run(vcs, db, store);
    expect(result.trusted).toBe(1);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.last_seen_comment_id).toBe("h2");
    db.close();
  }));

test("concurrent runFeedback same repo/PR uses deferred barrier: one winner side effects, loser partial", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-feedback-race-"));
  const path = join(dir, "state.db");
  try {
    const seed = await StateDb.open(path);
    seed.startRun({ id: "r1", repo, pr: 1, mode: "pr" });
    seed.recordSuccessfulPost({
      repo,
      pr: 1,
      head_sha: sha,
      summary_comment_id: "s1",
      run_id: "r1",
      findings: [posted(fp("a"))],
    });
    seed.close();
    const db1 = await StateDb.open(path);
    const db2 = await StateDb.open(path);
    await withStore(async (store) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const vcs1 = new FakeVcs();
      const vcs2 = new FakeVcs();
      for (const vcs of [vcs1, vcs2]) {
        vcs.threads = [
          thread("t-a", fp("a"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "fixed", at(1))]),
        ];
      }
      const originalList = vcs1.listThreads.bind(vcs1);
      vcs1.listThreads = async () => {
        await gate;
        return originalList();
      };
      const one = run(vcs1, db1, store, { expectedBotLogin: "revu[bot]" });
      const two = run(vcs2, db2, store, { expectedBotLogin: "revu[bot]" });
      const loser = await two;
      expect(loser.status).toBe("partial");
      release();
      const winner = await one;
      expect(winner).toMatchObject({ status: "ok", trusted: 1, acked: 1, resolved: 1 });
      expect(vcs1.replies.length + vcs2.replies.length).toBe(1);
      expect(vcs1.resolves.length + vcs2.resolves.length).toBe(1);
      expect(await store.list()).toHaveLength(0);
    });
    db1.close();
    db2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("feedback finally releases claims for early and thread failures", async () =>
  withStore(async (store) => {
    const cases = { list: "a", reply: "b", resolve: "c" } as const;
    for (const [failure, key] of Object.entries(cases)) {
      const db = await dbWith([posted(fp(key))]);
      const vcs = new FakeVcs();
      vcs.threads = [
        thread("t-a", fp(key), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "fixed", at(1))]),
      ];
      if (failure === "list") vcs.partial = true;
      if (failure === "reply") vcs.failReply.add("t-a");
      if (failure === "resolve") vcs.failResolve.add("t-a");
      const result = await run(vcs, db, store);
      expect(result.status).toBe("partial");
      expect(db.claimFeedback({ repo, pr: 1, owner: `after-${failure}` })).toBe(true);
      db.releaseFeedbackClaim({ repo, pr: 1, owner: `after-${failure}` });
      db.close();
    }
  }));

test("feedback renews before each thread and stops after lost renewal", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a")), posted(fp("b"))]);
    const renew = db.renewFeedbackClaim.bind(db);
    let renews = 0;
    (db as unknown as { renewFeedbackClaim: StateDb["renewFeedbackClaim"] }).renewFeedbackClaim = (input) => {
      renews++;
      return renews === 1 ? renew(input) : false;
    };
    const vcs = new FakeVcs();
    vcs.threads = ["a", "b"].map((x) =>
      thread(`t-${x}`, fp(x), [
        comment(`o${x}`, "finding", at(0), "revu[bot]"),
        comment(`h${x}`, "fixed", at(1)),
      ]),
    );
    const result = await run(vcs, db, store);
    expect(renews).toBe(3);
    expect(result.status).toBe("partial");
    expect(result.actionable).toBe(0);
    expect(result.questions).toBe(0);
    expect(vcs.replies).toEqual([]);
    expect(vcs.resolves).toEqual([]);
    db.close();
  }));

test("feedback claim expires during classifier and stops before durable or external writes", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("e"))]);
    const renew = db.renewFeedbackClaim.bind(db);
    let renews = 0;
    (db as unknown as { renewFeedbackClaim: StateDb["renewFeedbackClaim"] }).renewFeedbackClaim = (input) => {
      renews++;
      return renews <= 2 ? renew(input) : false;
    };
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-e", fp("e"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))]),
    ];
    const runner: Runner = {
      name: "runner",
      async run() {
        return {
          text: '```json\n{"outcome":"accepted","confidence":1}\n```',
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const result = await run(vcs, db, store, { runner });
    expect(result.status).toBe("partial");
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("e") })?.outcome).toBe("open");
    expect(vcs.replies).toEqual([]);
    expect(vcs.resolves).toEqual([]);
    expect(await store.list()).toEqual([]);
    db.close();
  }));

test("feedback CAS false surfaces partial", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("d"))]);
    (db as unknown as { advanceFindingCursor: StateDb["advanceFindingCursor"] }).advanceFindingCursor = () =>
      false;
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-d", fp("d"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "fixed", at(1))]),
    ];
    const result = await run(vcs, db, store);
    expect(result.status).toBe("partial");
    expect(result.diagnostics.join(" ")).toContain("feedback cursor advance lost");
    db.close();
  }));

test("feedback cleanup path still releases claim for reacquire", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("e"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-e", fp("e"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "false positive", at(1)),
      ]),
    ];
    await run(vcs, db, store);
    expect(db.claimFeedback({ repo, pr: 1, owner: "after-cleanup" })).toBe(true);
    expect(vcs.checkoutExisted[0]).toBe(true);
    expect(await exists(vcs.checkoutCwds[0] ?? "")).toBe(false);
    db.releaseFeedbackClaim({ repo, pr: 1, owner: "after-cleanup" });
    db.close();
  }));

test("feedback release throw still invokes cleanup and returns partial diagnostic", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("f"))]);
    const release = db.releaseFeedbackClaim.bind(db);
    (db as unknown as { releaseFeedbackClaim: StateDb["releaseFeedbackClaim"] }).releaseFeedbackClaim = (
      input,
    ) => {
      release(input);
      throw new Error("release failed ".repeat(40));
    };
    const vcs = new FakeVcs();
    vcs.threads = [
      thread(
        "t-f",
        fp("f"),
        [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))],
        true,
      ),
    ];
    const runner: Runner = {
      name: "runner",
      async run() {
        return {
          text: '```json\n{"outcome":"fixed","confidence":1}\n```',
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const result = await run(vcs, db, store, { runner });
    expect(result.status).toBe("partial");
    expect(result.diagnostics.join(" ")).toContain("feedback claim release failed");
    expect(result.diagnostics.join(" ").length).toBeLessThan(400);
    expect(await exists(vcs.checkoutCwds[0] ?? "")).toBe(false);
    db.close();
  }));

test("feedback excludes @revu review-thread replies before trust", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("f"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-f-command", fp("f"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "@revu review", at(1), "alice"),
      ]),
    ];

    const result = await run(vcs, db, store, { expectedBotLogin: "revu[bot]" });

    expect(result).toMatchObject({ processed: 1, trusted: 0, ignored: 2, acked: 0 });
    expect(vcs.replies).toEqual([]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("f") })?.outcome).toBe("open");
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("f") })?.last_seen_comment_id).toBe("h");
    expect((await run(vcs, db, store, { expectedBotLogin: "revu[bot]" })).processed).toBe(0);
    db.close();
  }));

function replyCalibration(model = "laya-test"): DecisionCalibration[] {
  return [
    {
      model,
      question: "reply",
      options: ["open", "accepted", "fixed", "rejected", "instruction", "question"],
      instructions_version: "2",
      temperature: 1,
    },
  ];
}

function replyConfig(mode: "off" | "shadow" | "active", backend: "off" | "laya-http" = "laya-http") {
  return ConfigSchema.parse({ ...config, decisions: { backend, reply: { mode, threshold: 0.9 } } });
}

function replyRunner(outcome = "accepted", calls?: { value: number }): Runner {
  return {
    name: "runner",
    async run() {
      if (calls) calls.value++;
      return {
        text: `\`\`\`json\n{"outcome":"${outcome}","confidence":0.7}\n\`\`\``,
        tokens_est: 0,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    },
    async check() {
      return { ok: true, detail: "ok" };
    },
  };
}

function replyRows(db: StateDb): Record<string, unknown>[] {
  return (db as unknown as { db: Database }).db
    .query(
      "SELECT subject_key, run_id, mode, used, label, label_source, probs_json FROM decisions WHERE question = 'reply' ORDER BY created_at, id",
    )
    .all() as Record<string, unknown>[];
}

async function withTouchedRepo<T>(fn: (repoPath: string, original: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "revu-fb-touched-"));
  try {
    await initRepo(dir);
    const original = await git(["rev-parse", "HEAD"], dir);
    await writeFile(join(dir, "a.ts"), "after\n");
    await git(["commit", "-am", "after"], dir);
    return await fn(dir, original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply decisions retain authoritative precedence and fail open", async () =>
  withStore(async (store) => {
    let calls = 0;
    let runnerCalls = 0;
    let closeCalls = 0;
    const states: Record<string, unknown>[] = [];
    const client: DecisionClient = {
      model: "laya-test",
      async decide(state) {
        calls++;
        states.push(state);
        return {
          answers: {
            reply: {
              probs: { open: 0.01, accepted: 0.9, fixed: 0.01, rejected: 0.01, instruction: 0.01, question: 0.01 },
            },
          },
          latency_ms: 1,
        };
      },
      async close() {
        closeCalls++;
      },
    };
    const db = await dbWith([posted(fp("a")), posted(fp("b"))]);
    const vcs = new FakeVcs();
    vcs.threads = [
      thread("t-a", fp("a"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))]),
      thread("t-b", fp("b"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "fixed", at(1))]),
    ];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      decisionClient: client,
      decisionCalibration: replyCalibration(),
      runner: replyRunner("rejected", { get value() { return runnerCalls; }, set value(value) { runnerCalls = value; } }),
    });
    expect([calls, runnerCalls]).toEqual([1, 0]);
    expect(closeCalls).toBe(0);
    expect(states[0]).toMatchObject({
      repo,
      pr: 1,
      thread_id: "t-a",
      fingerprint: fp("a"),
      path: "src/a.ts",
      title: "finding",
      severity: "high",
      rule_id: null,
      counts: { trusted_replies: 1, thread_comments: 2 },
      replies: [{ author: "alice", time: at(1), body: "ambiguous" }],
    });
    expect(Buffer.byteLength(JSON.stringify(states[0]), "utf8")).toBeLessThanOrEqual(900);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })).toMatchObject({
      outcome: "accepted",
      last_seen_comment_id: "h",
    });
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("b") })?.outcome).toBe("fixed");
    expect(vcs.replies.sort()).toEqual(["t-a", "t-b"]);
    expect(vcs.resolves.sort()).toEqual(["t-a", "t-b"]);
    expect(replyRows(db)).toEqual([
      expect.objectContaining({ subject_key: `${repo}#1#t-a#${fp("a")}`, run_id: null, mode: "active", used: 1, label: null, label_source: null, probs_json: expect.any(String) }),
    ]);
    db.close();
  }));

test("feedback decision recorder write failure remains ok and completes LLM outcome path", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("a"))]);
    db.insertDecision = () => {
      throw new Error("write failed");
    };
    const vcs = new FakeVcs();
    const runnerCalls = { value: 0 };
    const retained: string[] = [];
    vcs.threads = [
      thread("t-a-recorder", fp("a"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "ambiguous", at(1)),
      ]),
    ];
    const result = await run(vcs, db, store, {
      config: replyConfig("active"),
      expectedBotLogin: "revu[bot]",
      decisionClient: {
        model: "laya-test",
        async decide() {
          return { answers: { reply: { probs: { accepted: 0.8, open: 0.2 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration(),
      runner: replyRunner("accepted", runnerCalls),
      memory: {
        async retainOutcome(_finding: unknown, outcome: string) {
          retained.push(outcome);
          return { status: "ok" as const, retained: true, notes: [] };
        },
      } as unknown as HindsightClient,
    });
    expect(result).toMatchObject({ status: "ok", diagnostics: ["decision record failed"] });
    expect(runnerCalls.value).toBe(1);
    expect(retained).toEqual(["accepted"]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("a") })?.outcome).toBe("accepted");
    db.close();
  }));

test("feedback active threshold decision retains exact confidence and model note", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("b"))]);
    const vcs = new FakeVcs();
    let retained: { outcome: string; note: string | undefined } | undefined;
    vcs.threads = [
      thread("t-b-threshold", fp("b"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("h", "ambiguous", at(1)),
      ]),
    ];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      expectedBotLogin: "revu[bot]",
      decisionClient: {
        model: "laya-test",
        async decide() {
          return { answers: { reply: { probs: { accepted: 0.9, open: 0.1 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration(),
      memory: {
        async retainOutcome(_finding: unknown, outcome: string, note?: string) {
          retained = { outcome, note };
          return { status: "ok" as const, retained: true, notes: [] };
        },
      } as unknown as HindsightClient,
    });
    const row = replyRows(db)[0];
    const probabilities = JSON.parse(String(row?.probs_json)) as {
      calibrated: { probs: { accepted: number } };
    };
    expect(probabilities.calibrated.probs.accepted).toBe(0.9);
    expect(retained).toEqual({ outcome: "accepted", note: "decision model laya-test" });
    db.close();
  }));

test("feedback reply state clips multiple replies newest first within the decision limit", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("c"))]);
    const vcs = new FakeVcs();
    const states: Record<string, unknown>[] = [];
    const newest = "newest whole reply ".repeat(12);
    const next = "next reply clips ".repeat(100);
    const oldest = "oldest reply drops ".repeat(100);
    vcs.threads = [
      thread("t-c-clipping", fp("c"), [
        comment("o", "finding", at(0), "revu[bot]"),
        comment("oldest", oldest, at(1)),
        comment("next", next, at(2)),
        comment("newest", newest, at(3), "alice"),
      ]),
    ];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      expectedBotLogin: "revu[bot]",
      decisionClient: {
        model: "laya-test",
        async decide(state) {
          states.push(state);
          return { answers: { reply: { probs: { accepted: 0.9, open: 0.1 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration(),
    });
    const state = states[0];
    const replies = state?.replies as { author: string; body: string }[];
    expect(state).toMatchObject({
      repo,
      pr: 1,
      thread_id: "t-c-clipping",
      fingerprint: fp("c"),
      path: "src/a.ts",
      title: "finding",
      severity: "high",
      rule_id: null,
      counts: { trusted_replies: 3, thread_comments: 4 },
    });
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ author: "alice", body: newest });
    expect(replies[1]).toMatchObject({ author: "alice" });
    expect(replies[1]?.body.startsWith("next reply clips ")).toBe(true);
    expect(replies[1]?.body.length).toBeLessThan(next.length);
    expect(replies.some((reply) => reply.body.includes("oldest reply drops"))).toBe(false);
    expect(Buffer.byteLength(canonicalJson(state), "utf8")).toBeLessThanOrEqual(900);
    expect(
      Buffer.byteLength(
        canonicalJson({
          state,
          instructions: "Classify this review-thread reply by outcome.",
          options: ["open", "accepted", "fixed", "rejected", "instruction", "question"],
        }),
        "utf8",
      ),
    ).toBeLessThanOrEqual(3600);
    db.close();
  }));
// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply decision active below threshold falls through to LLM", async () =>
  withStore(async (store) => {
    let decisionCalls = 0;
    const runnerCalls = { value: 0 };
    const db = await dbWith([posted(fp("c"))]);
    const vcs = new FakeVcs();
    vcs.threads = [thread("t-c", fp("c"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))])];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      decisionClient: {
        model: "laya-test",
        async decide() {
          decisionCalls++;
          return { answers: { reply: { probs: { accepted: 0.8, open: 0.2 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration(),
      runner: replyRunner("accepted", runnerCalls),
    });
    expect([decisionCalls, runnerCalls.value]).toEqual([1, 1]);
    expect(replyRows(db)).toEqual([
      expect.objectContaining({ mode: "active", used: 0, label: "accepted", label_source: "llm", probs_json: expect.any(String) }),
    ]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("c") })?.outcome).toBe("accepted");
    db.close();
  }));

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply decision top ties fall through to the classifier", async () =>
  withStore(async (store) => {
    const db = await dbWith([posted(fp("c"))]);
    const vcs = new FakeVcs();
    const runnerCalls = { value: 0 };
    vcs.threads = [
      thread("t-tie", fp("c"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))]),
    ];
    await run(vcs, db, store, {
      config: ConfigSchema.parse({ ...config, decisions: { backend: "laya-http", reply: { mode: "active", threshold: 0.5 } } }),
      decisionClient: {
        model: "laya-test",
        async decide() {
          return { answers: { reply: { probs: { accepted: 0.5, rejected: 0.5 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration(),
      runner: replyRunner("accepted", runnerCalls),
    });
    expect(runnerCalls.value).toBe(1);
    expect(replyRows(db)).toEqual([
      expect.objectContaining({ used: 0, label: "accepted", label_source: "llm" }),
    ]);
    db.close();
  }));

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply decision null client fails open to LLM", async () =>
  withStore(async (store) => {
    const runnerCalls = { value: 0 };
    const db = await dbWith([posted(fp("d"))]);
    const vcs = new FakeVcs();
    vcs.threads = [thread("t-d", fp("d"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))])];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      decisionClient: null,
      decisionCalibration: replyCalibration(),
      runner: replyRunner("accepted", runnerCalls),
    });
    expect((await run(vcs, db, store, { config: replyConfig("active"), decisionClient: null, runner: replyRunner() })).status).toBe("ok");
    expect(runnerCalls.value).toBe(1);
    expect(replyRows(db)).toEqual([]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("d") })?.outcome).toBe("accepted");
    db.close();
  }));

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply decision thrown error fails open to LLM", async () =>
  withStore(async (store) => {
    let decisionCalls = 0;
    const runnerCalls = { value: 0 };
    const db = await dbWith([posted(fp("e"))]);
    const vcs = new FakeVcs();
    vcs.threads = [thread("t-e", fp("e"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))])];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      decisionClient: {
        model: "laya-test",
        async decide() {
          decisionCalls++;
          throw new Error("unavailable");
        },
      },
      decisionCalibration: replyCalibration(),
      runner: replyRunner("accepted", runnerCalls),
    });
    expect((await run(vcs, db, store, { config: replyConfig("active"), decisionClient: { model: "laya-test", async decide() { throw new Error("unavailable"); } }, decisionCalibration: replyCalibration(), runner: replyRunner() })).status).toBe("ok");
    expect([decisionCalls, runnerCalls.value]).toEqual([1, 1]);
    expect(replyRows(db)).toEqual([
      expect.objectContaining({ mode: "active", used: 0, label: "accepted", label_source: "llm", probs_json: null }),
    ]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("e") })?.outcome).toBe("accepted");
    db.close();
  }));

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply decision malformed choice fails open to LLM", async () =>
  withStore(async (store) => {
    let decisionCalls = 0;
    const runnerCalls = { value: 0 };
    const db = await dbWith([posted(fp("f"))]);
    const vcs = new FakeVcs();
    vcs.threads = [thread("t-f", fp("f"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))])];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      decisionClient: {
        model: "laya-test",
        async decide() {
          decisionCalls++;
          return { answers: { reply: { probs: { invalid: 1 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration(),
      runner: replyRunner("accepted", runnerCalls),
    });
    expect([decisionCalls, runnerCalls.value]).toEqual([1, 1]);
    expect(replyRows(db)).toEqual([
      expect.objectContaining({ mode: "active", used: 0, label: "accepted", label_source: "llm", probs_json: expect.any(String) }),
    ]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("f") })?.outcome).toBe("accepted");
    db.close();
  }));

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply decisions backend and mode off make no calls or rows", async () => {
  for (const [backend, mode] of [["off", "active"], ["laya-http", "off"]] as const) {
    await withStore(async (store) => {
      let decisionCalls = 0;
      const runnerCalls = { value: 0 };
      const db = await dbWith([posted(fp(backend === "off" ? "a" : "b"))]);
      const fingerprint = fp(backend === "off" ? "a" : "b");
      const vcs = new FakeVcs();
      vcs.threads = [thread(`t-${backend}`, fingerprint, [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))])];
      await run(vcs, db, store, {
        config: replyConfig(mode, backend),
        decisionClient: {
          model: "laya-test",
          async decide() {
            decisionCalls++;
            return { answers: { reply: { probs: { accepted: 1 } } }, latency_ms: 1 };
          },
        },
        decisionCalibration: replyCalibration(),
        runner: replyRunner("accepted", runnerCalls),
      });
      expect([decisionCalls, runnerCalls.value, replyRows(db)]).toEqual([0, 1, []]);
      expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint })?.outcome).toBe("accepted");
      db.close();
    });
  }
});

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback reply calibration mismatch remains shadow and falls through to LLM", async () =>
  withStore(async (store) => {
    let decisionCalls = 0;
    const runnerCalls = { value: 0 };
    const db = await dbWith([posted(fp("c"))]);
    const vcs = new FakeVcs();
    vcs.threads = [thread("t-i", fp("c"), [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))])];
    await run(vcs, db, store, {
      config: replyConfig("active"),
      decisionClient: {
        model: "laya-test",
        async decide() {
          decisionCalls++;
          return { answers: { reply: { probs: { accepted: 1 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration("wrong-model"),
      runner: replyRunner("accepted", runnerCalls),
    });
    expect([decisionCalls, runnerCalls.value]).toEqual([1, 1]);
    expect(replyRows(db)).toEqual([
      expect.objectContaining({ mode: "shadow", used: 0, label: "accepted", label_source: "llm", probs_json: expect.any(String) }),
    ]);
    expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("c") })?.outcome).toBe("accepted");
    db.close();
  }));

// biome-ignore format: focused P5 routing assertions retain compact matrix layout
test("feedback malformed classifier output after unused decision falls through to lineTouched without label", async () =>
  withTouchedRepo(async (repoPath, original) =>
    withStore(async (store) => {
      let decisionCalls = 0;
      const runnerCalls = { value: 0 };
      const db = await dbWith([posted(fp("d"))]);
      const vcs = new FakeVcs();
      const item = thread(
        "t-d",
        fp("d"),
        [comment("o", "finding", at(0), "revu[bot]"), comment("h", "ambiguous", at(1))],
        true,
      );
      item.file = "a.ts";
      const originalComment = item.comments[0];
      if (!originalComment) throw new Error("missing original comment");
      item.comments[0] = { ...originalComment, path: "a.ts", original_commit_id: original };
      vcs.threads = [item];
      await run(vcs, db, store, {
        repoPath,
        config: replyConfig("active"),
        decisionClient: {
          model: "laya-test",
          async decide() {
            decisionCalls++;
            return { answers: { reply: { probs: { accepted: 1 } } }, latency_ms: 1 };
          },
        },
        decisionCalibration: replyCalibration("wrong-model"),
        runner: {
          ...replyRunner("accepted", runnerCalls),
          async run() {
            runnerCalls.value++;
            return {
              text: "not json",
              tokens_est: 0,
              steps: 1,
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            };
          },
        },
      });
      expect([decisionCalls, runnerCalls.value]).toEqual([1, 1]);
      expect(replyRows(db)).toEqual([
        expect.objectContaining({ mode: "shadow", used: 0, label: null, label_source: null, probs_json: expect.any(String) }),
      ]);
      expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("d") })?.outcome).toBe("fixed");
      db.close();
    }),
  ), 20_000);
// biome-ignore format: bounded regression matrix keeps the repeated warning setup readable
test("feedback deduplicates decision warnings without hiding cursor failure", async () =>
  withStore(async (store) => {
    const fingerprints = Array.from({ length: 21 }, (_, index) => index.toString(16).padStart(40, "0"));
    const db = await dbWith(fingerprints.map((fingerprint) => posted(fingerprint)));
    db.insertDecision = () => {
      throw new Error("write failed");
    };
    db.advanceFindingCursor = () => false;
    const vcs = new FakeVcs();
    vcs.threads = fingerprints.map((fingerprint, index) =>
      thread(`t-warning-${index}`, fingerprint, [
        comment(`o-${index}`, "finding", at(0), "revu[bot]"),
        comment(`h-${index}`, "ambiguous", at(1)),
      ]),
    );
    const result = await run(vcs, db, store, {
      config: replyConfig("active"),
      decisionClient: {
        model: "laya-test",
        async decide() {
          return { answers: { reply: { probs: { accepted: 0.8, open: 0.2 } } }, latency_ms: 1 };
        },
      },
      decisionCalibration: replyCalibration(),
      runner: replyRunner("accepted"),
    });
    expect(result.status).toBe("partial");
    expect(result.diagnostics.filter((note) => note === "decision record failed")).toEqual(["decision record failed"]);
    expect(result.diagnostics).toContain("feedback cursor advance lost");
    expect(result.diagnostics.length).toBeLessThanOrEqual(20);
    db.close();
  }));

test("resolved range with unchanged first anchor and changed later line becomes fixed without a model", async () => {
  await withTouchedRepo(async (repoPath) => {
    await writeFile(join(repoPath, "a.ts"), "anchor\nbad\n");
    await git(["commit", "-am", "range before"], repoPath);
    const original = await git(["rev-parse", "HEAD"], repoPath);
    await writeFile(join(repoPath, "a.ts"), "anchor\ngood\n");
    await git(["commit", "-am", "range after"], repoPath);
    await withStore(async (store) => {
      const db = await dbWith([posted(fp("e"))]);
      try {
        const vcs = new FakeVcs();
        const item = thread(
          "t-range",
          fp("e"),
          [
            {
              ...comment("o", "finding", at(0), "revu[bot]"),
              path: "a.ts",
              original_commit_id: original,
              original_start_line: 1,
              original_line: 2,
            },
            comment("h", "ambiguous", at(1)),
          ],
          true,
        );
        item.file = "a.ts";
        vcs.threads = [item];
        await run(vcs, db, store, { repoPath });
        expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("e") })?.outcome).toBe("fixed");
      } finally {
        db.close();
      }
    });
  });
}, 20_000);

for (const endpoint of [null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
  test(`resolved edited start with original endpoint ${String(endpoint)}`, async () => {
    await withTouchedRepo(async (repoPath, original) => {
      await withStore(async (store) => {
        const db = await dbWith([posted(fp("f"))]);
        try {
          const vcs = new FakeVcs();
          const item = thread(
            "t-null-end",
            fp("f"),
            [
              {
                ...comment("o", "finding", at(0), "revu[bot]"),
                path: "a.ts",
                original_commit_id: original,
                original_start_line: 1,
                original_line: endpoint,
              },
              comment("h", "ambiguous", at(1)),
            ],
            true,
          );
          item.file = "a.ts";
          vcs.threads = [item];
          await run(vcs, db, store, { repoPath });
          expect(db.lookupFeedbackState({ repo, pr: 1, fingerprint: fp("f") })?.outcome).toBe(
            endpoint === null ? "fixed" : "open",
          );
        } finally {
          db.close();
        }
      });
    });
  }, 20_000);
}
