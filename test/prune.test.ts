import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, rmdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPrune, worktreeCandidates } from "../src/cli/prune.ts";

const DAY = 24 * 60 * 60 * 1000;

test("worktree candidates include only direct prefixed directories", async () => {
  const parent = await mkdtemp(join(tmpdir(), "revu-prune-"));
  try {
    const pr = join(parent, "revu-pr-1");
    const worktree = join(parent, "revu-worktree-1");
    await Promise.all([
      mkdir(pr),
      mkdir(worktree),
      mkdir(join(parent, "other")),
      writeFile(join(parent, "revu-pr-file"), "x"),
    ]);
    await symlink(pr, join(parent, "revu-pr-link"));
    await mkdir(join(pr, "revu-pr-nested"));
    expect(await worktreeCandidates(parent)).toEqual([pr, worktree]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("prune fails when candidate discovery fails", async () => {
  await expect(
    runPrune({
      parent: "unreadable",
      readdir: async () => {
        throw new Error("unreadable");
      },
      stdout: () => {},
    }),
  ).rejects.toThrow("unreadable");
});

test("prune skips young and non-empty candidates and preserves dry runs", async () => {
  const parent = await mkdtemp(join(tmpdir(), "revu-prune-"));
  try {
    const young = join(parent, "revu-pr-young");
    const nonempty = join(parent, "revu-worktree-nonempty");
    const eligible = join(parent, "revu-pr-eligible");
    await Promise.all([mkdir(young), mkdir(nonempty), mkdir(eligible)]);
    await writeFile(join(nonempty, "keep"), "x");
    const now = Date.now() + DAY * 2;
    await utimes(young, new Date(now - DAY + 1), new Date(now - DAY + 1));
    const result = await runPrune({ parent, now: () => now, dryRun: true, stdout: () => {} });
    expect(result.dryRun).toEqual([eligible]);
    expect(result.skipped).toEqual([
      { path: young, reason: "under 24h" },
      { path: nonempty, reason: "not empty" },
    ]);
    await expect(stat(eligible)).resolves.toBeDefined();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("prune removes eligible empty candidates", async () => {
  const parent = await mkdtemp(join(tmpdir(), "revu-prune-"));
  try {
    const eligible = join(parent, "revu-worktree-old");
    await mkdir(eligible);
    const now = Date.now() + DAY * 2;
    expect((await runPrune({ parent, now: () => now, stdout: () => {} })).removed).toEqual([eligible]);
    await expect(stat(eligible)).rejects.toThrow();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("prune skips candidates whose identity changes during inspection", async () => {
  const parent = await mkdtemp(join(tmpdir(), "revu-prune-"));
  try {
    const candidate = join(parent, "revu-pr-changed");
    await mkdir(candidate);
    let calls = 0;
    let removed = false;
    const result = await runPrune({
      parent,
      now: () => DAY * 2,
      lstat: async () => ({
        isDirectory: () => true,
        isSymbolicLink: () => false,
        mtimeMs: 0,
        dev: 1,
        ino: calls++ ? 2 : 1,
      }),
      rmdir: async () => {
        removed = true;
      },
      stdout: () => {},
    });
    expect(result.skipped).toEqual([{ path: candidate, reason: "changed during inspection" }]);
    expect(removed).toBe(false);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("prune treats disappearance and permission failures distinctly", async () => {
  const parent = await mkdtemp(join(tmpdir(), "revu-prune-"));
  try {
    const gone = join(parent, "revu-pr-gone");
    const denied = join(parent, "revu-pr-denied");
    await Promise.all([mkdir(gone), mkdir(denied)]);
    const now = Date.now() + DAY * 2;
    const missing = await runPrune({
      parent,
      now: () => now,
      rmdir: async () => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
      stdout: () => {},
    });
    expect(missing.skipped).toEqual([
      { path: denied, reason: "already gone" },
      { path: gone, reason: "already gone" },
    ]);
    const failure = await runPrune({
      parent,
      now: () => now,
      rmdir: async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
      stdout: () => {},
    });
    expect(failure.failed).toEqual([
      { path: denied, reason: "denied" },
      { path: gone, reason: "denied" },
    ]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("prune reports a removal race without claiming removal", async () => {
  const parent = await mkdtemp(join(tmpdir(), "revu-prune-"));
  try {
    const candidate = join(parent, "revu-pr-race");
    await mkdir(candidate);
    const result = await runPrune({
      parent,
      now: () => Date.now() + DAY * 2,
      rmdir: async (path) => {
        await writeFile(join(path, "appeared"), "x");
        await rmdir(path);
      },
      stdout: () => {},
    });
    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([{ path: candidate, reason: "became active" }]);
    expect(result.failed).toEqual([]);
    await expect(stat(candidate)).resolves.toBeDefined();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("CLI exits nonzero after a failed removal", async () => {
  const parent = await mkdtemp(join(tmpdir(), "revu-prune-"));
  try {
    const candidate = join(parent, "revu-pr-failure");
    await mkdir(candidate);
    const stale = new Date(Date.now() - DAY * 2);
    await utimes(candidate, stale, stale);
    await chmod(parent, 0o555);
    const proc = Bun.spawn([process.argv[0] ?? "bun", "src/cli/index.ts", "prune"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, TMPDIR: parent },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    await expect(stat(candidate)).resolves.toBeDefined();
  } finally {
    await chmod(parent, 0o755);
    await rm(parent, { recursive: true, force: true });
  }
});

test("CLI help exposes prune", async () => {
  const proc = Bun.spawn([process.argv[0] ?? "bun", "src/cli/index.ts", "--help"], {
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  expect(code).toBe(0);
  expect(stdout).toContain("prune [options]");
  expect(stdout).toContain("remove empty stale temporary worktree");
});
