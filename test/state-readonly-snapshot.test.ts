import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, open, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb } from "../src/state/db.ts";

const LIMIT = 8 * 1024 * 1024 * 1024;
/** List private preview directories in the sandbox to detect leaked snapshot lifetimes. */
const previewDirectories = async () =>
  (await readdir(tmpdir())).filter((name) => name.startsWith("revu-state-preview-")).sort();

/** Hash a fixture with bounded reads and retain identity metadata for source-immutability assertions. */
async function sourceIdentity(path: string) {
  const info = await lstat(path, { bigint: true });
  const hash = createHash("sha256");
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let position = 0;
    while (position < Number(info.size)) {
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, Number(info.size) - position),
        position,
      );
      if (!bytesRead) throw new Error("short fixture read");
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await file.close();
  }
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    hash: hash.digest("hex"),
  };
}

/** Create a disposable migrated database with one completed run, closed before snapshot tests. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "revu-readonly-snapshot-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  state.startRun({ id: "saved", repo: "local/snapshot", mode: "branch" });
  state.finishRun("saved", { status: "completed", findings_n: 0 });
  state.close();
  return { dir, path };
}

test("500,838,400-byte sparse preview streams bounded buffers and supports database prune dry-run", async () => {
  const { dir, path } = await fixture();
  try {
    // SQLite permits unused trailing pages: keep its real schema/data and extend
    // only the disposable fixture sparsely, without constructing a huge JS value.
    await truncate(path, 500_838_400);
    const validation = new Database(path, { readonly: true });
    try {
      expect(validation.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      validation.close();
    }
    const info = await lstat(path);
    expect(info.size).toBeGreaterThan(256 * 1024 * 1024);
    expect(info.blocks * 512).toBeLessThan(info.size / 2);
    const before = await sourceIdentity(path);
    const entries = await readdir(dir);
    const directories = await previewDirectories();
    const config = join(dir, "config.toml");
    await writeFile(config, "[retention]\nenabled = false\n");
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
      import * as fs from "node:fs/promises";
      import * as os from "node:os";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { Database } from "bun:sqlite";
      import { spyOn } from "bun:test";
      import { StateDb } from "./src/state/db.ts";
      import { runDatabasePrune } from "./src/cli/database-maintenance.ts";
      const [path, configPath] = process.argv.slice(1);
      // Model an OS temp fallback inside the existing preload sandbox, never host /tmp.
      const sandboxTemp = tmpdir();
      const tempSpy = spyOn(os, "tmpdir").mockReturnValue(sandboxTemp);
      delete process.env.TMPDIR;
      const alloc = Buffer.alloc;
      let maxAllocation = 0;
      const allocations = spyOn(Buffer, "alloc").mockImplementation((size, ...args) => {
        maxAllocation = Math.max(maxAllocation, size);
        if (size > 1024 * 1024) throw new Error("unbounded allocation");
        return alloc(size, ...args);
      });
      const read = spyOn(fs, "readFile").mockImplementation(() => { throw new Error("whole-file read forbidden"); });
      const serialize = spyOn(Database.prototype, "serialize").mockImplementation(() => { throw new Error("serialize forbidden"); });
      const deserialize = spyOn(Database, "deserialize").mockImplementation(() => { throw new Error("deserialize forbidden"); });
      let preview;
      try {
        preview = await StateDb.openReadOnly(path);
        const directories = (await fs.readdir(tmpdir())).filter(name => name.startsWith("revu-state-preview-"));
        const privatePath = directories.map(name => join(tmpdir(), name)).find(dir => dir === preview.previewDirectory);
        if (!privatePath) throw new Error("private directory missing before close");
        const mode = (await fs.lstat(privatePath + "/state.db")).mode & 0o777;
        if (mode !== 0o600 || ((await fs.lstat(privatePath)).mode & 0o777) !== 0o700) throw new Error("unsafe private permissions");
        const run = preview.getRun("saved");
        if (!run) throw new Error("saved run missing");
        preview.close();
        process.env.REVU_STATE_PATH = path;
        let report;
        await runDatabasePrune({ configPath, dryRun: true, stdout: text => { report = JSON.parse(text); } });
        console.log(JSON.stringify({ maxAllocation, report }));
      } finally {
        preview?.close();
        deserialize.mockRestore(); serialize.mockRestore(); read.mockRestore(); allocations.mockRestore();
        tempSpy.mockRestore();
      }
      `,
        path,
        config,
      ],
      { cwd: process.cwd(), env: process.env },
    );
    expect(child.exitCode).toBe(0);
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    const result = JSON.parse(child.stdout.toString());
    expect(result.maxAllocation).toBe(1024 * 1024);
    expect(result.report.status).toBe("dry-run");
    expect(result.report.deleted.rows).toBe(0);
    expect(await sourceIdentity(path)).toEqual(before);
    await rm(config);
    expect(await readdir(dir)).toEqual(entries);
    expect(await previewDirectories()).toEqual(directories);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("oversized main and combined WAL snapshots reject sparse files before copying", async () => {
  const { dir, path } = await fixture();
  try {
    const directories = await previewDirectories();
    for (const [mainSize, walSize, error] of [
      [LIMIT + 1, 0, "main file exceeds 8 GiB"],
      [LIMIT, 1, "combined main/WAL snapshot exceeds 8 GiB"],
      [500_838_400, LIMIT, "combined main/WAL snapshot exceeds 8 GiB"],
    ] as const) {
      await truncate(path, mainSize);
      await writeFile(`${path}-wal`, "");
      await truncate(`${path}-wal`, walSize);
      const before = await lstat(path, { bigint: true });
      const walBefore = await lstat(`${path}-wal`, { bigint: true });
      await expect(StateDb.openReadOnly(path)).rejects.toThrow(error);
      for (const key of ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const) {
        expect((await lstat(path, { bigint: true }))[key]).toBe(before[key]);
        expect((await lstat(`${path}-wal`, { bigint: true }))[key]).toBe(walBefore[key]);
      }
      expect(await previewDirectories()).toEqual(directories);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("empty journal is accepted, snapshot remains detached, and close removes private files", async () => {
  const { dir, path } = await fixture();
  try {
    await writeFile(`${path}-journal`, "");
    const before = await sourceIdentity(path);
    const journal = await sourceIdentity(`${path}-journal`);
    const entries = await readdir(dir);
    const directories = await previewDirectories();
    const preview = await StateDb.openReadOnly(path);
    try {
      const added = (await previewDirectories()).filter((name) => !directories.includes(name));
      expect(added).toHaveLength(1);
      expect(preview.getRun("saved")).not.toBeNull();
      expect(() => preview.startRun({ id: "write", repo: "local/snapshot", mode: "branch" })).toThrow(
        "readonly",
      );
      expect(await sourceIdentity(path)).toEqual(before);
      expect(await sourceIdentity(`${path}-journal`)).toEqual(journal);
      expect(await readdir(dir)).toEqual(entries);
      const writer = await StateDb.open(path);
      try {
        writer.startRun({ id: "later", repo: "local/snapshot", mode: "branch" });
      } finally {
        writer.close();
      }
      expect(preview.getRun("later")).toBeNull();
    } finally {
      preview.close();
    }
    // The explicit fixture writer above is the only source mutation.
    expect((await sourceIdentity(path)).hash).not.toBe(before.hash);
    expect(await sourceIdentity(`${path}-journal`)).toEqual(journal);
    expect(await readdir(dir)).toEqual(entries);
    expect(await previewDirectories()).toEqual(directories);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalid headers, schema failures and private WAL recovery failures clean their directories", async () => {
  const { dir, path } = await fixture();
  try {
    const directories = await previewDirectories();
    const sql = new Database(path);
    sql.exec("PRAGMA user_version = 999");
    sql.close();
    await expect(StateDb.openReadOnly(path)).rejects.toThrow("unsupported");
    expect(await previewDirectories()).toEqual(directories);
    await writeFile(path, Buffer.alloc(100));
    await expect(StateDb.openReadOnly(path)).rejects.toThrow("invalid state database");
    expect(await previewDirectories()).toEqual(directories);
    await rm(path);
    const writer = await StateDb.open(path);
    try {
      writer.startRun({ id: "wal", repo: "local/snapshot", mode: "branch" });
      const before = await sourceIdentity(`${path}-wal`);
      for (const failure of ["size", "recovery", "copy"]) {
        const child = Bun.spawnSync(
          [
            process.execPath,
            "--eval",
            `
          import * as fs from "node:fs/promises";
          import { Database } from "bun:sqlite";
          import { spyOn } from "bun:test";
          import { StateDb } from "./src/state/db.ts";
          const [path, failure] = process.argv.slice(1);
          const query = Database.prototype.query;
          const open = fs.open;
          let privateWrites = 0;
          const openSpy = spyOn(fs, "open").mockImplementation(async (file, ...args) => {
            if (failure === "copy" && String(file).includes("revu-state-preview-") && ++privateWrites === 2)
              throw new Error("injected copy failure");
            return open(file, ...args);
          });
          const spy = spyOn(Database.prototype, "query").mockImplementation(function (sql, ...args) {
            if (failure === "size" && sql === "PRAGMA page_count") return { get: () => ({ page_count: 2147483647 }) };
            if (failure === "recovery" && sql === "PRAGMA wal_checkpoint(TRUNCATE)") throw new Error("injected recovery failure");
            return query.call(this, sql, ...args);
          });
          try {
            await StateDb.openReadOnly(path);
            throw new Error("failure not injected");
          } catch (error) {
            const expected = failure === "size" ? "recovered state database exceeds 8 GiB" : "injected " + failure + " failure";
            if (!error.message.includes(expected)) throw error;
          } finally { spy.mockRestore(); openSpy.mockRestore(); }
        `,
            path,
            failure,
          ],
          { cwd: process.cwd(), env: process.env },
        );
        expect(child.exitCode).toBe(0);
        expect(await sourceIdentity(`${path}-wal`)).toEqual(before);
        expect(await previewDirectories()).toEqual(directories);
      }
    } finally {
      writer.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
