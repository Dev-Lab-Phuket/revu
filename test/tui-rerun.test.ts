import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rerunChunk } from "../src/cli/tui-rerun.ts";
import { chunkRerunManifest, chunkReviewInput } from "../src/input/chunk.ts";
import { materializeRecordedInput } from "../src/input/git.ts";
import type { OutputEvent } from "../src/output/protocol.ts";
import type { DiffHunk, ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: "owner/repo",
  cwd: "/old-worktree",
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["a.ts", "b.ts"],
  hunks: [hunk("a.ts", 1), hunk("b.ts", 2)],
};

function fixture(events: { sequence: number; event: OutputEvent }[]) {
  const calls: Array<{ after?: number; limit?: number }> = [];
  const reviews: unknown[] = [];
  return {
    calls,
    reviews,
    options: {
      cwd: "/fresh-worktree",
      uuid: () => "new-run",
      state: {
        listOutputEvents: (_runId: string, page: { after?: number; limit?: number } = {}) => {
          calls.push(page);
          return events.filter((item) => item.sequence > (page.after ?? 0)).slice(0, page.limit);
        },
      },
      review: async (request: unknown) => void reviews.push(request),
      materialize: async (_repo: string, source: ReviewInput) => ({
        ...source,
        cwd: "/fresh-worktree",
        cleanup: async () => undefined,
      }),
    },
  };
}

function history(manifests: unknown[]) {
  return [
    {
      sequence: 1,
      event: {
        type: "run.started" as const,
        ts: "now",
        run_id: "old-run",
        mode: "branch" as const,
        repo: "owner/repo",
        profile: "standard",
        reason: "test",
        plan: {
          chunks: 2,
          reviewers: [],
          samples: { correctness: 0, guidelines: 0, security: 0 },
          review_runs: 0,
        },
        rerun: { chunks: manifests as never },
      },
    },
    {
      sequence: 2,
      event: {
        type: "finding.added" as const,
        ts: "now",
        run_id: "old-run",
        finding: {
          id: "11111111-1111-4111-8111-111111111111",
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "b.ts",
          line: 2,
          title: "test",
          body: "test",
          confidence: 1,
          verdict: "real",
        },
      },
    },
    {
      sequence: 3,
      event: {
        type: "run.completed" as const,
        ts: "now",
        run_id: "old-run",
        stats: { findings_n: 0 },
        exit_code: 0,
      },
    },
  ] as { sequence: number; event: OutputEvent }[];
}

test("reruns exact persisted chunk deep without posting or bypassing guards", async () => {
  const chunks = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  const first = chunks[0];
  const second = chunks[1];
  if (!first || !second) throw new Error("missing chunks");
  const manifest = chunkRerunManifest(second);
  const { options, reviews, calls } = fixture(history([chunkRerunManifest(first), manifest]));

  expect(
    await rerunChunk(options, { runId: "old-run", findingId: "11111111-1111-4111-8111-111111111111" }),
  ).toEqual({
    status: "committed",
  });
  expect(calls).toEqual([{ after: 0, limit: 1000 }]);
  expect(reviews).toEqual([
    expect.objectContaining({
      runId: "new-run",
      sourceRunId: "old-run",
      manifest,
      input: { ...second, cwd: "/fresh-worktree" },
      profile: "deep",
      post: false,
      dryRun: true,
      bypassMaxPlannedRuns: false,
      bypassMaxCost: false,
      bypassSize: false,
    }),
  ]);
  expect((reviews[0] as { input: typeof second }).input.hunks).toBe(second.hunks);
});

test("returns unavailable for wrong chunk, legacy, and malformed manifests", async () => {
  const [chunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  if (!chunk) throw new Error("missing chunk");
  for (const manifests of [[], [{ version: 0 }], [{ ...chunkRerunManifest(chunk), source: {} }]]) {
    const { options, reviews } = fixture(history(manifests));
    expect(
      await rerunChunk(options, { runId: "old-run", chunkId: manifests.length ? chunk.chunk.id : "wrong" }),
    ).toEqual({
      status: "failed",
      message: "rerun input unavailable",
    });
    expect(reviews).toEqual([]);
  }
});

test("returns unavailable for incomplete or dishonest history", async () => {
  const [chunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  if (!chunk) throw new Error("missing chunk");
  const manifest = chunkRerunManifest(chunk);
  const incomplete = history([manifest]).slice(0, 1);
  const duplicateBase = history([manifest]);
  const duplicateTerminal = duplicateBase[2];
  if (!duplicateTerminal) throw new Error("missing terminal");
  const duplicate = [...duplicateBase, { ...duplicateTerminal, sequence: 4 }];
  const wrongRun = history([manifest]);
  const wrongTerminal = wrongRun[2];
  if (!wrongTerminal) throw new Error("missing terminal");
  wrongRun[2] = { ...wrongTerminal, event: { ...wrongTerminal.event, run_id: "other" } };
  for (const events of [incomplete, duplicate, wrongRun]) {
    const { options, reviews } = fixture(events);
    expect(await rerunChunk(options, { runId: "old-run", chunkId: chunk.chunk.id })).toEqual({
      status: "failed",
      message: "rerun input unavailable",
    });
    expect(reviews).toEqual([]);
  }
});

test("aborts held rerun after runner observes signal and cleans prepared input", async () => {
  const [, chunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  if (!chunk) throw new Error("missing chunk");
  const controller = new AbortController();
  const order: string[] = [];
  let observed = false;
  const result = await rerunChunk(
    {
      cwd: "/fresh-worktree",
      uuid: () => "new-run",
      state: { listOutputEvents: () => history([chunkRerunManifest(chunk)]) },
      materialize: async (_repo, source) => ({
        ...source,
        cwd: "/fresh-worktree",
        cleanup: async () => void order.push("cleanup"),
      }),
      review: async (request) => {
        observed = request.signal === controller.signal;
        order.push("runner");
        controller.abort(new Error("stopped"));
        return { exitCode: 0 };
      },
    },
    { runId: "old-run", findingId: "11111111-1111-4111-8111-111111111111" },
    controller.signal,
  );
  expect(result).toEqual({ status: "aborted", message: "rerun aborted" });
  expect(observed).toBe(true);
  expect(order).toEqual(["runner", "cleanup"]);
});

test("retains review failure when cleanup rejects", async () => {
  const [, chunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  if (!chunk) throw new Error("missing chunk");
  const { options } = fixture(history([chunkRerunManifest(chunk)]));
  options.materialize = async (_repo, source) => ({
    ...source,
    cwd: "/fresh-worktree",
    cleanup: async () => {
      throw new Error("cleanup rejected");
    },
  });
  options.review = async () => {
    throw new Error("review rejected");
  };

  expect(
    await rerunChunk(options, { runId: "old-run", findingId: "11111111-1111-4111-8111-111111111111" }),
  ).toEqual({
    status: "failed",
    message: "review rejected; cleanup failed: cleanup rejected",
  });
});

test("retains abort when cleanup rejects", async () => {
  const [, chunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  if (!chunk) throw new Error("missing chunk");
  const controller = new AbortController();
  const { options } = fixture(history([chunkRerunManifest(chunk)]));
  options.materialize = async (_repo, source) => ({
    ...source,
    cwd: "/fresh-worktree",
    cleanup: async () => {
      throw new Error("cleanup rejected");
    },
  });
  options.review = async () => {
    controller.abort(new Error("stopped"));
  };

  expect(
    await rerunChunk(
      options,
      { runId: "old-run", findingId: "11111111-1111-4111-8111-111111111111" },
      controller.signal,
    ),
  ).toEqual({
    status: "aborted",
    message: "rerun aborted; cleanup failed: cleanup rejected",
  });
});

test("real Git reruns clean v2 worktrees before success, failure, and abort settle", async () => {
  const repo = await fixtureRepo();
  const link = `${repo}-link`;
  try {
    await writeFile(join(repo, "b.ts"), "base\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "base"]);
    await symlink(repo, link, "dir");
    const sha = await gitOutput(repo, ["rev-parse", "HEAD"]);
    const baseline = await gitOutput(repo, ["worktree", "list", "--porcelain"]);
    const source: ReviewInput = {
      repo: "owner/repo",
      cwd: "/recorded",
      mode: "branch",
      base_sha: sha,
      head_sha: sha,
      changed_files: ["b.ts"],
      hunks: [hunk("b.ts", 1)],
    };
    const [chunk] = chunkReviewInput(source, new Map(), { maxFiles: 1, maxDiffLines: 100 });
    if (!chunk) throw new Error("missing chunk");
    const manifest = chunkRerunManifest(chunk);
    for (const mode of ["success", "failure", "aborted"] as const) {
      const controller = new AbortController();
      let cleanupCalls = 0;
      let materialized = "";
      const result = await rerunChunk(
        {
          cwd: link,
          uuid: () => "new-run",
          state: { listOutputEvents: () => history([manifest]) },
          materialize: async (checkout, replay, signal) => {
            const prepared = await materializeRecordedInput(checkout, replay, signal);
            materialized = prepared.cwd;
            return {
              ...prepared,
              cleanup: async () => {
                cleanupCalls++;
                await prepared.cleanup();
              },
            };
          },
          review: async () => {
            if (mode === "failure") throw new Error("review failed");
            if (mode === "aborted") controller.abort(new Error("stopped"));
            return { exitCode: 0 };
          },
        },
        { runId: "old-run", findingId: "11111111-1111-4111-8111-111111111111" },
        mode === "success" ? undefined : controller.signal,
      );
      expect(result.status).toBe(
        mode === "success" ? "committed" : mode === "failure" ? "failed" : "aborted",
      );
      expect(cleanupCalls).toBe(1);
      expect(await Bun.file(materialized).exists()).toBe(false);
      expect(await gitOutput(repo, ["worktree", "list", "--porcelain"])).toBe(baseline);
    }
  } finally {
    await rm(link, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

async function fixtureRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-rerun-"));
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "revu@example.com"]);
  await git(repo, ["config", "user.name", "revu"]);
  return repo;
}

async function git(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trimEnd();
}

function hunk(file: string, line: number): DiffHunk {
  return { file, new_start: line, new_lines: 1, added_lines: [line], text: "@@ -0,0 +1,1 @@\n+snapshot" };
}
