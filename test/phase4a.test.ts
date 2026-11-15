import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { runLocalReview } from "../src/cli/local.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { type Config, ConfigSchema } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import {
  chunkRerunManifestV3,
  chunkReviewInput,
  isRecordedRunInput,
  reconstructRecordedChunk,
  recordedRunInputRef,
} from "../src/input/chunk.ts";
import { enrichCallerContext, loadReviewedSources, prepareStagedInput } from "../src/input/git.ts";
import { preparePrInput } from "../src/input/pr.ts";
import { LearningStore, __learningTestHooks, __learningTestSeams } from "../src/memory/learnings.ts";
import type { RunOptions, RunResult, Runner } from "../src/runner/runner.ts";
import type { StaticResult, StaticRunner } from "../src/stages/static.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding, Learning, RiskReport } from "../src/types.ts";
import type { PrInfo, PrRef, ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";

async function runIsolatedLocalReview(opts: Parameters<typeof runLocalReview>[0]) {
  const state = opts.state ?? (await StateDb.open(":memory:"));
  try {
    return await runLocalReview({ ...opts, state });
  } finally {
    if (!opts.state) state.close();
  }
}
const config = (repo: string, learnings: "user" | "repo" = "repo"): Config =>
  ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { reviewers: ["correctness", "guidelines"] },
    repos: [{ path: repo, learnings }],
  });

test("injects matching learnings into reviewer and verifier prompts", async () => {
  const repo = await repoWithChange();
  const store = await storeWith(repo, [
    learning({ kind: "exception", pattern: "a.ts", statement: "accepted fallback" }),
  ]);
  try {
    const runner = new FakeRunner([json([finding({ source: "correctness", rule_id: "r1" })]), json([])]);
    await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo),
      runner,
      context: ctx(),
      staticRunner: noStatic,
      learningStore: store,
    });
    expect(runner.calls[0]?.prompt).toContain("accepted fallback");
    expect(runner.calls[1]?.prompt).toContain("accepted fallback");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("production store resolves repo and user path modes", async () => {
  const repo = await repoWithChange();
  const home = await mkdtemp(join(tmpdir(), "revu-home-"));
  const old = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = home;
    await storeWith(repo, [learning({ pattern: "a.ts", rule_id: "repo-rule" })]);
    await storeWith(
      repo,
      [learning({ pattern: "a.ts", rule_id: "user-rule" })],
      join(home, "revu", "learnings", "owner~name.yaml"),
    );
    const repoRunner = new FakeRunner([json([finding({ rule_id: "repo-rule" })])]);
    const userRunner = new FakeRunner([json([finding({ rule_id: "user-rule" })])]);
    expect(
      (
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config: config(repo, "repo"),
          runner: repoRunner,
          context: ctx(),
          staticRunner: noStatic,
        })
      ).findings,
    ).toBe(0);
    expect(
      (
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config: config(repo, "user"),
          runner: userRunner,
          context: ctx(),
          staticRunner: noStatic,
        })
      ).findings,
    ).toBe(0);
  } finally {
    if (old === undefined) Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
    else process.env.XDG_CONFIG_HOME = old;
    await rm(home, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("missing production learning store fails open in local and PR", async () => {
  const repo = await repoWithChange("https://github.com/owner/bad-repo.git");
  const state = await StateDb.open(":memory:");
  const out: string[] = [];
  try {
    const local = await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo, "user"),
      runner: new FakeRunner([json([finding()]), json([])]),
      context: ctx(),
      staticRunner: noStatic,
      stdout: (s) => out.push(s),
    });
    const pr = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      config: config(repo, "user"),
      runner: new FakeRunner([json([finding()]), json([])]),
      provider: new FakeVcs(repo, false, "owner/bad-repo"),
      context: ctx(),
      staticRunner: noStatic,
      state,
      stdout: (s) => out.push(s),
    });
    expect(local.findings).toBe(1);
    expect(pr.findings).toBe(1);
    expect(out.join("\n")).toContain("Plan: profile standard");
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("exception suppresses PR/local findings and records hits only after approved output", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const store = await storeWith(repo, [
    learning({ id: "L-0001", kind: "exception", pattern: "a.ts", rule_id: "r1" }),
  ]);
  try {
    const local = await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo),
      runner: new FakeRunner([json([finding({ rule_id: "r1" })])]),
      context: ctx(),
      staticRunner: noStatic,
      learningStore: store,
    });
    expect(local.findings).toBe(0);
    expect((await store.list())[0]?.hits).toBe(1);
    const pr = await runPrReview({
      number: 1,
      repo,
      post: true,
      config: config(repo),
      runner: new FakeRunner([json([finding({ rule_id: "r1" })])]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
      learningStore: store,
    });
    expect(pr.inline).toBe(0);
    expect((await store.list())[0]?.hits).toBe(2);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("rules and preferences never suppress", async () => {
  const repo = await repoWithChange();
  const store = await storeWith(repo, [
    learning({ id: "L-0001", kind: "rule", pattern: "a.ts", rule_id: "r1" }),
    learning({ id: "L-0002", kind: "preference", pattern: "a.ts", rule_id: "r1" }),
  ]);
  try {
    const out = await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo),
      runner: new FakeRunner([json([finding({ rule_id: "r1" })])]),
      context: ctx(),
      staticRunner: noStatic,
      learningStore: store,
    });
    expect(out.findings).toBe(1);
    expect((await store.list()).map((item) => item.hits)).toEqual([0, 0]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("PR dry-run with matching exception suppresses without post or hits", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const provider = new FakeVcs(repo);
  const store = await storeWith(repo, [learning({ kind: "exception", pattern: "a.ts" })]);
  try {
    const out = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      config: config(repo),
      runner: new FakeRunner([json([finding()]), json([])]),
      provider,
      context: ctx(),
      staticRunner: noStatic,
      state,
      learningStore: store,
    });
    expect(out.inline).toBe(0);
    expect(provider.postCalls).toHaveLength(0);
    expect((await store.list())[0]?.hits).toBe(0);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("successful post records state/hits exactly; post failure records neither", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const store = await storeWith(repo, [
    learning({ id: "L-0001", kind: "exception", pattern: "a.ts", rule_id: "skip" }),
  ]);
  try {
    await runPrReview({
      number: 1,
      repo,
      post: true,
      config: config(repo),
      runner: new FakeRunner([json([finding({ rule_id: "keep" }), finding({ rule_id: "skip" })])]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
      learningStore: store,
    });
    expect(state.postedFingerprints("owner/name", 1).size).toBe(1);
    expect((await store.list())[0]?.hits).toBe(1);
    await expect(
      runPrReview({
        number: 2,
        repo,
        post: true,
        config: config(repo),
        runner: new FakeRunner([json([finding({ rule_id: "skip" })])]),
        provider: new FakeVcs(repo, true),
        context: ctx(),
        staticRunner: noStatic,
        state,
        learningStore: store,
      }),
    ).rejects.toThrow(/post failed/);
    expect((await store.list())[0]?.hits).toBe(1);
    expect(state.getPrState("owner/name", 2)).toBeNull();
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 60_000);

test("malformed YAML and lock timeout fail open with stdout diagnostics", async () => {
  const repo = await repoWithChange();
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-bad-"));
  const out: string[] = [];
  try {
    const malformed = new LearningStore(join(dir, "bad.yaml"));
    await writeFile(malformed.path, "{ nope");
    expect(
      (
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config: config(repo),
          runner: new FakeRunner([json([finding()])]),
          context: ctx(),
          staticRunner: noStatic,
          learningStore: malformed,
          stdout: (s) => out.push(s),
        })
      ).findings,
    ).toBe(1);
    const locked = await storeWith(
      repo,
      [learning({ pattern: "a.ts", rule_id: "r1" })],
      join(dir, "locked.yaml"),
    );
    await writeFile(`${locked.path}.lock`, JSON.stringify({ pid: process.pid, time: Date.now() }));
    expect(
      (
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config: config(repo),
          runner: new FakeRunner([json([finding({ rule_id: "r1" })])]),
          context: ctx(),
          staticRunner: noStatic,
          learningStore: locked,
          stdout: (s) => out.push(s),
        })
      ).findings,
    ).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("matching learning suppresses and records a local hit", async () => {
  const repo = await repoWithChange();
  const store = await storeWith(repo, [learning({ pattern: "a.ts", rule_id: "r1" })]);
  try {
    const out = await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo),
      runner: new FakeRunner([json([finding({ rule_id: "r1" })])]),
      context: ctx(),
      staticRunner: noStatic,
      learningStore: store,
    });
    expect(out.findings).toBe(0);
    expect((await store.list())[0]?.hits).toBe(1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("loaded matching treats glob-like changed paths as literal filenames", async () => {
  const file = `${"dir/".repeat(80)}~[literal]*?.ts`;
  const matched = LearningStore.matchLoaded([learning({ pattern: "**/*.ts" })], [file]);
  expect(file.length).toBeGreaterThan(300);
  expect(matched.map((item) => item.id)).toEqual(["L-0001"]);
  expect(LearningStore.matchLoaded([learning({ pattern: "nope.ts" })], [file])).toEqual([]);
});

test("same timestamp/random writes in one directory publish distinct stores", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-collide-"));
  const oldNow = __learningTestHooks.now;
  const oldRandom = __learningTestHooks.random;
  __learningTestHooks.now = () => 123;
  __learningTestHooks.random = () => "same";
  try {
    const a = new LearningStore(join(dir, "a.yaml"));
    const b = new LearningStore(join(dir, "b.yaml"));
    await Promise.all([
      a.addLearning({ ...learning({ statement: "a" }), source: { pr: 1, thread: "a", author: "a" } }),
      b.addLearning({ ...learning({ statement: "b" }), source: { pr: 1, thread: "b", author: "a" } }),
    ]);
    expect(await readFile(a.path, "utf8")).toContain("statement: a");
    expect(await readFile(b.path, "utf8")).toContain("statement: b");
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    __learningTestHooks.now = oldNow;
    __learningTestHooks.random = oldRandom;
    await rm(dir, { recursive: true, force: true });
  }
});

test("old lock owner cannot remove successor lock token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-lock-owner-"));
  const lock = join(dir, "learnings.yaml.lock");
  try {
    await writeFile(lock, JSON.stringify({ pid: process.pid, time: 2, token: "new" }));
    await __learningTestSeams.removeOwnedLock(lock, { pid: process.pid, time: 1, token: "old" });
    expect(await readFile(lock, "utf8")).toContain("new");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PR abort after run start marks run aborted, skips post, and removes worktree", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const provider = new FakeVcs(repo);
  const controller = new AbortController();
  const output: string[] = [];
  let worktree = "";
  const originalCheckout = provider.checkoutWorktree.bind(provider);
  provider.checkoutWorktree = async (ref, dest) => {
    worktree = dest;
    await originalCheckout(ref, dest);
  };
  const runner: Runner = {
    name: "abort",
    async run(opts) {
      expect(opts.signal).toBe(controller.signal);
      if (opts.agent === "verifier") {
        controller.abort(new Error("stop"));
        throw new Error("stop");
      }
      return {
        text: correctnessOutput(opts.prompt, json([finding()])),
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    },
    async check() {
      return { ok: true, detail: "ok" };
    },
  };
  try {
    await expect(
      runPrReview({
        number: 1,
        repo,
        post: true,
        config: config(repo),
        runner,
        provider,
        context: ctx(),
        staticRunner: noStatic,
        state,
        signal: controller.signal,
        outputFormat: "stream-json",
        stdout: (line) => output.push(line),
      }),
    ).rejects.toThrow(/^stop$/);
    expect(provider.postCalls).toHaveLength(0);
    expect(await Bun.file(worktree).exists()).toBe(false);
    expect(output.join("\n")).toContain('"type":"run.failed"');
    expect(output.join("\n")).toContain('"status":"aborted"');
    const rows = (state as unknown as { db: { query: (sql: string) => { all: () => unknown[] } } }).db
      .query("SELECT status, pid FROM runs")
      .all();
    expect(rows).toEqual([{ status: "aborted", pid: null }]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("local abort after run start marks run aborted without masking abort", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  const output: string[] = [];
  const runner: Runner = {
    name: "abort",
    async run(opts) {
      expect(opts.signal).toBe(controller.signal);
      if (opts.agent === "verifier") {
        controller.abort(new Error("stop"));
        throw new Error("stop");
      }
      return {
        text: correctnessOutput(opts.prompt, json([finding()])),
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    },
    async check() {
      return { ok: true, detail: "ok" };
    },
  };
  try {
    await expect(
      runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: config(repo),
        runner,
        context: ctx(),
        staticRunner: noStatic,
        state,
        runId: "local-abort",
        signal: controller.signal,
        outputFormat: "stream-json",
        stdout: (line) => output.push(line),
      }),
    ).rejects.toThrow(/^stop$/);
    expect(await stat(join(repo, ".revu", "reports")).catch(() => null)).toBeNull();
    expect(output.join("\n")).toContain('"type":"run.failed"');
    expect(output.join("\n")).toContain('"status":"aborted"');
    expect(state.getRun("local-abort")?.status).toBe("aborted");
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("local successful finalization completes started run", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    const result = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo),
      runner: new FakeRunner([json([finding()])]),
      context: ctx(),
      staticRunner: noStatic,
      state,
      runId: "local-finalization",
    });
    expect(result.findings).toBe(1);
    expect(state.getRun("local-finalization")?.status).toBe("completed");
    expect(await Bun.file(result.reportPath).exists()).toBe(true);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("local and PR text output keep progress on stderr and reports on stdout", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    const localStdout: string[] = [];
    const localStderr: string[] = [];
    await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo),
      runner: new FakeRunner([json([finding()])]),
      context: partialGit(),
      staticRunner: noStatic,
      stdout: (s) => localStdout.push(s),
      stderr: (s) => localStderr.push(s),
    });
    expect(localStderr.join("\n")).toContain("Stage static start");
    expect(localStderr.join("\n")).toContain("escalation: not eligible (risk partial, provider git)");
    expect(localStdout.join("\n")).toContain("a.ts:2");
    expect(localStdout.join("\n")).not.toContain("Stage static start");

    const prStdout: string[] = [];
    const prStderr: string[] = [];
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      config: config(repo),
      runner: new FakeRunner([json([finding()])]),
      provider: new FakeVcs(repo),
      context: partialGit(),
      staticRunner: noStatic,
      state,
      stdout: (s) => prStdout.push(s),
      stderr: (s) => prStderr.push(s),
    });
    expect(prStderr.join("\n")).toContain("Stage static start");
    expect(prStderr.join("\n")).toContain("selected by global: standard; high risk entries: 1");
    expect(prStderr.join("\n")).not.toContain("escalation: not eligible");
    expect(prStdout.join("\n")).toContain("Dry run: 1 findings");
    expect(prStdout.join("\n")).not.toContain("Stage static start");
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("json output emits one final object on stdout and no progress", async () => {
  const repo = await repoWithChange();
  try {
    const stdout: string[] = [];
    const stderr: string[] = [];
    await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: config(repo),
      runner: new FakeRunner([json([finding()])]),
      context: ctx(),
      staticRunner: noStatic,
      outputFormat: "json",
      stdout: (s) => stdout.push(s),
      stderr: (s) => stderr.push(s),
    });
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0] ?? "{}").findings).toHaveLength(1);
    expect(stderr.join("\n")).not.toContain('type":"progress');
    expect(stderr.join("\n")).not.toContain("Stage ");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("programmatic callers cannot use obsolete json format boolean", () => {
  type LocalOpts = Parameters<typeof runLocalReview>[0];
  type PrOpts = Parameters<typeof runPrReview>[0];
  // @ts-expect-error obsolete format selector
  const local: Partial<LocalOpts> = { json: true };
  // @ts-expect-error obsolete format selector
  const pr: Partial<PrOpts> = { json: true };
  expect([local, pr]).toHaveLength(2);
});

class FakeRunner implements Runner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  constructor(private outputs: string[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
    const complete = (text: string): RunResult => ({
      text,
      tokens_est: 1,
      steps: 1,
      usage,
      usageComplete: true,
    });
    const documentation = documentationCandidates(opts.prompt);
    if (opts.agent === "verifier" && opts.prompt.includes("# Documentation inventory"))
      return complete(
        JSON.stringify(
          documentationIds(opts.prompt).map((candidate_id) => ({
            candidate_id,
            classification: "repository_only",
            claims: [],
          })),
        ),
      );
    if (opts.agent === "verifier") {
      const candidates = opts.prompt.slice(
        opts.prompt.indexOf("## Candidates"),
        opts.prompt.indexOf("## Untrusted documentation evidence"),
      );
      const ids = [...candidates.matchAll(/"id": "([^"]+)/g)].map((match) => match[1]);
      return complete(
        JSON.stringify(
          ids.map((id, index) => ({
            id,
            verdict: "real",
            line: 2,
            reason: "ok",
            reason_source: "repository",
            evidence_claims: [],
            ...(documentation[index]
              ? {
                  documentation: {
                    ...documentation[index],
                    reason_source: "repository",
                    evidence_claims: [],
                    claims: [],
                  },
                }
              : {}),
          })),
        ),
      );
    }
    if (opts.agent === "reviewer")
      return complete(correctnessOutput(opts.prompt, this.outputs.shift() ?? "[]"));
    throw new Error(`unexpected fake runner agent: ${opts.agent}`);
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function documentationCandidates(prompt: string) {
  return [
    ...new Map(
      [...prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)"[\s\S]*?"group_id"\s*:\s*"([^"\n]+)"/g)]
        .map((match) => [match[1], { candidate_id: match[1] ?? "", group_id: match[2] ?? "" }] as const)
        .filter(([candidate_id]) => candidate_id !== "..."),
    ).values(),
  ];
}

function documentationIds(prompt: string) {
  return [
    ...new Set([...prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)].map((match) => match[1])),
  ].filter((candidate_id) => candidate_id !== "...");
}

class FakeVcs implements VcsProvider {
  readonly name = "fake";
  postCalls: ReviewPostOptions[] = [];
  constructor(
    private repo: string,
    private failPost = false,
    private repoKey = "owner/name",
  ) {}
  async prInfo(ref: PrRef): Promise<PrInfo> {
    return {
      ...ref,
      repo: this.repoKey,
      base_sha: await gitOut(this.repo, ["rev-parse", "HEAD~1"]),
      head_sha: await gitOut(this.repo, ["rev-parse", "HEAD"]),
      base_ref: "main",
      head_ref: "pr",
      author: "bob",
    };
  }
  async prDiff() {
    return "";
  }
  async listOpenPrs() {
    return [];
  }
  async checkoutWorktree(_ref: PrRef, dest: string) {
    await git(this.repo, ["clone", this.repo, dest]);
  }
  async postReview(_ref: PrRef, opts: ReviewPostOptions) {
    if (this.failPost) throw new Error("post failed");
    this.postCalls.push(opts);
    return {
      commentIds: Object.fromEntries(
        opts.comments.map((comment, index) => [comment.fingerprint, `c${index}`]),
      ),
      summaryId: `s${this.postCalls.length}`,
    };
  }
  async currentUser() {
    return "me";
  }
  async listThreads() {
    return { status: "ok" as const, threads: [], notes: [] };
  }
  async reply() {}
  async resolveThread() {}
  async checkRunAnnotations() {
    return { status: "ok" as const, annotations: [] };
  }
  async downloadArtifact() {
    return "missing" as const;
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

const noStatic = (): StaticRunner => ({
  kind: "host",
  run: async (): Promise<StaticResult> => ({ tool: "none", status: "skipped", findings: [] }),
});

function ctx(): ContextProvider {
  return {
    name: "ctx",
    toolHints: () => "ctx",
    riskReport: async (): Promise<RiskReport> => ({ status: "ok", summary: "ok", entries: [] }),
    excerpt: async () => "",
    check: async () => ({ ok: true, detail: "ok" }),
  };
}

function partialGit(): ContextProvider {
  return {
    ...ctx(),
    name: "git",
    riskReport: async () => ({
      status: "partial" as const,
      summary: "partial",
      entries: [
        {
          file: "a.ts",
          symbol: "a",
          fan_in: -1,
          flows: [],
          has_test: "yes" as const,
          priority: "high" as const,
        },
      ],
    }),
  };
}

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: randomUUID(),
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 2,
    title: "bug",
    body: "body",
    confidence: 1,
    verdict: "n/a",
    ...overrides,
  };
}

function learning(overrides: Partial<Learning> = {}): Learning {
  return {
    id: "L-0001",
    kind: "exception",
    scope: "path",
    pattern: "a.ts",
    statement: "accepted",
    source: { pr: 1, thread: "t", author: "a" },
    hits: 0,
    last_hit: null,
    created: "2026-09-03",
    ...overrides,
  };
}

async function storeWith(
  repo: string,
  records: Learning[],
  path = join(repo, ".revu", "learnings.yaml"),
): Promise<LearningStore> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringify(records));
  return new LearningStore(path);
}

function json(items: Finding[]) {
  return JSON.stringify(items);
}

function correctnessOutput(prompt: string, text: string): string {
  return prompt.includes("## Role instructions: correctness")
    ? `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
${text}`
    : text;
}

async function repoWithChange(remote = "https://github.com/owner/name.git"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p4a-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", remote]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await writeFile(join(dir, "a.ts"), "one\ntwo\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "head"]);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
}
async function gitOut(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}

test("pre-start abort preserves signal reason without state rows or events", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  const output: string[] = [];
  controller.abort(new Error("signal stop"));
  try {
    for (const run of [
      () =>
        runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config: config(repo),
          runner: new FakeRunner([]),
          context: ctx(),
          staticRunner: noStatic,
          state,
          runId: "local-pre-abort",
          signal: controller.signal,
          outputFormat: "stream-json",
          stdout: (line) => output.push(line),
        }),
      () =>
        runPrReview({
          number: 1,
          repo,
          dryRun: true,
          config: config(repo),
          runner: new FakeRunner([]),
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: noStatic,
          state,
          runId: "pr-pre-abort",
          signal: controller.signal,
          outputFormat: "stream-json",
          stdout: (line) => output.push(line),
        }),
    ])
      await expect(run()).rejects.toThrow(/^signal stop$/);
    expect(state.getRun("local-pre-abort")).toBeNull();
    expect(state.getRun("pr-pre-abort")).toBeNull();
    expect(output).toEqual([]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("local staged and PR worktree preserve prepared declaration chunks", async () => {
  const stagedSource = [
    "export function first() {",
    '  const marker = "STAGED";',
    ...Array.from({ length: 230 }, (_, index) => ["  const first", index, " = ", index, ";"].join("")),
    "  return marker;",
    "}",
    "export function second() {",
    ...Array.from({ length: 230 }, (_, index) => ["  const second", index, " = ", index, ";"].join("")),
    "  return first();",
    "}",
    "",
  ].join("\n");
  const run = async (mode: "staged" | "pr") => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const runner = new FakeRunner([]);
    const runId = ["prepared-", mode].join("");
    try {
      await writeFile(join(repo, "a.ts"), stagedSource);
      await writeFile(join(repo, "caller.ts"), "import { first } from './a';\nfirst();\n");
      if (mode === "staged") await git(repo, ["add", "a.ts", "caller.ts"]);
      else {
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "head"]);
      }
      await writeFile(join(repo, "a.ts"), "export const marker = 'DEV_CHECKOUT';\n");
      const reviewConfig = ConfigSchema.parse({
        ...config(repo),
        review: { reviewers: ["correctness"], review_tests: "full" },
      });
      if (mode === "staged")
        await runLocalReview({
          mode: "staged",
          repo,
          config: reviewConfig,
          runner,
          context: ctx(),
          staticRunner: noStatic,
          state,
          runId,
          noCache: true,
        });
      else
        await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          config: reviewConfig,
          runner,
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: noStatic,
          state,
          runId,
        });
      const row = (
        state as unknown as {
          db: { query: (sql: string) => { get: (id: string) => { payload_json: string } } };
        }
      ).db
        .query("SELECT payload_json FROM run_inputs WHERE run_id = ?")
        .get(runId);
      const recorded = JSON.parse(row.payload_json) as {
        chunks: {
          chunk: { id: string };
          source: { hunks: { text: string }[] };
          work?: {
            kind: string;
            semantic_id: string;
            callers?: { callers: { file: string }[] };
          };
        }[];
      };
      const chunks = recorded.chunks;
      const body = chunks.filter((chunk) => chunk.work?.kind === "body");
      const file = chunks.filter((chunk) => chunk.work?.kind === "file-level");
      expect(body.length).toBeGreaterThan(0);
      expect(file).toHaveLength(1);
      expect(chunks.map((chunk) => chunk.chunk.id)).toEqual([
        ...new Set(chunks.map((chunk) => chunk.chunk.id)),
      ]);
      expect(chunks.map((chunk) => chunk.work?.semantic_id)).toEqual([
        ...new Set(chunks.map((chunk) => chunk.work?.semantic_id)),
      ]);
      const prepared = [...body, ...file];
      expect(prepared.every((chunk) => chunk.source.hunks.some((hunk) => hunk.text.includes("STAGED")))).toBe(
        true,
      );
      expect(
        prepared.every((chunk) => chunk.source.hunks.every((hunk) => !hunk.text.includes("DEV_CHECKOUT"))),
      ).toBe(true);
      expect(file[0]?.work?.callers?.callers.map((caller) => caller.file)).toContain("caller.ts");
      const prompts = runner.calls.filter((call) => call.agent === "reviewer").map((call) => call.prompt);
      expect(prompts.filter((prompt) => prompt.includes("STAGED"))).toHaveLength(body.length * 2);
      expect(prompts.filter((prompt) => prompt.includes("### Caller evidence"))).toHaveLength(1);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  };
  await run("staged");
  await run("pr");
}, 30_000);

test("local and PR isolate unavailable eligible source fallback chunks", async () => {
  for (const mode of ["staged", "pr"] as const) {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const runner = new FakeRunner([]);
    const output: string[] = [];
    const runId = `fallback-${mode}`;
    try {
      await writeFile(
        join(repo, "large.ts"),
        Array.from({ length: 401 }, (_, index) => `export const value${index} = ${index};`).join("\n"),
      );
      await writeFile(join(repo, "small.ts"), "export const small = true;\n");
      await git(repo, ["add", "large.ts", "small.ts"]);
      const prepared =
        mode === "staged"
          ? await prepareStagedInput(repo)
          : await (async () => {
              await git(repo, ["commit", "-m", "eligible source"]);
              return preparePrInput(repo, { repo: "owner/name", number: 1 }, new FakeVcs(repo));
            })();
      await rm(join(prepared.cwd, "large.ts"));
      const reviewConfig = ConfigSchema.parse({
        ...config(repo),
        review: { reviewers: ["correctness"], review_tests: "full" },
      });
      const result =
        mode === "staged"
          ? await runLocalReview({
              mode,
              repo,
              preparedInput: prepared,
              config: reviewConfig,
              runner,
              context: ctx(),
              staticRunner: noStatic,
              state,
              runId,
              noCache: true,
              outputFormat: "stream-json",
              stdout: (line) => output.push(line),
            })
          : await runPrReview({
              number: 1,
              repo,
              preparedInput: prepared as Awaited<ReturnType<typeof preparePrInput>>,
              provider: new FakeVcs(repo),
              dryRun: true,
              config: reviewConfig,
              runner,
              context: ctx(),
              staticRunner: noStatic,
              state,
              runId,
              outputFormat: "stream-json",
              stdout: (line) => output.push(line),
            });
      expect(result.exitCode).toBe(0);
      expect(state.getRun(runId)).toMatchObject({ status: "completed", chunks: 2 });
      expect(output.some((line) => line.includes("run.failed"))).toBe(false);

      const row = (
        state as unknown as {
          db: { query: (sql: string) => { get: (id: string) => { payload_json: string } } };
        }
      ).db
        .query("SELECT payload_json FROM run_inputs WHERE run_id = ?")
        .get(runId);
      const recorded: unknown = JSON.parse(row.payload_json);
      expect(isRecordedRunInput(recorded)).toBe(true);
      if (!isRecordedRunInput(recorded) || recorded.version !== 2)
        throw new Error("recorded v2 input missing");
      const fallback = recorded.chunks.filter(
        (chunk) => chunk.work.kind === "ordinary" && chunk.work.fallback !== undefined,
      );
      expect(fallback).toHaveLength(1);
      expect(fallback[0]).toMatchObject({
        chunk: { files: ["large.ts"] },
        work: { kind: "ordinary", fallback: { file: "large.ts", reason: "snapshot-unavailable" } },
      });
      expect(
        recorded.chunks.filter((chunk) => chunk.work.kind === "body" || chunk.work.kind === "file-level"),
      ).toEqual([]);
      const small = recorded.chunks.find((chunk) => chunk.chunk.files.includes("small.ts"));
      expect(small?.work.kind).toBe("ordinary");
      expect(small?.work.kind === "ordinary" ? small.work.fallback : undefined).toBeUndefined();
      expect(recorded.chunks.map((chunk) => chunk.work.semantic_id)).toEqual(
        recorded.chunks.map((chunk) => chunk.chunk.id),
      );
      expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(
        recorded.chunks.length * 2,
      );
      expect(runner.calls.some((call) => call.prompt.includes("### Caller evidence"))).toBe(false);

      const stored = state.getRunInput(runId, recorded.repo, recordedRunInputRef(recorded));
      expect(stored).not.toBeNull();
      const replay = reconstructRecordedChunk(
        stored ?? undefined,
        chunkRerunManifestV3(recorded, fallback[0]?.chunk.id ?? ""),
        repo,
      );
      expect(replay).toMatchObject({
        available: true,
        input: { work: { kind: "ordinary", fallback: { file: "large.ts", reason: "snapshot-unavailable" } } },
      });
      if (mode === "pr") await expect(stat(dirname(prepared.cwd))).rejects.toThrow();
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }
}, 30_000);

test("finalized declaration plan guards local and PR runs without hidden tasks", async () => {
  const source = [
    "export function first() {",
    ...Array.from({ length: 230 }, (_, index) => `  const first${index} = ${index};`),
    "}",
    "export function second() {",
    ...Array.from({ length: 230 }, (_, index) => `  const second${index} = ${index};`),
    "}",
    "",
  ].join("\n");
  for (const mode of ["staged", "pr"] as const) {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      await writeFile(join(repo, "a.ts"), source);
      await writeFile(join(repo, "caller.ts"), "import { first } from './a';\nfirst();\n");
      if (mode === "staged") await git(repo, ["add", "a.ts", "caller.ts"]);
      else {
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "head"]);
      }
      const invoke = async (
        review: Partial<Config["review"]>,
        runner: FakeRunner,
        runId: string,
        force = false,
        output: string[] = [],
      ) => {
        const options = {
          config: ConfigSchema.parse({
            ...config(repo),
            review: { ...config(repo).review, profile: "triage", ...review },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner,
          context: ctx(),
          staticRunner: noStatic,
          state,
          runId,
          force,
          outputFormat: "stream-json" as const,
          stdout: (line: string) => output.push(line),
        };
        return mode === "staged"
          ? runLocalReview({ mode, repo, noCache: true, ...options })
          : runPrReview({ number: 1, repo, post: false, provider: new FakeVcs(repo), ...options });
      };
      const baseline = new FakeRunner([]);
      await invoke({ reviewers: ["correctness"], review_tests: "full" }, baseline, `${mode}-limit`);
      const reviewCalls = baseline.calls.filter((call) => call.agent === "reviewer");
      const N = reviewCalls.length;
      expect(N).toBeGreaterThan(1);
      expect(reviewCalls.filter((call) => call.prompt.includes("### Caller evidence"))).toHaveLength(1);
      const atLimit = new FakeRunner([]);
      expect(
        (
          await invoke(
            { reviewers: ["correctness"], review_tests: "full", max_planned_runs: N },
            atLimit,
            `${mode}-at-limit`,
          )
        ).exitCode,
      ).toBe(0);
      expect(atLimit.calls.filter((call) => call.agent === "reviewer")).toHaveLength(N);

      const refusedOutput: string[] = [];
      const refusedRunner = new FakeRunner([]);
      const refused = await invoke(
        { reviewers: ["correctness"], review_tests: "full", max_planned_runs: N - 1 },
        refusedRunner,
        `${mode}-refused`,
        false,
        refusedOutput,
      );
      expect(refused).toMatchObject({ exitCode: 2, plannedRuns: N, maxPlannedRuns: N - 1 });
      expect(refusedRunner.calls).toEqual([]);
      expect(state.getRun(`${mode}-refused`)).toMatchObject({ status: "refused", planned: N, completed: 0 });
      expect(refusedOutput.join("\n")).toContain('"reason":"size"');

      const forced = new FakeRunner([]);
      const forcedResult = await invoke(
        { reviewers: ["correctness"], review_tests: "full", max_planned_runs: N - 1 },
        forced,
        `${mode}-forced`,
        true,
      );
      expect(forcedResult.exitCode).toBe(0);
      expect(forced.calls.filter((call) => call.agent === "reviewer")).toHaveLength(N);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }
}, 60_000);

test("local and PR exact reruns preserve recorded chunks without fresh caller scans", async () => {
  for (const mode of ["staged", "pr"] as const) {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const runner = new FakeRunner([]);
    const runId = `exact-${mode}`;
    try {
      await writeFile(join(repo, "caller.ts"), "import { first } from './a';\nfirst(); // ORIGINAL_CALLER\n");
      await git(repo, ["add", "caller.ts"]);
      await git(repo, ["commit", "-m", "caller"]);
      await writeFile(
        join(repo, "a.ts"),
        [
          "export function first() {",
          ...Array.from({ length: 230 }, (_, index) => `  const first${index} = ${index};`),
          "}",
          "export function second() {",
          ...Array.from({ length: 230 }, (_, index) => `  const second${index} = ${index};`),
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(join(repo, "small.ts"), "export const small = true;\n");
      if (mode === "staged") await git(repo, ["add", "a.ts", "small.ts"]);
      else {
        await git(repo, ["add", "a.ts", "small.ts"]);
        await git(repo, ["commit", "-m", "review"]);
      }
      const prepared =
        mode === "staged"
          ? await prepareStagedInput(repo)
          : await preparePrInput(repo, { repo: "owner/name", number: 1 }, new FakeVcs(repo));
      const exactChunks = await enrichCallerContext(
        prepared,
        chunkReviewInput(
          prepared,
          new Map(),
          { maxFiles: 100, maxDiffLines: 10_000 },
          await loadReviewedSources(prepared),
        ),
      );
      expect(exactChunks.map((chunk) => chunk.work?.kind)).toEqual(
        expect.arrayContaining(["ordinary", "body", "file-level"]),
      );
      const fileChunk = exactChunks.find((chunk) => chunk.work?.kind === "file-level");
      if (fileChunk?.work?.kind !== "file-level") throw new Error("file-level chunk missing");
      const originalCaller = fileChunk.work.callers;
      expect(originalCaller.status).toBe("ok");
      expect(originalCaller.callers.some((caller) => caller.text.includes("ORIGINAL_CALLER"))).toBe(true);
      await writeFile(
        join(prepared.cwd, "caller.ts"),
        "import { first } from './a';\nfirst(); // FRESH_CALLER\n",
      );
      const reviewConfig = ConfigSchema.parse({
        ...config(repo),
        review: { reviewers: ["correctness"], review_tests: "full" },
      });
      const result =
        mode === "staged"
          ? await runLocalReview({
              mode,
              repo,
              preparedInput: prepared,
              exactChunks,
              config: reviewConfig,
              runner,
              context: ctx(),
              staticRunner: noStatic,
              state,
              runId,
              noCache: true,
            })
          : await runPrReview({
              number: 1,
              repo,
              preparedInput: prepared as Awaited<ReturnType<typeof preparePrInput>>,
              exactChunks,
              dryRun: true,
              provider: new FakeVcs(repo),
              config: reviewConfig,
              runner,
              context: ctx(),
              staticRunner: noStatic,
              state,
              runId,
            });
      expect(result.exitCode).toBe(0);
      const row = (
        state as unknown as {
          db: { query: (sql: string) => { get: (id: string) => { payload_json: string } } };
        }
      ).db
        .query("SELECT payload_json FROM run_inputs WHERE run_id = ?")
        .get(runId);
      const recorded: unknown = JSON.parse(row.payload_json);
      expect(isRecordedRunInput(recorded)).toBe(true);
      if (!isRecordedRunInput(recorded) || recorded.version !== 2)
        throw new Error("recorded v2 input missing");
      expect<unknown>(recorded.chunks.map((chunk) => ({ id: chunk.chunk.id, work: chunk.work }))).toEqual(
        exactChunks.map((chunk) => ({ id: chunk.chunk.id, work: chunk.work })),
      );
      const prompts = runner.calls.filter((call) => call.agent === "reviewer").map((call) => call.prompt);
      expect(prompts.join("\n")).toContain("ORIGINAL_CALLER");
      expect(prompts.join("\n")).not.toContain("FRESH_CALLER");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }
}, 30_000);
