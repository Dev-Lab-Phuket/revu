import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/input/git.ts";
import * as inputPr from "../src/input/pr.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { OpenAICompatibleHttpError } from "../src/runner/openai-compatible.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { RunFailure, type RunOptions, type RunResult, type Runner } from "../src/runner/runner.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { Finding } from "../src/types.ts";
import type { PrInfo, VcsProvider } from "../src/vcs/provider.ts";

let cleanupError: Error | undefined;
let cleanupCalls = 0;
let preparedError: unknown;
const preparePrInput = inputPr.preparePrInput;
mock.module("../src/input/pr.ts", () => ({
  ...inputPr,
  preparePrInput: async (...args: Parameters<typeof preparePrInput>) => {
    const prepared = await preparePrInput(...args);
    if (!cleanupError && !preparedError) return prepared;
    const result = {
      ...prepared,
      cleanup: async () => {
        cleanupCalls++;
        await prepared.cleanup();
        if (cleanupError) throw cleanupError;
      },
    };
    if (preparedError)
      Object.defineProperty(result, "head_sha", {
        get: () => {
          throw preparedError;
        },
      });
    return result;
  },
}));
const { composeFixPrompt, runFixCommand } = await import("../src/fix/run.ts");

const usage = { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 };
const prices = { "openai/fixer": { input: 1, cached_input: 0.5, output: 3, cache_write: 2 } };
const finding: Finding = {
  id: "f",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/a.ts",
  line: 1,
  title: "Bug",
  body: "Fix it.",
  confidence: 1,
  fingerprint: "b".repeat(40),
  verdict: "real",
};
const result = (): RunResult => ({ text: "", tokens_est: 1, usage, steps: 2, usageComplete: true });

class FakeRunner implements Runner {
  readonly name = "fake";
  readonly calls: RunOptions[] = [];
  constructor(
    private readonly next: RunResult | Error = result(),
    private readonly edit?: (cwd: string) => Promise<void>,
  ) {}
  check = async () => ({ ok: true, detail: "ok" });
  run = async (options: RunOptions) => {
    this.calls.push(options);
    await this.edit?.(options.cwd);
    if (this.next instanceof Error) throw this.next;
    return this.next;
  };
}

async function fixture() {
  const repo = await mkdtemp(join(tmpdir(), "revu-fix-run-"));
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src", "a.ts"), "base\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "base"]);
  const base = await git(repo, ["rev-parse", "HEAD"]);
  await git(repo, ["checkout", "-b", "head"]);
  await writeFile(join(repo, "src", "a.ts"), "head\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "head"]);
  const head = await git(repo, ["rev-parse", "HEAD"]);
  const tree = await git(repo, ["rev-parse", "HEAD^{tree}"]);
  await git(repo, ["checkout", "main"]);
  return { repo, base, head, tree };
}

function snapshot(value: Awaited<ReturnType<typeof fixture>>): PrInfo {
  return {
    repo: "owner/repo",
    number: 1,
    base_sha: value.base,
    head_sha: value.head,
    base_ref: "main",
    head_ref: "head",
    author: "owner",
    head_repo: "owner/repo",
    is_cross_repository: false,
  };
}

class FakeVcs {
  readonly name = "fake";
  readonly calls: string[] = [];
  published = 0;
  mismatch = false;
  failPublish?: Error;
  committedFiles?: Array<{ path: string; text: string; mode: "100644" | "100755" }>;
  worktree?: string;
  constructor(
    private readonly repo: string,
    readonly snapshot: PrInfo,
    private readonly tree: string,
  ) {}
  prInfo = async () => {
    this.calls.push("prInfo");
    return this.mismatch ? { ...this.snapshot, head_sha: "c".repeat(40) } : this.snapshot;
  };
  checkoutWorktree = async (_ref: unknown, destination: string, repoPath: string) => {
    this.calls.push("checkout");
    this.worktree = destination;
    await git(repoPath, ["worktree", "add", "--detach", destination, this.snapshot.head_sha]);
  };
  createCommitFromFiles = async (options: {
    files: Array<{ path: string; text: string; mode: "100644" | "100755" }>;
  }) => {
    this.calls.push("commit");
    this.committedFiles = options.files;
    if (this.failPublish) throw this.failPublish;
    return {
      commit_sha: "c".repeat(40),
      tree_sha: "d".repeat(40),
      base_tree_sha: this.tree,
      blob_count: options.files.length,
    };
  };
  compareCommits = async (_repo: string, _parent: string, _commit: string) => {
    this.calls.push("compare");
    return {
      ahead_by: 1,
      total_commits: 1,
      files: [{ path: "src/a.ts", status: "modified" as const }],
    };
  };
  createRef = async () => {
    this.calls.push("ref");
    this.published++;
    return { status: "created" as const, sha: "c".repeat(40) };
  };
}

function command(
  value: Awaited<ReturnType<typeof fixture>>,
  runner: Runner,
  vcs: FakeVcs,
  overrides: Record<string, unknown> = {},
) {
  return {
    repoPath: value.repo,
    snapshot: vcs.snapshot,
    findings: [finding],
    comment_id: "1",
    created_at: "2026-09-22T01:02:03Z",
    branch_prefix: "revu/fix",
    verify_command: "true",
    limits: { max_files: 1, max_diff_bytes: 10_000 },
    timeout_ms: 1_000,
    verify_timeout_ms: 1_000,
    model: "openai/fixer",
    prices,
    max_cost_usd: 1,
    runner,
    recordPublication: () => true,
    vcs: vcs as unknown as VcsProvider,
    ...overrides,
  };
}

async function withFixture(run: (value: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const value = await fixture();
  try {
    await run(value);
  } finally {
    await rm(value.repo, { recursive: true, force: true });
  }
}

describe("fix host orchestration", () => {
  test("composes file-loaded fixer policy, plan, and exact allowlist", () => {
    expect(composeFixPrompt("# plan", ["src/a.ts", "src/z.ts"])).toContain(
      "# plan\n\n## Host allowlist\n- src/a.ts\n- src/z.ts",
    );
  });
  test("runs one confined fixer, verifies, and publishes once", async () =>
    withFixture(async (value) => {
      const snapshot: PrInfo = {
        repo: "owner/repo",
        number: 1,
        base_sha: value.base,
        head_sha: value.head,
        base_ref: "main",
        head_ref: "head",
        author: "owner",
        head_repo: "owner/repo",
        is_cross_repository: false,
      };
      const vcs = new FakeVcs(value.repo, snapshot, value.tree);
      const runner = new FakeRunner({ ...result(), billing: "subscription" }, async (cwd) =>
        writeFile(join(cwd, "src", "a.ts"), "fixed\n"),
      );
      const actual = await runFixCommand(command(value, runner, vcs));
      expect(actual).toMatchObject({
        status: "completed",
        billing: "subscription",
        branch: expect.stringContaining("revu/fix/"),
        commit_sha: "c".repeat(40),
        tree_sha: "d".repeat(40),
        ref_status: "created",
        files: [{ path: "src/a.ts" }],
      });
      expect(actual.diff_bytes).toBeGreaterThan(0);
      expect(actual).toMatchObject({ cost_usd: 0.000035, cost_complete: true });
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0]).toMatchObject({
        agent: "fixer",
        model: "openai/fixer",
        timeoutMs: 1_000,
        maxTurns: 40,
      });
      expect(runner.calls[0]?.prompt).toContain("## Host allowlist");
      expect(vcs.published).toBe(1);
    }));
  test("refuses fork and missing evidence before checkout or runner", async () =>
    withFixture(async (value) => {
      for (const fork of [true, false]) {
        const snapshot: PrInfo = {
          repo: "owner/repo",
          number: 1,
          base_sha: value.base,
          head_sha: value.head,
          base_ref: "main",
          head_ref: "head",
          author: "owner",
          head_repo: fork ? "fork/repo" : "owner/repo",
          is_cross_repository: false,
        };
        if (!fork) Reflect.deleteProperty(snapshot, "head_repo");
        const vcs = new FakeVcs(value.repo, snapshot, value.tree);
        const runner = new FakeRunner();
        const actual = await runFixCommand(command(value, runner, vcs));
        expect(actual.status).toBe("refused");
        expect(vcs.calls).toHaveLength(0);
        expect(runner.calls).toHaveLength(0);
      }
    }));
  test("rejects a prepared-head mismatch and cleans worktree", async () =>
    withFixture(async (value) => {
      const snapshot: PrInfo = {
        repo: "owner/repo",
        number: 1,
        base_sha: value.base,
        head_sha: value.head,
        base_ref: "main",
        head_ref: "head",
        author: "owner",
        head_repo: "owner/repo",
        is_cross_repository: false,
      };
      const vcs = new FakeVcs(value.repo, snapshot, value.tree);
      vcs.mismatch = true;
      const runner = new FakeRunner();
      const actual = await runFixCommand(command(value, runner, vcs));
      expect(actual).toMatchObject({ status: "refused", reply: "preparation failed" });
      expect(runner.calls).toHaveLength(0);
      expect(vcs.worktree).toBeString();
      expect(existsSync(vcs.worktree ?? "")).toBeFalse();
    }));
  test("fails rejected diffs and produces empty no-ops without downstream work", async () =>
    withFixture(async (value) => {
      const snapshot: PrInfo = {
        repo: "owner/repo",
        number: 1,
        base_sha: value.base,
        head_sha: value.head,
        base_ref: "main",
        head_ref: "head",
        author: "owner",
        head_repo: "owner/repo",
        is_cross_repository: false,
      };
      for (const edit of [async (cwd: string) => writeFile(join(cwd, "outside"), "no\n"), undefined]) {
        const vcs = new FakeVcs(value.repo, snapshot, value.tree);
        const actual = await runFixCommand(command(value, new FakeRunner(result(), edit), vcs));
        expect(actual.status).toBe(edit ? "failed" : "completed");
        expect(vcs.published).toBe(0);
        if (!edit) expect(actual).toMatchObject({ files: [], diff_bytes: 0 });
      }
    }));
  test("blocks publication after verification failure, timeout, abort, and runner failure", async () =>
    withFixture(async (value) => {
      const snapshot: PrInfo = {
        repo: "owner/repo",
        number: 1,
        base_sha: value.base,
        head_sha: value.head,
        base_ref: "main",
        head_ref: "head",
        author: "owner",
        head_repo: "owner/repo",
        is_cross_repository: false,
      };
      for (const verify of ["false", 'sh -c "sleep 1"']) {
        const vcs = new FakeVcs(value.repo, snapshot, value.tree);
        const runner = new FakeRunner(result(), async (cwd) =>
          writeFile(join(cwd, "src", "a.ts"), "fixed\n"),
        );
        const actual = await runFixCommand(
          command(value, runner, vcs, {
            verify_command: verify,
            verify_timeout_ms: verify === 'sh -c "sleep 1"' ? 1 : 1_000,
          }),
        );
        expect(actual.status).toBe("failed");
        expect(actual.verification).toBeDefined();
        expect(vcs.published).toBe(0);
      }
      const abortVcs = new FakeVcs(value.repo, snapshot, value.tree);
      const abort = await runFixCommand(
        command(value, new FakeRunner(), abortVcs, { signal: AbortSignal.abort() }),
      );
      expect(abort).toMatchObject({
        status: "failed",
        reply: "fixer execution failed",
      });
      expect(abort.verification).toBeUndefined();
      expect(abortVcs.published).toBe(0);
      const vcs = new FakeVcs(value.repo, snapshot, value.tree);
      const partial = new RunFailure("/private/secret ".repeat(1_000), {
        usage,
        steps: 7,
      });
      const actual = await runFixCommand(command(value, new FakeRunner(partial), vcs));
      expect(actual).toMatchObject({
        status: "failed",
        reply: "fixer execution failed",
        usage,
        run: { steps: 7 },
      });
      expect(actual.reply).not.toContain("/private");
      expect(Buffer.byteLength(actual.reply)).toBeLessThanOrEqual(4096);
    }));
  test("returns fixed publication failure and swallows cleanup errors", async () =>
    withFixture(async (value) => {
      const snapshot: PrInfo = {
        repo: "owner/repo",
        number: 1,
        base_sha: value.base,
        head_sha: value.head,
        base_ref: "main",
        head_ref: "head",
        author: "owner",
        head_repo: "owner/repo",
        is_cross_repository: false,
      };
      const vcs = new FakeVcs(value.repo, snapshot, value.tree);
      vcs.failPublish = new Error("/private/secret");
      const actual = await runFixCommand(
        command(
          value,
          new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
          vcs,
        ),
      );
      expect(actual).toMatchObject({ status: "failed", reply: "publication failed" });
      expect(vcs.published).toBe(0);
    }));
  test("fails completed results when cleanup rejects without losing metadata", async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      cleanupError = new Error("/private/cleanup-secret ".repeat(1_000));
      try {
        const actual = await runFixCommand(
          command(
            value,
            new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
            vcs,
          ),
        );
        expect(actual).toMatchObject({
          status: "failed",
          branch: expect.stringContaining("revu/fix/"),
          commit_sha: "c".repeat(40),
          tree_sha: "d".repeat(40),
          ref_status: "created",
          usage,
          cost_usd: 0.000035,
          cost_complete: true,
          verification: { status: "passed" },
          files: [{ path: "src/a.ts" }],
        });
        expect(actual.reply).toContain("fix published");
        expect(actual.reply).toEndWith("; cleanup failed");
        expect(actual.reply).not.toContain("/private/cleanup-secret");
        expect(Buffer.byteLength(actual.reply)).toBeLessThanOrEqual(4096);
      } finally {
        cleanupError = undefined;
      }
    }));
  test("keeps primary fixer failure when cleanup rejects", async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      cleanupError = new Error("/private/cleanup-secret");
      try {
        const actual = await runFixCommand(
          command(value, new FakeRunner(new RunFailure("primary failure", { usage, steps: 7 })), vcs),
        );
        expect(actual).toMatchObject({
          status: "failed",
          usage,
          run: { steps: 7 },
          cost_usd: 0.000035,
          cost_complete: true,
        });
        expect(actual.reply).toContain("fixer execution failed");
        expect(actual.reply).toEndWith("; cleanup failed");
        expect(actual.reply).not.toContain("/private/cleanup-secret");
      } finally {
        cleanupError = undefined;
      }
    }));
  test("preserves an unexpected primary exception when cleanup rejects", async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      const primaryError = new Error("primary unexpected");
      cleanupError = new Error("/private/cleanup-secret");
      preparedError = primaryError;
      cleanupCalls = 0;
      try {
        await expect(runFixCommand(command(value, new FakeRunner(), vcs))).rejects.toBe(primaryError);
        expect(cleanupCalls).toBe(1);
      } finally {
        cleanupError = undefined;
        preparedError = undefined;
      }
    }));
  test("preserves a non-Error primary throw after successful cleanup", async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      const primaryError = { message: "primary unexpected" };
      preparedError = primaryError;
      cleanupCalls = 0;
      try {
        await expect(runFixCommand(command(value, new FakeRunner(), vcs))).rejects.toBe(primaryError);
        expect(cleanupCalls).toBe(1);
      } finally {
        preparedError = undefined;
      }
    }));
  test("caps known complete cost before diff inspection or verification", async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      const actual = await runFixCommand(
        command(
          value,
          new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
          vcs,
          { max_cost_usd: 0.000034 },
        ),
      );
      expect(actual).toMatchObject({
        status: "failed",
        reply: "cost limit exceeded",
        cost_usd: 0.000035,
        cost_complete: true,
      });
      expect(actual.verification).toBeUndefined();
      expect(vcs.published).toBe(0);
    }));
  test("returned API billing wins over a subscription planning route", async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      const runner = Object.assign(
        new FakeRunner({ ...result(), billing: "api" }, async (cwd) =>
          writeFile(join(cwd, "src", "a.ts"), "fixed\n"),
        ),
        { billingForModel: () => "subscription" as const },
      );
      const actual = await runFixCommand(command(value, runner, vcs, { max_cost_usd: 0.000034 }));
      expect(actual).toMatchObject({ status: "failed", reply: "cost limit exceeded", billing: "api" });
      expect(vcs.published).toBe(0);
    }));
  test("publishes with unpriced or incomplete usage", async () =>
    withFixture(async (value) => {
      for (const [overrides, next, expected] of [
        [{ model: "unpriced", prices: {}, max_cost_usd: 0.000034 }, result(), undefined],
        [{ max_cost_usd: 0.000034 }, { ...result(), usageComplete: false }, 0.000035],
      ] as const) {
        const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
        const actual = await runFixCommand(
          command(
            value,
            new FakeRunner(next, async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
            vcs,
            overrides,
          ),
        );
        expect(actual).toMatchObject({ status: "completed", cost_complete: false });
        expect(actual.cost_usd).toBe(expected);
        expect(vcs.published).toBe(1);
      }
    }));
  test("publishes the post-verification diff and rejects post-verification out-of-scope changes", async () =>
    withFixture(async (value) => {
      const published = new FakeVcs(value.repo, snapshot(value), value.tree);
      const completed = await runFixCommand(
        command(
          value,
          new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
          published,
          { verify_command: 'sh -c "echo verified > src/a.ts"' },
        ),
      );
      expect(completed).toMatchObject({
        status: "completed",
        files: [{ path: "src/a.ts", text: "verified\n" }],
      });
      expect(published.committedFiles).toEqual([{ path: "src/a.ts", text: "verified\n", mode: "100644" }]);

      const rejected = new FakeVcs(value.repo, snapshot(value), value.tree);
      const failed = await runFixCommand(
        command(
          value,
          new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
          rejected,
          { verify_command: 'sh -c "echo nope > outside.ts"' },
        ),
      );
      expect(failed).toMatchObject({ status: "failed", reason: expect.any(String) });
      expect(rejected.published).toBe(0);
    }));
  test("records publication before creating the ref and blocks the ref when recording fails", async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      let calls = 0;
      let returned = false;
      const actual = await runFixCommand(
        command(
          value,
          new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
          vcs,
          {
            recordPublication: async (publication: { branch: string; commit_sha: string }) => {
              calls++;
              expect(vcs.published).toBe(0);
              expect(publication.commit_sha).toBe("c".repeat(40));
              await Promise.resolve();
              returned = true;
              return true;
            },
          },
        ),
      );
      expect(actual).toMatchObject({ status: "completed", commit_sha: "c".repeat(40) });
      expect(calls).toBe(1);
      expect(returned).toBeTrue();
      for (const throws of [false, true]) {
        let callbackCalls = 0;
        const retry = new FakeVcs(value.repo, snapshot(value), value.tree);
        const retryResult = await runFixCommand(
          command(
            value,
            new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
            retry,
            {
              recordPublication: () => {
                callbackCalls++;
                if (callbackCalls === 1) {
                  if (throws) throw new Error("nope");
                  return false;
                }
                return true;
              },
            },
          ),
        );
        expect(retryResult.status).toBe("completed");
        expect(callbackCalls).toBe(2);
        expect(retry.published).toBe(1);
      }
      for (const throws of [false, true]) {
        let callbackCalls = 0;
        const retry = new FakeVcs(value.repo, snapshot(value), value.tree);
        const retryResult = await runFixCommand(
          command(
            value,
            new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
            retry,
            {
              recordPublication: () => {
                callbackCalls++;
                if (throws) throw new Error("nope");
                return false;
              },
            },
          ),
        );
        expect(retryResult).toMatchObject({ status: "failed", reply: "publication failed" });
        expect(callbackCalls).toBe(2);
        expect(retry.published).toBe(0);
      }
    }));
});

test("maps publication abort and cleans the worktree", async () =>
  withFixture(async (value) => {
    const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
    const controller = new AbortController();
    vcs.compareCommits = async () => {
      vcs.calls.push("compare");
      controller.abort();
      return {
        ahead_by: 1,
        total_commits: 1,
        files: [{ path: "src/a.ts", status: "modified" as const }],
      };
    };
    const actual = await runFixCommand(
      command(
        value,
        new FakeRunner(result(), async (cwd) => writeFile(join(cwd, "src", "a.ts"), "fixed\n")),
        vcs,
        {
          signal: controller.signal,
          recordPublication: () => true,
        },
      ),
    );
    expect(actual).toMatchObject({
      status: "failed",
      reply: "publication aborted",
      files: expect.any(Array),
    });
    expect(vcs.published).toBe(0);
    expect(existsSync(vcs.worktree ?? "")).toBe(false);
  }));

for (const outcome of ["success", "cap", "4xx", "timeout", "abort"] as const)
  test(`Direct fixer host scope, cleanup and publication: ${outcome}`, async () =>
    withFixture(async (value) => {
      const vcs = new FakeVcs(value.repo, snapshot(value), value.tree);
      const controller = new AbortController();
      let captured: RunOptions | undefined;
      let requests = 0;
      let clock = 0;
      const direct = new DirectRunner({
        registry: loadAgentRegistry(),
        policy: normalizeToolPolicy({ ignore: [] }),
        models: [["openai/fixer", "local"]],
        endpoints: {
          local: {
            transport: "openai-compatible",
            base_url: "http://127.0.0.1:1",
            request_timeout_ms: 1000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
          },
        },
        now: () => clock,
        request: async () => {
          requests++;
          if (requests > 1 && outcome === "4xx") throw new OpenAICompatibleHttpError(400, "bad");
          if (requests > 1 && outcome === "abort") controller.abort();
          if (requests === 1 && outcome === "timeout") clock = 1001;
          return {
            content: requests === 1 ? "" : "done",
            finish_reason: "stop",
            usage: { prompt_tokens: 1, cached_tokens: 0, completion_tokens: 1, reasoning_tokens: 0 },
            ...(requests === 1
              ? {
                  tool_calls: [
                    {
                      id: "edit",
                      function: {
                        name: "edit_file",
                        arguments: JSON.stringify({ path: "src/a.ts", old_text: "head", new_text: "fixed" }),
                      },
                    },
                  ],
                }
              : {}),
          };
        },
      });
      const runner: Runner = {
        name: "direct",
        check: async () => ({ ok: true, detail: "stub" }),
        run: async (options) => {
          captured = options;
          expect(await git(options.cwd, ["rev-parse", "HEAD"])).toBe(value.head);
          expect(options.writeScope?.root).toBe(await realpath(options.cwd));
          expect(options.writeScope?.files.map((file) => file.path)).toEqual(["src/a.ts"]);
          expect(Object.isFrozen(options.writeScope)).toBe(true);
          expect(Object.isFrozen(options.writeScope?.files)).toBe(true);
          expect(Object.isFrozen(options.writeScope?.files[0])).toBe(true);
          expect(options.writeScope?.maxFileBytes).toBe(1_048_576);
          expect(options.maxTurns).toBe(40);
          return direct.run(outcome === "cap" ? { ...options, maxTurns: 1 } : options);
        },
      };
      const actual = await runFixCommand(command(value, runner, vcs, { signal: controller.signal }));
      expect(captured?.cwd).not.toBe(value.repo);
      expect(actual.status).toBe(outcome === "success" || outcome === "cap" ? "completed" : "failed");
      expect(vcs.published).toBe(outcome === "success" || outcome === "cap" ? 1 : 0);
      if (outcome === "cap") expect(actual.run?.finalized_after_cap).toBe(true);
      expect(await readFile(join(value.repo, "src/a.ts"), "utf8")).toBe("base\n");
      expect(await git(value.repo, ["rev-parse", "HEAD"])).toBe(value.base);
      expect(existsSync(vcs.worktree ?? "")).toBe(false);
      expect(JSON.stringify(actual)).not.toContain("tool_evidence");
    }));
