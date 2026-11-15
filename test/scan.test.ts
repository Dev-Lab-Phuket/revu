import { expect, mock, test } from "bun:test";
import { access, lstat, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleInputPack } from "../src/input/pack.ts";
import {
  SCAN_MAX_FILE_BYTES,
  type ScanInput,
  prepareScanInput,
  scanReviewChunks,
} from "../src/input/scan.ts";

test("scan uses a detached HEAD snapshot, renders full all-added hunks, bounds chunks, and cleans up", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-scan-"));
  try {
    await run(repo, ["init"]);
    await run(repo, ["config", "user.email", "test@example.com"]);
    await run(repo, ["config", "user.name", "Test"]);
    await writeFile(join(repo, "a.ts"), "first\nsecond\n");
    await writeFile(join(repo, "empty.ts"), "");
    await writeFile(join(repo, "binary.bin"), new Uint8Array([0, 1]));
    await writeFile(join(repo, "large.txt"), "x".repeat(1024 * 1024 + 1));
    await symlink("a.ts", join(repo, "link.ts"));
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "fixture"]);
    await writeFile(join(repo, "a.ts"), "dirty\n");

    const input = await prepareScanInput(repo);
    expect(input.cwd).not.toBe(repo);
    expect(input.files.map((file) => file.path)).toEqual(["a.ts"]);
    expect(input.hunks[0]).toMatchObject({
      file: "a.ts",
      added_lines: [1, 2],
      new_start: 1,
      new_lines: 2,
    });
    expect(input.hunks[0]?.text).toContain("+first");
    expect(input.exclusions).toEqual([
      { file: "binary.bin", reason: "binary" },
      { file: "empty.ts", reason: "empty" },
      { file: "large.txt", reason: "oversize" },
      { file: "link.ts", reason: "symlink" },
    ]);
    expect(await assembleInputPack(input, new Map())).toContain("+second");
    expect(scanReviewChunks(input, { maxFiles: 1, maxDiffLines: 1 })).toHaveLength(1);
    expect(await Bun.file(join(process.cwd(), "src/input/scan.ts")).text()).not.toContain("cat-file -s");
    const cwd = input.cwd;
    await input.cleanup();
    await expect(access(cwd)).rejects.toThrow();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("scan bounds a file that grows after lstat", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-scan-"));
  const originalLstat = lstat;
  const originalOpen = open;
  let readLength = 0;
  mock.module("node:fs/promises", () => ({
    lstat: originalLstat,
    open: async (path: Parameters<typeof originalOpen>[0], flags: Parameters<typeof originalOpen>[1]) => {
      if (String(path).endsWith("/grow.ts")) await writeFile(path, "x".repeat(SCAN_MAX_FILE_BYTES + 2));
      const handle = await originalOpen(path, flags);
      return {
        read: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
          readLength = length;
          return handle.read(buffer, offset, length, position);
        },
        close: () => handle.close(),
      };
    },
  }));
  try {
    await run(repo, ["init"]);
    await run(repo, ["config", "user.email", "test@example.com"]);
    await run(repo, ["config", "user.name", "Test"]);
    await writeFile(join(repo, "grow.ts"), "x");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "fixture"]);

    const input = await prepareScanInput(repo);
    try {
      expect(readLength).toBe(SCAN_MAX_FILE_BYTES + 1);
      expect(input.files).toEqual([]);
      expect(input.exclusions).toEqual([{ file: "grow.ts", reason: "oversize" }]);
    } finally {
      await input.cleanup();
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
    mock.module("node:fs/promises", () => ({ lstat: originalLstat, open: originalOpen }));
  }
});

test("scan reconstructs files across short reads within the buffer bound", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-scan-"));
  const originalLstat = lstat;
  const originalOpen = open;
  const reads: [number, number, number][] = [];
  mock.module("node:fs/promises", () => ({
    lstat: originalLstat,
    open: async (path: Parameters<typeof originalOpen>[0], flags: Parameters<typeof originalOpen>[1]) => {
      const handle = await originalOpen(path, flags);
      if (!String(path).endsWith("/short.ts")) return handle;
      return {
        read: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
          const boundedLength = Math.min(length, 2);
          reads.push([offset, length, position]);
          return handle.read(buffer, offset, boundedLength, position);
        },
        close: () => handle.close(),
      };
    },
  }));
  try {
    const content = "short read content\n";
    await run(repo, ["init"]);
    await run(repo, ["config", "user.email", "test@example.com"]);
    await run(repo, ["config", "user.name", "Test"]);
    await writeFile(join(repo, "short.ts"), content);
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "fixture"]);

    const input = await prepareScanInput(repo);
    try {
      expect(input.files).toEqual([
        expect.objectContaining({ path: "short.ts", bytes: Buffer.byteLength(content), text: content }),
      ]);
      expect(reads.length).toBeGreaterThan(1);
      expect(
        reads.every(
          ([offset, length, position]) => position === offset && offset + length <= SCAN_MAX_FILE_BYTES + 1,
        ),
      ).toBe(true);
    } finally {
      await input.cleanup();
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
    mock.module("node:fs/promises", () => ({ lstat: originalLstat, open: originalOpen }));
  }
});

test("scan preserves tab, newline, and U+2028 tracked paths", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-scan-"));
  const paths = ["tracked\tname.ts", "tracked\nname.ts", "tracked\u2028name.ts"];
  try {
    await run(repo, ["init"]);
    await run(repo, ["config", "user.email", "test@example.com"]);
    await run(repo, ["config", "user.name", "Test"]);
    for (const path of paths) await writeFile(join(repo, path), "export {};\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "fixture"]);

    const input = await prepareScanInput(repo);
    try {
      expect(input.files.map((file) => file.path)).toEqual(paths);
      expect(input.changed_files).toEqual(paths);
      expect(input.hunks.map((hunk) => hunk.file)).toEqual(paths);
    } finally {
      await input.cleanup();
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("scan chunks classify selected files and domain-separate effective limits", () => {
  const input: ScanInput = {
    repo: "/repo",
    cwd: "/repo",
    mode: "scan",
    base_sha: "head",
    head_sha: "head",
    changed_files: ["docs/a.md", "test/a.test.ts", "test/b.test.ts"],
    hunks: [],
    files: [
      { path: "docs/a.md", oid: "a", bytes: 2, text: "a\n" },
      { path: "test/a.test.ts", oid: "b", bytes: 2, text: "a\n" },
      { path: "test/b.test.ts", oid: "c", bytes: 2, text: "b\n" },
    ],
    exclusions: [],
    cleanup: async () => undefined,
  };
  const one = scanReviewChunks(input, { maxFiles: 1, maxDiffLines: 1 });
  const repeated = scanReviewChunks(input, { maxFiles: 1, maxDiffLines: 1 });
  const grouped = scanReviewChunks(input, { maxFiles: 2, maxDiffLines: 2 });

  expect(
    one.map((chunk) => [chunk.chunk.index, chunk.chunk.total, chunk.chunk.files, chunk.chunk.id]),
  ).toEqual(
    repeated.map((chunk) => [chunk.chunk.index, chunk.chunk.total, chunk.chunk.files, chunk.chunk.id]),
  );
  expect(one.map((chunk) => chunk.chunk.files)).toEqual([
    ["docs/a.md"],
    ["test/a.test.ts"],
    ["test/b.test.ts"],
  ]);
  expect(one.map((chunk) => chunk.chunk.classification_mix)).toEqual([["docs"], ["test"], ["test"]]);
  expect(grouped.map((chunk) => chunk.chunk.id)).not.toEqual(one.map((chunk) => chunk.chunk.id));
  expect(grouped).toHaveLength(2);
});

test("scan applies gate treatments before chunk identities", () => {
  const input: ScanInput = {
    repo: "/repo",
    cwd: "/repo",
    mode: "scan",
    base_sha: "head",
    head_sha: "head",
    changed_files: ["a.ts", "b.ts", "c.ts"],
    hunks: [],
    files: [
      { path: "a.ts", oid: "a", bytes: 2, text: "a\n" },
      { path: "b.ts", oid: "b", bytes: 2, text: "b\n" },
      { path: "c.ts", oid: "c", bytes: 2, text: "c\n" },
    ],
    exclusions: [],
    cleanup: async () => undefined,
  };
  const limits = { maxFiles: 2, maxDiffLines: 2 };
  expect(scanReviewChunks(input, limits, new Map())).toEqual(scanReviewChunks(input, limits));
  expect(
    scanReviewChunks(
      input,
      limits,
      new Map([
        ["a.ts", "skip"],
        ["b.ts", "light"],
      ]),
    ).map((chunk) => ({
      files: chunk.chunk.files,
      treatment: chunk.chunk.gate_treatment,
      index: chunk.chunk.index,
      total: chunk.chunk.total,
    })),
  ).toEqual([
    { files: ["c.ts"], treatment: "full", index: 0, total: 3 },
    { files: ["b.ts"], treatment: "light", index: 1, total: 3 },
    { files: ["a.ts"], treatment: "skip", index: 2, total: 3 },
  ]);
});

async function run(cwd: string, args: string[]): Promise<void> {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
}
