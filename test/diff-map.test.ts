import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapBlobToBlob, mapOldToNew } from "../src/diff/map.ts";

test("maps unchanged lines outside hunks", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\ntwo\nthree\n");
    const sha = await commit(repo, "base");
    const map = await mapOldToNew(repo, sha, sha, "file.txt");
    expect(map.status).toBe("unchanged");
    expect(map.newPath).toBe("file.txt");
    expect(map.mapLine(3)).toEqual({ line: 3, status: "unchanged" });
  });
});

test("maps lines shifted by insertions and deletions", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\ntwo\nthree\nfour\n");
    const oldSha = await commit(repo, "base");
    await writeFile(join(repo, "file.txt"), "zero\none\ntwo\nthree\nfour\n");
    const insertedSha = await commit(repo, "insert");
    expect((await mapOldToNew(repo, oldSha, insertedSha, "file.txt")).mapLine(4)).toEqual({
      line: 5,
      status: "moved",
    });
    await writeFile(join(repo, "file.txt"), "zero\none\nthree\nfour\n");
    const deletedSha = await commit(repo, "delete");
    expect((await mapOldToNew(repo, insertedSha, deletedSha, "file.txt")).mapLine(4)).toEqual({
      line: 3,
      status: "moved",
    });
  });
});

test("maps unchanged lines around a pure insertion", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\ntwo\nthree\nfour\n");
    const oldSha = await commit(repo, "base");
    await writeFile(join(repo, "file.txt"), "one\ntwo\nnew-one\nnew-two\nthree\nfour\n");
    const newSha = await commit(repo, "insert after two");
    const map = await mapOldToNew(repo, oldSha, newSha, "file.txt");
    expect(map.mapLine(1)).toEqual({ line: 1, status: "unchanged" });
    expect(map.mapLine(3)).toEqual({ line: 5, status: "moved" });
  });
});

test("does not shift the old-line boundary of a pure insertion", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\ntwo\nthree\n");
    const oldSha = await commit(repo, "base");
    await writeFile(join(repo, "file.txt"), "one\ntwo\ninserted\nthree\n");
    const newSha = await commit(repo, "insert after two");
    const map = await mapOldToNew(repo, oldSha, newSha, "file.txt");
    expect(map.mapLine(2)).toEqual({ line: 2, status: "unchanged" });
  });
});

test("clamps a first-line deletion to a positive new-side line", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\ntwo\n");
    const oldSha = await commit(repo, "base");
    await writeFile(join(repo, "file.txt"), "two\n");
    const newSha = await commit(repo, "delete first line");
    const map = await mapOldToNew(repo, oldSha, newSha, "file.txt");
    expect(map.mapLine(1)).toEqual({ line: 1, status: "in_changed_hunk" });
  });
});

test("marks a deleted line inside a replacement hunk as changed", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\ntwo\nthree\n");
    const oldSha = await commit(repo, "base");
    await writeFile(join(repo, "file.txt"), "one\nTWO\nthree\n");
    const newSha = await commit(repo, "replace");
    const map = await mapOldToNew(repo, oldSha, newSha, "file.txt");
    expect(map.status).toBe("changed");
    expect(map.mapLine(2)).toEqual({ line: 2, status: "in_changed_hunk" });
  });
});

test("reports only whole-file deletion as deleted", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\n");
    const oldSha = await commit(repo, "base");
    await run(repo, ["rm", "file.txt"]);
    const newSha = await commit(repo, "delete");
    const map = await mapOldToNew(repo, oldSha, newSha, "file.txt");
    expect(map.status).toBe("deleted");
    expect(map.newPath).toBeNull();
  });
});

test("follows renames with unchanged and changed content", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "old.txt"), "one\ntwo\nthree\nfour\n");
    const oldSha = await commit(repo, "base");
    await run(repo, ["mv", "old.txt", "new.txt"]);
    const renamedSha = await commit(repo, "rename");
    const renamed = await mapOldToNew(repo, oldSha, renamedSha, "old.txt");
    expect(renamed.status).toBe("renamed");
    expect(renamed.newPath).toBe("new.txt");
    expect(renamed.mapLine(2)).toEqual({ line: 2, status: "unchanged" });
    await writeFile(join(repo, "new.txt"), "one\nTWO\nthree\nfour\n");
    const changedSha = await commit(repo, "change renamed");
    const changed = await mapOldToNew(repo, oldSha, changedSha, "old.txt");
    expect(changed.status).toBe("renamed");
    expect(changed.mapLine(2)).toEqual({ line: 2, status: "in_changed_hunk" });
  });
});

test("returns unknown for invalid revisions and binary diffs", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\n");
    const sha = await commit(repo, "base");
    expect((await mapOldToNew(repo, "missing", sha, "file.txt")).status).toBe("unknown");
    expect((await mapOldToNew(repo, sha, "missing", "file.txt")).status).toBe("unknown");
    await writeFile(join(repo, "bin.dat"), new Uint8Array([0, 1, 2]));
    const binaryOld = await commit(repo, "binary base");
    await writeFile(join(repo, "bin.dat"), new Uint8Array([0, 9, 2]));
    const binaryNew = await commit(repo, "binary change");
    expect((await mapOldToNew(repo, binaryOld, binaryNew, "bin.dat")).status).toBe("unknown");
  });
});

test("maps bounded blob objects without commit ancestry", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "file.txt"), "one\ntwo\nthree\n");
    const oldSha = await commit(repo, "base");
    const oldBlob = await run(repo, ["rev-parse", `${oldSha}:file.txt`]);
    await writeFile(join(repo, "file.txt"), "one\nTWO\nthree\n");
    const newSha = await commit(repo, "change");
    const newBlob = await run(repo, ["rev-parse", `${newSha}:file.txt`]);
    const changed = await mapBlobToBlob(repo, oldBlob, newBlob);
    expect(changed.status).toBe("changed");
    expect(changed.mapLine(2)).toEqual({ line: 2, status: "in_changed_hunk" });
    expect((await mapBlobToBlob(repo, oldBlob, oldBlob)).status).toBe("unchanged");
    expect((await mapBlobToBlob(repo, "a".repeat(40), newBlob)).status).toBe("unknown");
    expect((await mapBlobToBlob(repo, oldSha, newBlob)).status).toBe("unknown");
    await writeFile(join(repo, "bin.dat"), new Uint8Array([0, 1, 2]));
    const binaryOld = await commit(repo, "binary base");
    await writeFile(join(repo, "bin.dat"), new Uint8Array([0, 9, 2]));
    const binaryNew = await commit(repo, "binary change");
    expect(
      (
        await mapBlobToBlob(
          repo,
          await run(repo, ["rev-parse", `${binaryOld}:bin.dat`]),
          await run(repo, ["rev-parse", `${binaryNew}:bin.dat`]),
        )
      ).status,
    ).toBe("unknown");
    await writeFile(join(repo, "large.txt"), "x".repeat(2 * 1024 * 1024 + 1));
    const large = await commit(repo, "large");
    expect(
      (await mapBlobToBlob(repo, oldBlob, await run(repo, ["rev-parse", `${large}:large.txt`]))).status,
    ).toBe("unknown");
  });
});

async function withRepo(body: (repo: string) => Promise<void>): Promise<void> {
  const repo = await mkdtemp(join(tmpdir(), "revu-diff-map-"));
  try {
    await run(repo, ["init", "-b", "main"]);
    await run(repo, ["config", "user.email", "revu@example.com"]);
    await run(repo, ["config", "user.name", "revu"]);
    await body(repo);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

async function commit(repo: string, message: string): Promise<string> {
  await run(repo, ["add", "-A"]);
  await run(repo, ["commit", "-m", message]);
  return run(repo, ["rev-parse", "HEAD"]);
}

async function run(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}
