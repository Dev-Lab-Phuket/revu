import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRecordedRunInput,
  chunkRerunManifestV3,
  chunkReviewInput,
  reconstructRecordedChunk,
  recordedRunInputRef,
} from "../src/input/chunk.ts";
import {
  baseTreeReader,
  captureRecordedSnapshot,
  changedFiles,
  cleanupWorktree,
  gitObjectExists,
  isRemovableWorktreeRoot,
  listGitTreeBlobs,
  loadReviewedSources,
  materializeRecordedInput,
  prepareAllChangesInput,
  prepareBranchInput,
  prepareCommitInput,
  prepareStagedInput,
  resolveGitCommitTree,
} from "../src/input/git.ts";
import { StateDb } from "../src/state/db.ts";

test("isRemovableWorktreeRoot accepts only owned direct temporary roots", () => {
  const valid = (prefix: string) =>
    isRemovableWorktreeRoot({
      root: `/tmp/${prefix}abc`,
      cwd: `/tmp/${prefix}abc/repo`,
      repo: "/repo",
      processCwd: "/process",
      tmp: "/tmp",
    });
  expect(valid("revu-worktree-")).toBe(true);
  expect(valid("revu-rerun-")).toBe(true);
  expect(valid("revu-pr-")).toBe(true);

  for (const paths of [
    {
      root: "/tmp/revu-worktree-a",
      cwd: "/tmp/revu-worktree-a",
      repo: "/repo",
      processCwd: "/process",
      tmp: "/tmp",
    },
    {
      root: "/tmp/revu-worktree-a",
      cwd: "/tmp/revu-worktree-a/repo",
      repo: "/tmp/revu-worktree-a",
      processCwd: "/process",
      tmp: "/tmp",
    },
    {
      root: "/tmp/revu-worktree-a",
      cwd: "/tmp/revu-worktree-a/repo",
      repo: "/tmp/revu-worktree-a/repo",
      processCwd: "/process",
      tmp: "/tmp",
    },
    {
      root: "/tmp/revu-worktree-a",
      cwd: "/tmp/revu-worktree-a/repo",
      repo: "/repo",
      processCwd: "/tmp/revu-worktree-a/process",
      tmp: "/tmp",
    },
    {
      root: "/tmp/revu-worktree-a",
      cwd: "/tmp/revu-worktree-a/repo",
      repo: "/repo",
      processCwd: "/tmp/revu-worktree-a",
      tmp: "/tmp",
    },
    {
      root: "/tmp/revu-other-a",
      cwd: "/tmp/revu-other-a/repo",
      repo: "/repo",
      processCwd: "/process",
      tmp: "/tmp",
    },
    {
      root: "/else/revu-worktree-a",
      cwd: "/else/revu-worktree-a/repo",
      repo: "/repo",
      processCwd: "/process",
      tmp: "/tmp",
    },
    {
      root: "/tmp/nested/revu-worktree-a",
      cwd: "/tmp/nested/revu-worktree-a/repo",
      repo: "/repo",
      processCwd: "/process",
      tmp: "/tmp",
    },
    {
      root: "/tmp/revu-worktree-a",
      cwd: "/tmp/else",
      repo: "/repo",
      processCwd: "/process",
      tmp: "/tmp",
    },
  ])
    expect(isRemovableWorktreeRoot(paths)).toBe(false);
});

test("cleanupWorktree removes only its owned sandbox root and is idempotent", async () => {
  const repo = await fixtureRepo();
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  const cwd = join(root, "repo");
  await mkdir(cwd);
  try {
    await cleanupWorktree(repo, cwd, root);
    expect(await Bun.file(root).exists()).toBe(false);
    await expect(stat(tmpdir())).resolves.toBeDefined();
    await cleanupWorktree(repo, cwd, root);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupWorktree keeps registration-only cleanup when cwd is already absent", async () => {
  const repo = await fixtureRepo();
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  try {
    await cleanupWorktree(repo, join(root, "repo"), root);
    expect(await Bun.file(root).exists()).toBe(false);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupWorktree ignores cwd outside active temp root", async () => {
  const repo = await fixtureRepo();
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  const outside = await mkdtemp(join(tmpdir(), "revu-outside-"));
  try {
    await cleanupWorktree(repo, outside, root);
    await expect(stat(root)).resolves.toBeDefined();
    await expect(stat(outside)).resolves.toBeDefined();
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("prepareCommitInput handles root and ordinary commits", async () => {
  const repo = await fixtureRepo();
  try {
    await run(repo, ["checkout", "--orphan", "root-only"]);
    await writeFile(join(repo, "root.txt"), "root\n");
    await run(repo, ["add", "root.txt"]);
    await run(repo, ["commit", "-m", "root"]);
    const rootInput = await prepareCommitInput(repo, "HEAD");
    expect(rootInput.base_sha).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    expect(rootInput.changed_files).toEqual(["root.txt"]);
    expect(rootInput.head_blobs?.get("root.txt")).toBe(await gitOutput(repo, ["rev-parse", "HEAD:root.txt"]));
    await rootInput.cleanup();

    await writeFile(join(repo, "root.txt"), "root\nnext\n");
    await run(repo, ["commit", "-am", "next"]);
    const input = await prepareCommitInput(repo, "HEAD");
    expect(input.changed_files).toEqual(["root.txt"]);
    expect(input.hunks[0]?.text).toContain("+next");
    expect(input.head_blobs?.get("root.txt")).toBe(await gitOutput(repo, ["rev-parse", "HEAD:root.txt"]));
    await input.cleanup();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("prepareBranchInput binds head blobs to the reviewed HEAD tree", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "modified.txt"), "base\n");
    await writeFile(join(repo, "deleted.txt"), "delete\n");
    await writeFile(join(repo, "rename-old.txt"), "rename\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "modified.txt"), "modified\n");
    await writeFile(join(repo, "added.txt"), "added\n");
    await rm(join(repo, "deleted.txt"));
    await run(repo, ["mv", "rename-old.txt", "rename-new.txt"]);
    await run(repo, ["add", "-A"]);
    await run(repo, ["commit", "-m", "change"]);
    const prepared = await prepareBranchInput(repo, "HEAD~1");
    try {
      expect(prepared.head_blobs?.get("modified.txt")).toBe(
        await gitOutput(repo, ["rev-parse", "HEAD:modified.txt"]),
      );
      expect(prepared.head_blobs?.get("added.txt")).toBe(
        await gitOutput(repo, ["rev-parse", "HEAD:added.txt"]),
      );
      expect(prepared.head_blobs?.has("deleted.txt")).toBe(false);
      expect(prepared.head_blobs?.has("rename-old.txt")).toBe(false);
    } finally {
      await prepared.cleanup();
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("prepareAllChangesInput includes tracked staged and unstaged changes but excludes untracked", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "a.txt"), "one\n");
    await writeFile(join(repo, "b.txt"), "two\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "a.txt"), "one\nstaged\nunstaged\n");
    await run(repo, ["add", "a.txt"]);
    await writeFile(join(repo, "a.txt"), "one\nstaged\nunstaged\nworking\n");
    await run(repo, ["rm", "b.txt"]);
    await writeFile(join(repo, "untracked.txt"), "ignore\n");
    const input = await prepareAllChangesInput(repo);
    expect(input.changed_files).toEqual(["a.txt", "b.txt"]);
    expect(input.hunks.map((h) => h.text).join("\n")).toContain("+working");
    expect(input.hunks.map((h) => h.text).join("\n")).toContain("-two");
    expect(input.head_blobs?.get("a.txt")).toBe(await gitOutput(input.cwd, ["rev-parse", ":a.txt"]));
    expect(input.head_blobs?.has("b.txt")).toBe(false);
    expect(input.head_blobs?.has("untracked.txt")).toBe(false);
    expect(await Bun.file(join(input.cwd, "untracked.txt")).exists()).toBe(false);
    await input.cleanup();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("prepareAllChangesInput preserves rename and binary apply semantics", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "old.txt"), "old\n");
    await writeFile(join(repo, "bin.dat"), new Uint8Array([0, 1, 2, 3]));
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await run(repo, ["mv", "old.txt", "new.txt"]);
    await writeFile(join(repo, "bin.dat"), new Uint8Array([0, 9, 2, 3, 4]));
    const input = await prepareAllChangesInput(repo);
    expect(input.changed_files).toEqual(["bin.dat", "new.txt", "old.txt"]);
    const reader = input.base_tree_reader;
    if (!reader) throw new Error("missing base tree reader");
    expect(input.prepared_changes).toContainEqual({
      status: "renamed",
      oldPath: "old.txt",
      newPath: "new.txt",
    });
    const base = await reader.read("old.txt", { maxBytes: 10, deadlineMs: 1_000 });
    expect(base?.kind === "blob" && new TextDecoder().decode(base.bytes)).toBe("old\n");
    expect(await reader.read("old.txt", { maxBytes: 3, deadlineMs: 1_000 })).toMatchObject({
      kind: "oversized",
      size: 4,
    });
    expect(await Bun.file(join(input.cwd, "new.txt")).text()).toBe("old\n");
    expect(Array.from(new Uint8Array(await Bun.file(join(input.cwd, "bin.dat")).arrayBuffer()))).toEqual([
      0, 9, 2, 3, 4,
    ]);
    await input.cleanup();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("changedFiles keeps rename endpoints but only copied destinations", async () => {
  const repo = await fixtureRepo();
  try {
    const copied = "copied content ".repeat(20);
    await writeFile(join(repo, "source.txt"), copied);
    await writeFile(join(repo, "old.txt"), "old\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await run(repo, ["mv", "old.txt", "renamed.txt"]);
    await mkdir(join(repo, "dir"));
    await writeFile(join(repo, "dir", "copy.txt"), copied);
    await writeFile(join(repo, "dir\\copy.txt"), copied);
    await run(repo, ["add", "."]);

    expect(await changedFiles(repo, ["HEAD"])).toEqual(["dir/copy.txt", "old.txt", "renamed.txt"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("baseTreeReader bounds a SIGTERM-ignoring blob child and cleans resources", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "blob.txt"), "blob\n");
    await run(repo, ["add", "blob.txt"]);
    await run(repo, ["commit", "-m", "blob"]);
    const tree = await gitOutput(repo, ["rev-parse", "HEAD"]);
    const signals: string[] = [];
    const cleared: number[] = [];
    const timers: Array<{ handler: () => void; ms: number }> = [];
    let cancelCount = 0;
    let exit!: (code: number) => void;
    const stdout = new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
      cancel() {
        cancelCount += 1;
      },
    });
    const reader = baseTreeReader(repo, tree, {
      spawn: (() =>
        ({
          stdout,
          exited: new Promise<number>((resolve) => {
            exit = resolve;
          }),
          kill(signal?: string) {
            signals.push(signal ?? "SIGTERM");
            if (signal === "SIGKILL") exit(137);
          },
        }) as never) as typeof Bun.spawn,
      now: () => 0,
      timers: {
        setTimeout(handler, ms) {
          timers.push({ handler, ms });
          return timers.length as never;
        },
        clearTimeout(timer) {
          cleared.push(timer as unknown as number);
        },
      },
    });

    const pending = reader.read("blob.txt", { maxBytes: 10, deadlineMs: 1_000 });
    for (let attempt = 0; attempt < 100 && timers.length === 0; attempt += 1) await Bun.sleep(1);
    expect(timers).toEqual([{ handler: expect.any(Function), ms: 1_000 }]);
    timers[0]?.handler();
    expect(signals).toEqual(["SIGTERM"]);
    expect(timers[1]?.ms).toBeGreaterThan(0);
    timers[1]?.handler();
    await expect(pending).resolves.toEqual({ kind: "failure", size: 5 });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(cancelCount).toBeGreaterThan(0);
    expect(cleared).toEqual([1, 2]);

    let spawned = false;
    const expired = baseTreeReader(repo, tree, {
      spawn: (() => {
        spawned = true;
        throw new Error("must not spawn");
      }) as typeof Bun.spawn,
    });
    await expect(expired.read("blob.txt", { maxBytes: 10, deadlineMs: 0 })).resolves.toEqual({
      kind: "failure",
    });
    expect(spawned).toBe(false);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("materializes immutable staged snapshot after checkout and index change", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "a.txt"), "base\n");
    await writeFile(join(repo, "b.txt"), "delete\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "a.txt"), "reviewed\n");
    await rm(join(repo, "b.txt"));
    await writeFile(join(repo, "run.sh"), "#!/bin/sh\necho reviewed\n");
    await chmod(join(repo, "run.sh"), 0o755);
    await run(repo, ["add", "-A"]);
    await writeFile(join(repo, "a.txt"), "unstaged B\n");
    const stagedBlob = await gitOutput(repo, ["rev-parse", ":a.txt"]);
    const unstagedBlob = await gitOutput(repo, ["hash-object", "a.txt"]);
    expect(stagedBlob).not.toBe(unstagedBlob);
    const recorded = await prepareStagedInput(repo);
    expect(recorded.source_snapshot).toBeUndefined();
    expect(recorded.head_blobs?.get("a.txt")).toBe(stagedBlob);
    expect(recorded.head_blobs?.has("b.txt")).toBe(false);
    await writeFile(join(repo, "credential.txt"), "do-not-capture");
    const captured = await captureRecordedSnapshot(recorded);
    if (captured.status !== "ok") throw new Error("missing snapshot");
    const input = { ...recorded, source_snapshot: captured.snapshot };
    expect(captured.snapshot.patch).not.toContain("do-not-capture");
    await recorded.cleanup();

    await writeFile(join(repo, "a.txt"), "replacement\n");
    await writeFile(join(repo, "b.txt"), "replacement\n");
    await writeFile(join(repo, "run.sh"), "replacement\n");
    await run(repo, ["add", "-A"]);

    const replayed = await materializeRecordedInput(repo, input);
    expect(await Bun.file(join(replayed.cwd, "a.txt")).text()).toBe("reviewed\n");
    expect(await Bun.file(join(replayed.cwd, "b.txt")).exists()).toBe(false);
    expect(await Bun.file(join(replayed.cwd, "credential.txt")).exists()).toBe(false);
    expect(await Bun.file(join(replayed.cwd, "run.sh")).text()).toBe("#!/bin/sh\necho reviewed\n");
    expect((await stat(join(replayed.cwd, "run.sh"))).mode & 0o111).toBe(0o111);
    expect(replayed.head_blobs).toBeNull();
    await replayed.cleanup();

    const snapshot = input.source_snapshot;
    if (!snapshot) throw new Error("missing snapshot");
    const legacy = { ...input };
    Reflect.deleteProperty(legacy, "source_snapshot");
    await expect(materializeRecordedInput(repo, legacy)).rejects.toThrow("snapshot missing");
    await expect(
      materializeRecordedInput(repo, { ...input, source_snapshot: { ...snapshot, digest: "tampered" } }),
    ).rejects.toThrow("digest mismatch");
    const oversized = { ...snapshot, patch: "x".repeat(4_000_000) };
    await expect(
      materializeRecordedInput(repo, {
        ...input,
        source_snapshot: { ...oversized, digest: digestSnapshot(oversized) },
      }),
    ).rejects.toThrow("invalid snapshot");
    const traversal = { ...snapshot, entries: [{ path: "../escape", deleted: true }] };
    await expect(
      materializeRecordedInput(repo, {
        ...input,
        source_snapshot: { ...traversal, digest: digestSnapshot(traversal) },
      }),
    ).rejects.toThrow("unsafe snapshot path");
    const symlink = {
      ...snapshot,
      entries: [{ path: "link", mode: "120000", oid: "a".repeat(40), deleted: false }],
    };
    await expect(
      materializeRecordedInput(repo, {
        ...input,
        source_snapshot: { ...symlink, digest: digestSnapshot(symlink) },
      }),
    ).rejects.toThrow("invalid snapshot entry");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("materializes immutable tracked changes snapshot after checkout change", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "a.txt"), "base\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "a.txt"), "reviewed changes\n");
    const recorded = await prepareAllChangesInput(repo);
    const captured = await captureRecordedSnapshot(recorded);
    if (captured.status !== "ok") throw new Error("missing snapshot");
    const input = { ...recorded, source_snapshot: captured.snapshot };
    await recorded.cleanup();
    await writeFile(join(repo, "a.txt"), "replacement changes\n");
    const replayed = await materializeRecordedInput(repo, input);
    expect(await Bun.file(join(replayed.cwd, "a.txt")).text()).toBe("reviewed changes\n");
    await replayed.cleanup();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("materialized reruns retain semantic repo and remove registrations via canonical checkout", async () => {
  const repo = await fixtureRepo();
  const link = `${repo}-link`;
  try {
    await writeFile(join(repo, "a.txt"), "base\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "a.txt"), "recorded\n");
    await run(repo, ["add", "a.txt"]);
    const recorded = await prepareStagedInput(repo);
    const captured = await captureRecordedSnapshot(recorded);
    if (captured.status !== "ok") throw new Error("missing snapshot");
    await recorded.cleanup();
    const baseline = await gitOutput(repo, ["worktree", "list", "--porcelain"]);
    await symlink(repo, link, "dir");

    const v3 = await materializeRecordedInput(link, {
      ...recorded,
      repo: "owner/repo",
      source_snapshot: captured.snapshot,
    });
    expect(v3.repo).toBe("owner/repo");
    const v3cwd = v3.cwd;
    await v3.cleanup();
    expect(await Bun.file(v3cwd).exists()).toBe(false);
    expect(await gitOutput(repo, ["worktree", "list", "--porcelain"])).toBe(baseline);

    const sha = await gitOutput(repo, ["rev-parse", "HEAD"]);
    const v2 = await materializeRecordedInput(link, {
      repo: "owner/repo",
      cwd: "/recorded",
      mode: "branch",
      base_sha: sha,
      head_sha: sha,
      changed_files: ["a.txt"],
      hunks: [],
    });
    expect(v2.repo).toBe("owner/repo");
    const v2cwd = v2.cwd;
    await v2.cleanup();
    expect(await Bun.file(v2cwd).exists()).toBe(false);
    expect(await gitOutput(repo, ["worktree", "list", "--porcelain"])).toBe(baseline);
  } finally {
    await rm(link, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

test("replays persisted staged v2 body work without source regeneration", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(join(repo, "large.ts"), "export const head = 0;\n");
    await run(repo, ["add", "large.ts"]);
    await run(repo, ["commit", "-m", "base"]);
    const staged = Array.from({ length: 401 }, (_, index) => `export const staged${index} = ${index};`).join(
      "\n",
    );
    await writeFile(join(repo, "large.ts"), staged);
    await run(repo, ["add", "large.ts"]);
    const prepared = await prepareStagedInput(repo);
    const captured = await captureRecordedSnapshot(prepared);
    if (captured.status !== "ok") throw new Error("missing snapshot");
    const source = { ...prepared, repo: "owner/repo", source_snapshot: captured.snapshot };
    const chunks = chunkReviewInput(
      source,
      new Map(),
      { maxFiles: 1, maxDiffLines: 100 },
      await loadReviewedSources(source),
    );
    const body = chunks.find((chunk) => chunk.work?.kind === "body");
    if (body?.work?.kind !== "body") throw new Error("missing body");
    const recorded = buildRecordedRunInput(chunks);
    const manifest = chunkRerunManifestV3(recorded, body.chunk.id);
    expect(state.putRunInput("staged-run", recorded).digest).toBe(recordedRunInputRef(recorded));
    await prepared.cleanup();
    await writeFile(join(repo, "large.ts"), "export const current = -1;\n");
    await run(repo, ["add", "large.ts"]);

    const stored = state.getRunInput("staged-run", recorded.repo, manifest.input_ref);
    const replay = reconstructRecordedChunk(stored ?? undefined, manifest, join(tmpdir(), "deleted-source"));
    expect(replay).toMatchObject({ available: true });
    if (!replay.available) throw new Error("missing replay");
    expect(replay.input.work).toEqual(body.work);
    expect(replay.input.chunk).toEqual(body.chunk);
    expect(replay.input.hunks).toEqual(body.hunks);
    expect(replay.input.source_snapshot).toEqual(captured.snapshot);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("replays deletion-only body work in a supported large source", async () => {
  const repo = await fixtureRepo();
  try {
    const baseline = Array.from({ length: 901 }, (_, index) => `export const value${index} = ${index};`);
    await writeFile(join(repo, "large.ts"), baseline.join("\n"));
    await run(repo, ["add", "large.ts"]);
    await run(repo, ["commit", "-m", "base"]);
    const staged = baseline
      .map((line, index) =>
        index < 201 || (index >= 601 && index < 801) ? `${line.slice(0, -1)} + 1;` : line,
      )
      .filter((_, index) => index !== 449);
    await writeFile(join(repo, "large.ts"), staged.join("\n"));
    await run(repo, ["add", "large.ts"]);
    const prepared = await prepareStagedInput(repo);
    const source = { ...prepared, repo: "owner/repo" };
    const chunks = chunkReviewInput(
      source,
      new Map(),
      { maxFiles: 1, maxDiffLines: 100 },
      await loadReviewedSources(source),
    );
    const body = chunks.find((chunk) => chunk.work?.kind === "body" && chunk.work.ranges[0]?.start === 301);
    if (body?.work?.kind !== "body") throw new Error("missing deletion-only body");
    expect(body.work.owned_added).toEqual([]);
    const recorded = buildRecordedRunInput(chunks);
    const manifest = chunkRerunManifestV3(recorded, body.chunk.id);
    const replay = reconstructRecordedChunk(recorded, manifest, join(tmpdir(), "deleted-source"));
    expect(replay).toMatchObject({ available: true });
    if (!replay.available) throw new Error("missing replay");
    expect(replay.input.work).toEqual(body.work);
    expect(replay.input.chunk).toEqual(body.chunk);
    expect(replay.input.hunks).toEqual(body.hunks);
    await prepared.cleanup();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("aborting v2 and v3 materialization removes temporary worktrees", async () => {
  const repo = await fixtureRepo();
  const link = `${repo}-link`;
  try {
    await writeFile(join(repo, "a.txt"), "base\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "a.txt"), "recorded\n");
    await run(repo, ["add", "a.txt"]);
    const recorded = await prepareStagedInput(repo);
    const captured = await captureRecordedSnapshot(recorded);
    if (captured.status !== "ok") throw new Error("missing snapshot");
    await recorded.cleanup();
    await symlink(repo, link, "dir");
    const baseline = await gitOutput(repo, ["worktree", "list", "--porcelain"]);
    const roots = (await readdir(tmpdir())).filter((name) => name.startsWith("revu-rerun-")).sort();
    const sha = await gitOutput(repo, ["rev-parse", "HEAD"]);
    const inputs = [
      { ...recorded, repo: "owner/repo", source_snapshot: captured.snapshot },
      {
        repo: "owner/repo",
        cwd: "/recorded",
        mode: "branch" as const,
        base_sha: sha,
        head_sha: sha,
        changed_files: ["a.txt"],
        hunks: [],
      },
    ];
    for (const input of inputs) {
      let checks = 0;
      const signal = {
        reason: new Error("materialization aborted"),
        get aborted() {
          return ++checks > 1;
        },
      } as unknown as AbortSignal;
      await expect(materializeRecordedInput(link, input, signal)).rejects.toThrow("materialization aborted");
      expect(await gitOutput(repo, ["worktree", "list", "--porcelain"])).toBe(baseline);
      expect((await readdir(tmpdir())).filter((name) => name.startsWith("revu-rerun-")).sort()).toEqual(
        roots,
      );
    }
  } finally {
    await rm(link, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

function digestSnapshot(snapshot: { version: 1; patch: string; entries: unknown[] }): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

test("keeps ordinary staged preparation available when replay capture is unsafe", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, ".gitignore"), "ignored.txt\n");
    await writeFile(join(repo, "source.ts"), "export const value = 1;\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "source.ts"), "export const value = 2;\n");
    await symlink("source.ts", join(repo, "a-link"));
    await writeFile(join(repo, "large.bin"), "x".repeat(4_000_000));
    await writeFile(join(repo, "ignored.txt"), "credential-sentinel");
    await run(repo, ["add", "source.ts", "a-link", "large.bin"]);
    const prepared = await prepareStagedInput(repo);
    expect(prepared.hunks.some((hunk) => hunk.file === "source.ts")).toBe(true);
    expect(await Bun.file(join(repo, "source.ts")).text()).toBe("export const value = 2;\n");
    expect(await Bun.file(join(prepared.cwd, "ignored.txt")).exists()).toBe(false);
    await expect(captureRecordedSnapshot(prepared)).resolves.toEqual({
      status: "unavailable",
      reason: "unsafe",
    });
    const controller = new AbortController();
    controller.abort(new Error("capture aborted"));
    await expect(captureRecordedSnapshot(prepared, controller.signal)).rejects.toThrow("capture aborted");
    await prepared.cleanup();
    const changes = await prepareAllChangesInput(repo);
    expect(changes.hunks.some((hunk) => hunk.file === "source.ts")).toBe(true);
    await expect(captureRecordedSnapshot(changes)).resolves.toEqual({
      status: "unavailable",
      reason: "unsafe",
    });
    await changes.cleanup();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("keeps staged preparation available when gitlink replay capture is unavailable", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "source.ts"), "export const value = 1;\n");
    await run(repo, ["add", "source.ts"]);
    await run(repo, ["commit", "-m", "base"]);
    const head = await gitOutput(repo, ["rev-parse", "HEAD"]);
    await run(repo, ["update-index", "--add", "--cacheinfo", `160000,${head},gitlink`]);
    const prepared = await prepareStagedInput(repo);
    await expect(captureRecordedSnapshot(prepared)).resolves.toEqual({
      status: "unavailable",
      reason: "unsafe",
    });
    const cwd = prepared.cwd;
    await prepared.cleanup();
    expect(await Bun.file(cwd).exists()).toBe(false);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("marks oversized replay capture unavailable without blocking preparation", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "source.ts"), "export const value = 1;\n");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "source.ts"), "export const value = 2;\n");
    await writeFile(join(repo, "large.bin"), "x".repeat(4_000_000));
    await run(repo, ["add", "."]);
    const prepared = await prepareStagedInput(repo);
    expect(prepared.hunks.some((hunk) => hunk.file === "source.ts")).toBe(true);
    await expect(captureRecordedSnapshot(prepared)).resolves.toEqual({
      status: "unavailable",
      reason: "too_large",
    });
    await prepared.cleanup();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitObjectExists surfaces non-repository failures", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "revu-not-a-repo-"));
  try {
    await expect(gitObjectExists(cwd, "a".repeat(40))).rejects.toThrow(
      "git rev-parse --quiet --verify failed",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("git children omit Context7 without changing host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-git-env-"));
  const bin = join(dir, "bin");
  const previousPath = process.env.PATH;
  const previous = process.env.CONTEXT7_API_KEY;
  const sentinel = "context7-git-sentinel";
  try {
    await mkdir(bin);
    const git = join(bin, "git");
    await writeFile(git, "#!/usr/bin/env bun\nprocess.exit(process.env.CONTEXT7_API_KEY ? 41 : 0);\n");
    await chmod(git, 0o755);
    process.env.PATH = `${bin}${previousPath ? `:${previousPath}` : ""}`;
    process.env.CONTEXT7_API_KEY = sentinel;
    expect(await gitObjectExists(dir, "a".repeat(40))).toBe(true);
    expect(process.env.CONTEXT7_API_KEY).toBe(sentinel);
  } finally {
    if (previousPath === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = previousPath;
    if (previous === undefined) Reflect.deleteProperty(process.env, "CONTEXT7_API_KEY");
    else process.env.CONTEXT7_API_KEY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolves commit trees and lists safe recursive blobs", async () => {
  const repo = await fixtureRepo();
  try {
    await mkdir(join(repo, "nested"));
    await writeFile(join(repo, "plain.txt"), "plain\n");
    await writeFile(join(repo, "nested", "with space.txt"), "nested\n");
    await writeFile(join(repo, "unicodé.txt"), "unicode\n");
    await writeFile(join(repo, "literal*[x]?.txt"), "literal\n");
    await symlink("plain.txt", join(repo, "link"));
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "tree"]);
    const commit = await gitOutput(repo, ["rev-parse", "HEAD"]);
    const tree = await gitOutput(repo, ["rev-parse", "HEAD^{tree}"]);
    expect(await resolveGitCommitTree(repo, commit)).toBe(tree);
    expect(
      await listGitTreeBlobs(
        repo,
        tree,
        new Set(["link", "literal*[x]?.txt", "nested/with space.txt", "plain.txt", "unicodé.txt"]),
      ),
    ).toEqual(
      new Map([
        ["link", await gitOutput(repo, ["rev-parse", "HEAD:link"])],
        ["literal*[x]?.txt", await gitOutput(repo, ["rev-parse", "HEAD:literal*[x]?.txt"])],
        ["nested/with space.txt", await gitOutput(repo, ["rev-parse", "HEAD:nested/with space.txt"])],
        ["plain.txt", await gitOutput(repo, ["rev-parse", "HEAD:plain.txt"])],
        ["unicodé.txt", await gitOutput(repo, ["rev-parse", "HEAD:unicodé.txt"])],
      ]),
    );
    expect(await resolveGitCommitTree(repo, "a".repeat(40))).toBeNull();
    expect(await listGitTreeBlobs(repo, "a".repeat(40), new Set())).toBeNull();
    await expect(resolveGitCommitTree(repo, "HEAD")).rejects.toThrow("invalid git object id");
    const controller = new AbortController();
    controller.abort(new Error("tree aborted"));
    await expect(resolveGitCommitTree(repo, commit, controller.signal)).rejects.toThrow("tree aborted");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("tree helpers surface non-repository failures and reject oversized maps", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "revu-not-a-repo-"));
  const repo = await fixtureRepo();
  try {
    await expect(resolveGitCommitTree(cwd, "a".repeat(40))).rejects.toThrow(
      "git rev-parse --quiet --verify failed",
    );
    await writeFile(join(repo, "blob.txt"), "blob\n");
    const blob = await gitOutput(repo, ["hash-object", "-w", "blob.txt"]);
    const tree = await gitInputOutput(
      repo,
      ["mktree", "-z"],
      Array.from({ length: 10_001 }, (_, index) => `100644 blob ${blob}\tentry-${index}\0`).join(""),
    );
    expect(await listGitTreeBlobs(repo, tree, new Set(["entry-0"]))).toEqual(new Map([["entry-0", blob]]));
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

test("rejects unsafe or oversized tree requests before enumeration", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "file.txt"), "file\n");
    await run(repo, ["add", "file.txt"]);
    await run(repo, ["commit", "-m", "tree"]);
    const tree = await gitOutput(repo, ["rev-parse", "HEAD^{tree}"]);
    expect(await listGitTreeBlobs(repo, tree, new Set(["../file.txt"]))).toBeNull();
    expect(
      await listGitTreeBlobs(repo, tree, new Set(Array.from({ length: 10_001 }, (_, i) => `file-${i}`))),
    ).toBeNull();
    expect(await listGitTreeBlobs(repo, tree, new Set(["x".repeat(2 * 1024 * 1024 + 1)]))).toBeNull();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

async function fixtureRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "revu-git-"));
  await run(repo, ["init", "-b", "main"]);
  await run(repo, ["config", "user.email", "revu@example.com"]);
  await run(repo, ["config", "user.name", "revu"]);
  return repo;
}

async function run(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
}

async function gitInputOutput(cwd: string, args: string[], input: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  await proc.stdin.write(input);
  await proc.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trimEnd();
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
