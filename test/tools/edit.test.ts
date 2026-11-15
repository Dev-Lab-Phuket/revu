import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FIX_FILE_BYTES, type WriteScope } from "../../src/runner/runner.ts";
import { BUDGET_EXHAUSTED, BudgetMeter } from "../../src/tools/budget.ts";
import { createEditTool, validWriteScope } from "../../src/tools/edit.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import type { ToolContext } from "../../src/tools/types.ts";

async function fixture(content: string | Uint8Array = "before\r\nafter\r\n", permissions = 0o644) {
  const cwd = await fs.mkdtemp(join(tmpdir(), "revu-edit-"));
  const root = await fs.realpath(cwd);
  const path = join(root, "file.txt");
  await fs.writeFile(path, content);
  await fs.chmod(path, permissions);
  const scope: WriteScope = Object.freeze({
    root,
    maxFileBytes: MAX_FIX_FILE_BYTES,
    files: Object.freeze([
      Object.freeze({
        path: "file.txt",
        mode: permissions & 0o100 ? ("100755" as const) : ("100644" as const),
        permissions,
      }),
    ]),
  });
  const ctx: ToolContext = {
    root: cwd,
    budget: new BudgetMeter(100),
    evidence: new EvidenceRecorder(),
    ignore: [],
  };
  const tool = createEditTool(scope);
  return {
    root,
    cwd,
    path,
    scope,
    ctx,
    tool,
    edit: (old_text = "before", new_text = "changed", path = "file.txt") =>
      tool.run({ path, old_text, new_text }, ctx),
    dispose: () => fs.rm(root, { recursive: true, force: true }),
  };
}

async function withFixture(
  run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  content?: string | Uint8Array,
  permissions?: number,
) {
  const f = await fixture(content, permissions);
  try {
    await run(f);
  } finally {
    await f.dispose();
  }
}

describe("host-scoped edit_file", () => {
  for (const mode of [0o644, 0o755, 0o664, 0o775])
    test(`preserves existing permissions ${mode.toString(8)}, bytes and evidence`, async () =>
      withFixture(
        async (f) => {
          expect(await validWriteScope(f.scope, f.cwd)).toBe(true);
          expect(await f.edit("before", "é🦄")).toEqual({ ok: true, changed: true });
          expect(await fs.readFile(f.path, "utf8")).toBe("\ufeffé🦄\r\nafter\r\n");
          expect((await fs.stat(f.path)).mode & 0o777).toBe(mode);
          expect(f.ctx.budget.used).toBe(1);
          expect(f.ctx.evidence.entries).toHaveLength(1);
          expect(f.ctx.evidence.entries[0]).toMatchObject({
            name: "edit",
            status: "completed",
            input: { path: "file.txt" },
          });
          expect(f.ctx.evidence.entries[0]?.input_sha256).toMatch(/^[a-f0-9]{64}$/);
          expect(f.ctx.evidence.entries[0]?.input_bytes).toBeGreaterThan(0);
          expect(JSON.stringify(f.ctx.evidence.entries)).not.toContain("old_text");
        },
        "\ufeffbefore\r\nafter\r\n",
        mode,
      ));

  test("no-op preserves mtime and hardlinked peers are not edited", async () =>
    withFixture(async (f) => {
      const before = await fs.stat(f.path);
      expect(await f.edit("before", "before")).toEqual({ ok: true, changed: false });
      expect((await fs.stat(f.path)).mtimeMs).toBe(before.mtimeMs);
      const peer = join(f.root, "peer.txt");
      await fs.link(f.path, peer);
      expect(await f.edit()).toEqual({ ok: true, changed: true });
      expect(await fs.readFile(peer, "utf8")).toBe("before\r\nafter\r\n");
    }));

  for (const path of [
    "other.txt",
    "/absolute",
    "./file.txt",
    "../file.txt",
    "a/../file.txt",
    "a//file.txt",
    "a\\file.txt",
    "file.txt\0",
    ".git/config",
    ".github/a.yml",
    ".revu.yaml",
    ".coderabbit.yaml",
    "engine/a",
  ])
    test(`rejects path ${JSON.stringify(path)} without target mutation`, async () =>
      withFixture(async (f) => {
        expect(await f.edit("before", "changed", path)).toEqual({ ok: false, error: "PATH_DENIED" });
        expect(await fs.readFile(f.path, "utf8")).toBe("before\r\nafter\r\n");
        expect(JSON.stringify(f.ctx.evidence.entries)).not.toContain(f.root);
      }));

  test("ignored scoped paths, canonical mismatch, symlink files and parents are denied", async () =>
    withFixture(async (f) => {
      f.ctx.ignore = ["*.txt"];
      expect(await f.edit()).toEqual({ ok: false, error: "PATH_DENIED" });
      f.ctx.ignore = [];
      f.ctx.root = tmpdir();
      expect(await f.edit()).toEqual({ ok: false, error: "PATH_DENIED" });
      f.ctx.root = f.cwd;
      await fs.rename(f.path, join(f.root, "original.txt"));
      await fs.symlink(join(f.root, "original.txt"), f.path);
      expect(await f.edit()).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(await validWriteScope(f.scope, f.cwd)).toBe(false);
      await fs.mkdir(join(f.root, "real"));
      await fs.writeFile(join(f.root, "real/file.txt"), "before");
      await fs.symlink(join(f.root, "real"), join(f.root, "alias"));
      const scope = Object.freeze({
        ...f.scope,
        files: Object.freeze([
          Object.freeze({ path: "alias/file.txt", mode: "100644" as const, permissions: 0o644 }),
        ]),
      });
      expect(
        await createEditTool(scope).run(
          { path: "alias/file.txt", old_text: "before", new_text: "changed" },
          f.ctx,
        ),
      ).toEqual({ ok: false, error: "PATH_DENIED" });
    }));

  test("canonical cwd alias is accepted, mutable and malformed scopes are refused", async () =>
    withFixture(async (f) => {
      const alias = join(f.root, "alias");
      await fs.symlink(f.root, alias);
      expect(await validWriteScope(f.scope, alias)).toBe(true);
      expect(await validWriteScope({ ...f.scope }, f.cwd)).toBe(false);
      for (const patch of [
        { maxFileBytes: 7 },
        { root: alias },
        { files: [] },
        {
          files: Object.freeze([Object.freeze({ path: "../file.txt", mode: "100644", permissions: 0o644 })]),
        },
      ])
        expect(await validWriteScope(Object.freeze({ ...f.scope, ...patch }) as WriteScope, f.cwd)).toBe(
          false,
        );
    }));

  for (const permissions of [0o755, 0o664, 0o4644, 0o2644, 0o1644])
    test(`mode drift/special bits ${permissions.toString(8)} refused`, async () =>
      withFixture(async (f) => {
        await fs.chmod(f.path, permissions);
        expect(await f.edit()).toEqual({ ok: false, error: "PATH_DENIED" });
        expect(await validWriteScope(f.scope, f.cwd)).toBe(false);
      }));

  for (const content of [Buffer.from([0xc3, 0x28]), Buffer.from("before\0")])
    test(`invalid file content ${content.toString("hex")}`, async () =>
      withFixture(async (f) => {
        expect(await f.edit()).toEqual({ ok: false, error: "CONTENT_INVALID" });
        expect(await fs.readFile(f.path)).toEqual(content);
      }, content));

  for (const [old, next] of [
    ["", "x"],
    ["before", "\0"],
    ["\ud800", "x"],
    ["before", "\udfff"],
  ])
    test(`invalid text ${JSON.stringify([old, next])}`, async () =>
      withFixture(async (f) => {
        expect(await f.edit(old, next)).toEqual({ ok: false, error: "CONTENT_INVALID" });
      }));

  for (const [content, old] of [
    ["before", "missing"],
    ["before before", "before"],
    ["aaa", "aa"],
  ] as const)
    test(`zero/multiple/overlap ${content}`, async () =>
      withFixture(async (f) => {
        expect(await f.edit(old, "x")).toEqual({ ok: false, error: "STALE_CONTENT" });
        expect(await fs.readFile(f.path, "utf8")).toBe(content);
      }, content));

  test("encoded text/current/result byte caps and budget/schema behavior", async () =>
    withFixture(async (f) => {
      expect(await f.edit("before", "é".repeat(32769))).toEqual({ ok: false, error: "FILE_TOO_LARGE" });
      expect(await f.edit("x".repeat(65537), "x")).toEqual({ ok: false, error: "FILE_TOO_LARGE" });
      await fs.writeFile(f.path, "x".repeat(MAX_FIX_FILE_BYTES + 1));
      expect(await f.edit("x", "a")).toEqual({ ok: false, error: "FILE_TOO_LARGE" });
      await fs.writeFile(f.path, `before${"x".repeat(MAX_FIX_FILE_BYTES - 6)}`);
      expect(await f.edit("before", "beforemore")).toEqual({ ok: false, error: "FILE_TOO_LARGE" });
      expect(
        f.tool.schema.safeParse({ path: "file.txt", old_text: "before", new_text: "x", extra: true }).success,
      ).toBe(false);
      f.ctx.budget = new BudgetMeter(0);
      expect(await f.edit()).toEqual(BUDGET_EXHAUSTED);
    }));

  for (const operation of ["chmod", "writeFile", "rename", "abort", "stale"])
    test(`atomic cleanup on ${operation}`, async () =>
      withFixture(async (f) => {
        const controller = new AbortController();
        f.ctx.signal = controller.signal;
        const originalOpen = fs.open;
        const renameSpy =
          operation === "rename"
            ? spyOn(fs, "rename").mockRejectedValue(new Error("secret errno absolute /private/data"))
            : undefined;
        const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (String(args[0]).includes(".revu-edit-")) {
            if (operation === "chmod") spyOn(handle, "chmod").mockRejectedValue(new Error("secret"));
            if (operation === "writeFile") spyOn(handle, "writeFile").mockRejectedValue(new Error("secret"));
            if (operation === "abort" || operation === "stale") {
              const write = handle.writeFile.bind(handle);
              spyOn(handle, "writeFile").mockImplementation(async (...args) => {
                await write(...args);
                if (operation === "abort") controller.abort();
                else await fs.chmod(f.path, 0o664);
              });
            }
          }
          return handle;
        });
        try {
          expect(await f.edit()).toEqual({
            ok: false,
            error: operation === "abort" ? "ABORTED" : operation === "stale" ? "STALE_CONTENT" : "IO_FAILED",
          });
          expect(await fs.readFile(f.path, "utf8")).toBe("before\r\nafter\r\n");
          expect((await fs.readdir(f.root)).filter((path) => path.startsWith(".revu-edit-"))).toEqual([]);
          expect(f.ctx.evidence.entries).toHaveLength(1);
          expect(JSON.stringify(f.ctx.evidence.entries)).not.toContain("secret");
        } finally {
          openSpy.mockRestore();
          renameSpy?.mockRestore();
        }
      }));

  test("cleanup failure does not replace the edit result", async () =>
    withFixture(async (f) => {
      const controller = new AbortController();
      f.ctx.signal = controller.signal;
      const originalOpen = fs.open;
      const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (String(args[0]).includes(".revu-edit-")) {
          const write = handle.writeFile.bind(handle);
          spyOn(handle, "writeFile").mockImplementation(async (...writeArgs) => {
            await write(...writeArgs);
            controller.abort();
          });
        }
        return handle;
      });
      const unlinkSpy = spyOn(fs, "unlink").mockRejectedValue(new Error("cleanup failed"));
      try {
        expect(await f.edit()).toEqual({ ok: false, error: "ABORTED" });
        expect(await fs.readFile(f.path, "utf8")).toBe("before\r\nafter\r\n");
      } finally {
        unlinkSpy.mockRestore();
        openSpy.mockRestore();
      }
    }));

  test("bounded read handles growth after stat and pre-abort performs no edit", async () =>
    withFixture(async (f) => {
      const originalOpen = fs.open;
      let readBytes = 0;
      const spy = spyOn(fs, "open").mockImplementation(async (...args) => {
        if (String(args[0]) === f.path) await fs.writeFile(f.path, "x".repeat(MAX_FIX_FILE_BYTES * 2));
        const handle = await originalOpen(...args);
        const read = handle.read.bind(handle);
        spyOn(handle, "read").mockImplementation(async (...args: Parameters<typeof read>) => {
          const result = await read(...args);
          readBytes += result.bytesRead;
          return result;
        });
        return handle;
      });
      try {
        expect(await f.edit()).toEqual({ ok: false, error: "FILE_TOO_LARGE" });
        expect(readBytes).toBe(MAX_FIX_FILE_BYTES + 1);
      } finally {
        spy.mockRestore();
      }
      f.ctx.signal = AbortSignal.abort();
      expect(await f.edit()).toEqual({ ok: false, error: "ABORTED" });
    }));
});
