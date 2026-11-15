import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspectFixDiff, prepareWriteScope } from "../src/fix/diff.ts";

const limits = { max_files: 20, max_diff_bytes: 64 * 1024 };

test("inspectFixDiff admits sorted modified UTF-8 files and executable mode", async () => {
  await withRepo(["b.sh", "a.txt"], async (repo) => {
    await chmod(join(repo, "b.sh"), 0o755);
    await run(repo, ["add", "."]);
    await commit(repo);
    await writeFile(join(repo, "b.sh"), "#!/bin/sh\necho changed\n");
    await writeFile(join(repo, "a.txt"), "changed\n");
    const result = await inspectFixDiff({ cwd: repo, allowlist: ["a.txt", "b.sh"], limits });
    expect(result.status).toBe("ok");
    expect(result.files).toEqual([
      { path: "a.txt", text: "changed\n", mode: "100644" },
      { path: "b.sh", text: "#!/bin/sh\necho changed\n", mode: "100755" },
    ]);
    expect(result.diff_bytes).toBeGreaterThan(0);
    expect(result.parent_tree_sha).toBe(await output(repo, ["rev-parse", "HEAD^{tree}"]));
  });
});

test("write scope is frozen from canonical existing tracked paths and actual permissions", async () => {
  await withRepo(["a.txt", "b.sh", "ENGINE/denied.txt"], async (repo) => {
    await chmod(join(repo, "b.sh"), 0o755);
    await run(repo, ["add", "."]);
    await commit(repo);
    await chmod(join(repo, "a.txt"), 0o664);
    await chmod(join(repo, "b.sh"), 0o775);
    const scope = await prepareWriteScope(repo, ["a.txt", "b.sh"]);
    expect(scope.root).toBe(await realpath(repo));
    expect(scope.maxFileBytes).toBe(1_048_576);
    expect(scope.files).toEqual([
      { path: "a.txt", mode: "100644", permissions: 0o664 },
      { path: "b.sh", mode: "100755", permissions: 0o775 },
    ]);
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.files)).toBe(true);
    expect(scope.files.every(Object.isFrozen)).toBe(true);
    await writeFile(join(repo, "untracked.txt"), "untracked");
    for (const paths of [[], ["../a.txt"], ["a.txt", "a.txt"], ["ENGINE/denied.txt"], ["untracked.txt"]])
      await expect(prepareWriteScope(repo, paths)).rejects.toThrow();
    await chmod(join(repo, "a.txt"), 0o4644);
    await expect(prepareWriteScope(repo, ["a.txt"])).rejects.toThrow("invalid fixer write scope");
  });
});

test("inspectFixDiff returns empty after an identical rewrite", async () => {
  await withRepo(["a.txt"], async (repo) => {
    await writeFile(join(repo, "a.txt"), "base\n");
    const result = await inspectFixDiff({ cwd: repo, allowlist: ["a.txt"], limits });
    expect(result).toEqual({
      status: "empty",
      files: [],
      diff_bytes: 0,
      parent_tree_sha: await output(repo, ["rev-parse", "HEAD^{tree}"]),
    });
  });
});

test("inspectFixDiff ignores group execute bits for regular files", async () => {
  await withRepo(["a.txt"], async (repo) => {
    await chmod(join(repo, "a.txt"), 0o654);
    await writeFile(join(repo, "a.txt"), "changed\n");
    const result = await inspectFixDiff({ cwd: repo, allowlist: ["a.txt"], limits });
    expect(result.status).toBe("ok");
    expect(result.files).toEqual([{ path: "a.txt", text: "changed\n", mode: "100644" }]);
  });
});

test("inspectFixDiff rejects additions, deletions, renames, copies, untracked, and staged changes", async () => {
  for (const action of [
    async (repo: string) => writeFile(join(repo, "new.txt"), "new\n"),
    async (repo: string) => rm(join(repo, "a.txt")),
    async (repo: string) => run(repo, ["mv", "a.txt", "renamed.txt"]),
    async (repo: string) => {
      await writeFile(join(repo, "copy.txt"), "base\n");
      await run(repo, ["add", "copy.txt"]);
    },
    async (repo: string) => {
      await writeFile(join(repo, "a.txt"), "staged\n");
      await run(repo, ["add", "a.txt"]);
    },
  ]) {
    await withRepo(["a.txt"], async (repo) => {
      await action(repo);
      expect((await inspectFixDiff({ cwd: repo, allowlist: ["a.txt"], limits })).status).toBe("rejected");
    });
  }
});

test("inspectFixDiff rejects mode changes, symlinks, binary, NUL, and non-UTF-8 worktree files", async () => {
  for (const action of [
    async (repo: string) => chmod(join(repo, "a.txt"), 0o755),
    async (repo: string) => {
      await rm(join(repo, "a.txt"));
      await symlink("target", join(repo, "a.txt"));
    },
    async (repo: string) => writeFile(join(repo, "a.txt"), Buffer.from([0xff, 0xfe])),
    async (repo: string) => writeFile(join(repo, "a.txt"), Buffer.from("a\0b")),
  ]) {
    await withRepo(["a.txt"], async (repo) => {
      await action(repo);
      expect((await inspectFixDiff({ cwd: repo, allowlist: ["a.txt"], limits })).status).toBe("rejected");
    });
  }
});

test("inspectFixDiff rejects outside, denied, unsafe, unsorted, and duplicate allowlists", async () => {
  await withRepo(["a.txt", "b.txt", ".GitHub/rules.yml", "ENGINE/a.txt", ".ReVu.YaMl"], async (repo) => {
    await writeFile(join(repo, "a.txt"), "changed\n");
    for (const allowlist of [
      ["b.txt"],
      [".GitHub/rules.yml"],
      ["ENGINE/a.txt"],
      [".ReVu.YaMl"],
      ["../a.txt"],
      ["b.txt", "a.txt"],
      ["a.txt", "a.txt"],
    ]) {
      expect((await inspectFixDiff({ cwd: repo, allowlist, limits })).status).toBe("rejected");
    }
  });
});

test("inspectFixDiff enforces file-count and raw diff-byte bounds", async () => {
  await withRepo(["a.txt", "b.txt"], async (repo) => {
    await writeFile(join(repo, "a.txt"), "changed\n");
    await writeFile(join(repo, "b.txt"), "changed\n");
    expect(
      (
        await inspectFixDiff({
          cwd: repo,
          allowlist: ["a.txt", "b.txt"],
          limits: { ...limits, max_files: 1 },
        })
      ).status,
    ).toBe("rejected");
    expect(
      (
        await inspectFixDiff({
          cwd: repo,
          allowlist: ["a.txt", "b.txt"],
          limits: { ...limits, max_diff_bytes: 1 },
        })
      ).status,
    ).toBe("rejected");
  });
});

async function withRepo(paths: string[], runTest: (repo: string) => Promise<void>): Promise<void> {
  const repo = await mkdtemp(join(tmpdir(), "revu-fix-diff-"));
  try {
    await run(repo, ["init", "-b", "main"]);
    await run(repo, ["config", "user.email", "revu@example.com"]);
    await run(repo, ["config", "user.name", "revu"]);
    for (const path of paths) {
      const absolute = join(repo, path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, "base\n");
    }
    await run(repo, ["add", "."]);
    await commit(repo);
    await runTest(repo);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

async function commit(repo: string): Promise<void> {
  await run(repo, ["commit", "-m", "base"]);
}

async function run(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`${["git", ...args].join(" ")} failed: ${stderr}`);
}

async function output(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${["git", ...args].join(" ")} failed: ${stderr}`);
  return stdout.trimEnd();
}
