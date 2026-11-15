import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";

import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withCodexAuthLock, withCodexSubscriptionLock } from "../src/runner/codex-auth-lock.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const roots: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
function fixture() {
  const home = codexFixture("revu-codex-lock-");
  roots.push(home);
  const authFile = join(home, "private", "auth.json");
  return {
    home,
    authFile,
    store: new CodexCredentialStore({
      home,
      authFile,
      repositoryRoots: [],
      context: { kind: "owner-local" },
    }),
  };
}
function child(home: string, path: string, action: string) {
  const proc = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures", "codex-auth-child.ts"), home, path, action],
    { cwd: home, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  children.push(proc);
  return proc;
}
async function ready(proc: ReturnType<typeof child>) {
  const reader = proc.stdout.getReader();
  const result = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(result.value)).toBe("locked\n");
}
afterEach(async () => {
  for (const proc of children.splice(0)) {
    proc.kill();
    await proc.exited;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The holder is a real process with a production-initialized DELETE database.
// Observe native startup failures unchanged; release/abort only after SQLITE_BUSY,
// so a scheduler delay cannot turn this into an uncontended passing control.
for (const outcome of ["release", "expire", "abort", "probe"] as const) {
  test(`startup SQLITE_BUSY respects ${outcome} within the acquisition deadline`, async () => {
    const { home, authFile, store } = fixture();
    await withCodexAuthLock(store, () => {});
    const owner = child(home, authFile, "exclusive-lock");
    const controller = new AbortController();
    let released = false;
    const releaseOwner = () => {
      if (released) return;
      released = true;
      owner.stdin.write("release");
      owner.stdin.end();
    };
    let startup: Database | undefined;
    let attempts = 0;
    let busyCount = 0;
    let closed = 0;
    let entered = 0;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await ready(owner);
      const exec = Database.prototype.exec;
      const close = Database.prototype.close;
      const execSpy = spyOn(Database.prototype, "exec").mockImplementation(function (
        this: Database,
        sql: string,
      ) {
        if (sql !== "PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL") return exec.call(this, sql);
        attempts++;
        if (startup) expect(this).toBe(startup);
        startup = this;
        try {
          return exec.call(this, sql);
        } catch (error) {
          const native = error as { code?: string; errno?: number };
          expect(native.code).toBe("SQLITE_BUSY");
          expect(native.errno).toBe(5);
          busyCount++;
          if (busyCount === 1) {
            if (outcome === "release") releaseOwner();
            if (outcome === "abort") abortTimer = setTimeout(() => controller.abort(), 0);
          }
          throw error;
        }
      });
      const closeSpy = spyOn(Database.prototype, "close").mockImplementation(function (
        this: Database,
        ...args: Parameters<Database["close"]>
      ) {
        if (this === startup) closed++;
        return close.apply(this, args);
      });
      const started = performance.now();
      try {
        const pending = withCodexAuthLock(store, () => ++entered, {
          timeoutMs: outcome === "probe" ? 0 : outcome === "expire" ? 100 : 1500,
          signal: controller.signal,
        });
        if (outcome === "release") {
          expect(await pending).toBe(1);
          expect(attempts).toBeGreaterThan(1);
          expect(performance.now() - started).toBeLessThan(1500);
        } else {
          await expect(pending).rejects.toThrow(outcome === "abort" ? "aborted" : "Timed out");
          expect(entered).toBe(0);
          expect(owner.exitCode).toBeNull();
          if (outcome === "expire") {
            expect(performance.now() - started).toBeGreaterThanOrEqual(100);
            expect(attempts).toBeGreaterThan(1);
          }
          if (outcome === "probe") expect(attempts).toBe(1);
          // Both zero-time probes and cancellation must avoid a native busy wait.
          expect(performance.now() - started).toBeLessThan(1000);
        }
        expect(busyCount).toBeGreaterThan(0);
        expect(closed).toBe(1);
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
        controller.abort();
        execSpy.mockRestore();
        closeSpy.mockRestore();
        releaseOwner();
        expect(await owner.exited).toBe(0);
      }
      // Failure/success must release both native resources and local ownership.
      await withCodexAuthLock(store, () => {}, { timeoutMs: 0 });
    } finally {
      if (owner.exitCode === null) owner.kill();
      await owner.exited;
    }
  });
}

const startupSql = "PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL";
const contentionVariants = [
  ["SQLITE_BUSY", 5],
  ["SQLITE_LOCKED", 6],
  ["SQLITE_BUSY_RECOVERY", 261],
  ["SQLITE_BUSY_SNAPSHOT", 517],
  ["SQLITE_BUSY_TIMEOUT", 773],
  ["SQLITE_LOCKED_SHAREDCACHE", 262],
  ["SQLITE_LOCKED_VTAB", 518],
] as const;

function syntheticSqliteError(code?: string, errno?: number) {
  return Object.assign(new Error("fake-secret /private/path"), { name: "SQLiteError", code, errno });
}

for (const [code, errno] of contentionVariants) {
  for (const outcome of ["retry", "expire", "probe", "abort"] as const) {
    test(`startup ${code} respects ${outcome}`, async () => {
      const { store } = fixture();
      await withCodexAuthLock(store, () => {});
      const controller = new AbortController();
      const exec = Database.prototype.exec;
      const close = Database.prototype.close;
      let startup: Database | undefined;
      let attempts = 0;
      let closed = 0;
      let entered = 0;
      const execSpy = spyOn(Database.prototype, "exec").mockImplementation(function (
        this: Database,
        sql: string,
      ) {
        if (sql === startupSql) {
          if (startup) expect(this).toBe(startup);
          startup = this;
          attempts++;
          if (outcome !== "retry" || attempts === 1) {
            if (outcome === "abort") controller.abort();
            throw syntheticSqliteError(code, errno);
          }
        }
        return exec.call(this, sql);
      });
      const closeSpy = spyOn(Database.prototype, "close").mockImplementation(function (
        this: Database,
        ...args: Parameters<Database["close"]>
      ) {
        if (this === startup) closed++;
        return close.apply(this, args);
      });
      const timeoutMs = outcome === "probe" ? 0 : outcome === "expire" ? 100 : 1000;
      const started = performance.now();
      try {
        const pending = withCodexAuthLock(store, () => ++entered, { timeoutMs, signal: controller.signal });
        if (outcome === "retry") {
          expect(await pending).toBe(1);
          expect(attempts).toBe(2);
          expect(performance.now() - started).toBeLessThan(timeoutMs);
        } else {
          const error = await pending.catch((error: Error) => error);
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain(outcome === "abort" ? "aborted" : "Timed out");
          expect(String(error) + (error as Error).stack + String((error as Error).cause)).not.toContain(
            "fake-secret",
          );
          expect(entered).toBe(0);
          if (outcome === "expire") {
            expect(performance.now() - started).toBeGreaterThanOrEqual(100);
            expect(attempts).toBeGreaterThan(1);
          } else expect(attempts).toBe(1);
          expect(performance.now() - started).toBeLessThan(1000);
        }
        expect(closed).toBe(1);
      } finally {
        execSpy.mockRestore();
        closeSpy.mockRestore();
      }
      await withCodexAuthLock(store, () => {}, { timeoutMs: 0 });
    });
  }
}

for (const [code, errno] of [
  ["SQLITE_CORRUPT", 11],
  ["SQLITE_NOTADB", 26],
  ["SQLITE_IOERR", 10],
  ["SQLITE_IOERR_LOCK", 3850],
  ["SQLITE_CANTOPEN", 14],
  ["SQLITE_ERROR", 1],
  ["SQLITE_PERM", 3],
  ["SQLITE_READONLY", 8],
  [undefined, undefined],
  ["EIO", -251],
] as const) {
  test(`startup rejects non-contention ${code}/${errno}`, async () => {
    const { authFile, store } = fixture();
    await withCodexAuthLock(store, () => {});
    const before = readFileSync(`${authFile}.lock`);
    const exec = Database.prototype.exec;
    const close = Database.prototype.close;
    let startup: Database | undefined;
    let attempts = 0;
    let closed = 0;
    const execSpy = spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      sql: string,
    ) {
      if (sql === startupSql) {
        startup = this;
        attempts++;
        throw code === undefined ? new Error("fake-secret /private/path") : syntheticSqliteError(code, errno);
      }
      return exec.call(this, sql);
    });
    const closeSpy = spyOn(Database.prototype, "close").mockImplementation(function (
      this: Database,
      ...args: Parameters<Database["close"]>
    ) {
      if (this === startup) closed++;
      return close.apply(this, args);
    });
    try {
      const error = await withCodexAuthLock(store, () => {
        throw new Error("must not enter");
      }).catch((error: Error) => error);
      expect(error.message).toBe(
        "Invalid or inaccessible Codex auth lock database; choose a dedicated private auth path",
      );
      expect(error.stack + String(error.cause)).not.toContain("fake-secret");
      expect(attempts).toBe(1);
      expect(closed).toBe(1);
      expect(readFileSync(`${authFile}.lock`)).toEqual(before);
    } finally {
      execSpy.mockRestore();
      closeSpy.mockRestore();
    }
    await withCodexAuthLock(store, () => {}, { timeoutMs: 0 });
  });
}

for (const sql of ["BEGIN IMMEDIATE", "COMMIT"]) {
  test(`${sql} retries Bun extended contention errno`, async () => {
    const { store } = fixture();
    await withCodexAuthLock(store, () => {});
    const exec = Database.prototype.exec;
    let attempts = 0;
    let entered = 0;
    const execSpy = spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      statement: string,
    ) {
      if (statement === sql && ++attempts === 1) throw syntheticSqliteError("SQLITE_BUSY_SNAPSHOT", 517);
      return exec.call(this, statement);
    });
    try {
      await withCodexAuthLock(store, () => ++entered, { timeoutMs: 1000 });
      expect(attempts).toBe(2);
      expect(entered).toBe(1);
    } finally {
      execSpy.mockRestore();
    }
    await withCodexAuthLock(store, () => {}, { timeoutMs: 0 });
  });
}

test("nontransient startup failure is sanitized, not retried, and releases resources", async () => {
  const { authFile, store } = fixture();
  await withCodexAuthLock(store, () => {});
  const path = `${authFile}.lock`;
  const valid = readFileSync(path);
  writeFileSync(path, "not SQLite fake-secret", { mode: 0o600 });
  const exec = Database.prototype.exec;
  const close = Database.prototype.close;
  let startup: Database | undefined;
  let attempts = 0;
  let closed = 0;
  const execSpy = spyOn(Database.prototype, "exec").mockImplementation(function (
    this: Database,
    sql: string,
  ) {
    if (sql === "PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL") {
      startup = this;
      attempts++;
    }
    return exec.call(this, sql);
  });
  const closeSpy = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["close"]>
  ) {
    if (this === startup) closed++;
    return close.apply(this, args);
  });
  try {
    await expect(
      withCodexAuthLock(
        store,
        () => {
          throw new Error("must not acquire");
        },
        { timeoutMs: 1500 },
      ),
    ).rejects.toThrow(
      "Invalid or inaccessible Codex auth lock database; choose a dedicated private auth path",
    );
    expect(attempts).toBe(1);
    expect(closed).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("not SQLite fake-secret");
  } finally {
    execSpy.mockRestore();
    closeSpy.mockRestore();
    writeFileSync(path, valid);
  }
  await withCodexAuthLock(store, () => {}, { timeoutMs: 0 });
});

test("process termination before rename is recovered by logout or the next mutation", async () => {
  for (const action of ["logout", "write"]) {
    const { home, authFile, store } = fixture();
    await store.write({ access: "old", refresh: "old-refresh", expires: 100 });
    const interrupted = child(home, authFile, "interrupted-write");
    await interrupted.exited;
    const names = readdirSync(join(home, "private")).filter((name) => name.startsWith(".codex-tmp-"));
    expect(names).toHaveLength(1);
    expect(readFileSync(join(home, "private", names[0] ?? "missing-artifact"), "utf8")).toContain(
      "child-refresh",
    );
    expect(store.read()?.access).toBe("old");
    const other = new CodexCredentialStore({
      home,
      authFile: join(home, "private", "other.json"),
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    await other.logout();
    expect(readdirSync(join(home, "private")).filter((name) => name.startsWith(".codex-tmp-"))).toEqual(
      names,
    );
    if (action === "logout") await store.logout();
    else await store.write({ access: "new", refresh: "new-refresh", expires: 100 });
    expect(readdirSync(join(home, "private")).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
    expect(store.read()?.access ?? null).toBe(action === "logout" ? null : "new");
  }
});

test("interrupted writes share recovery through case aliases, but distinct stores stay isolated", async () => {
  for (const existing of [false, true]) {
    const { home, authFile, store } = fixture();
    if (existing) await store.write({ access: "old", refresh: "old-refresh", expires: 100 });
    else await withCodexAuthLock(store, () => {});
    const aliasFile = join(home, "private", "AUTH.JSON");
    const aliases = existsSync(`${aliasFile}.lock`);
    const interrupted = child(home, authFile, "interrupted-write");
    expect(await interrupted.exited).not.toBe(0);
    const directory = join(home, "private");
    const artifacts = readdirSync(directory).filter((name) => name.startsWith(".codex-tmp-"));
    expect(artifacts).toHaveLength(1);
    expect(readFileSync(join(directory, artifacts[0] ?? "missing"), "utf8")).toContain("child-refresh");
    const logoutPath = aliases ? join(home, "PRIVATE", "AUTH.JSON") : aliasFile;
    const logout = child(home, logoutPath, "logout");
    expect(await logout.exited).toBe(0);
    if (aliases) {
      expect(store.read()).toBeNull();
      expect(existsSync(authFile)).toBe(false);
      expect(readdirSync(directory).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
      for (const name of readdirSync(directory)) {
        const body = readFileSync(join(directory, name));
        expect(body.includes(Buffer.from("child-access"))).toBe(false);
        expect(body.includes(Buffer.from("child-refresh"))).toBe(false);
        expect(body.includes(Buffer.from("old-refresh"))).toBe(false);
      }
    } else {
      expect(store.read()?.access ?? null).toBe(existing ? "old" : null);
      expect(readdirSync(directory).filter((name) => name.startsWith(".codex-tmp-"))).toEqual(artifacts);
      await store.logout();
      expect(readdirSync(directory).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
    }
  }
});

test("actual processes exclude mutations and logout waits for writer", async () => {
  const { home, authFile, store } = fixture();
  const first = child(home, authFile, "hold");
  await ready(first);
  expect(statSync(`${authFile}.lock`).mode & 0o777).toBe(0o600);
  await expect(withCodexAuthLock(store, () => {}, { timeoutMs: 60 })).rejects.toThrow("Timed out");
  await expect(store.logout({ timeoutMs: 30 })).rejects.toThrow("Timed out");
  const second = child(home, authFile, "write");
  const starting = second.stderr.getReader();
  expect(new TextDecoder().decode((await starting.read()).value)).toBe("waiting\n");
  starting.releaseLock();
  await Bun.sleep(100);
  expect(second.exitCode).toBeNull();
  expect(store.read()).toBeNull();
  first.stdin.write("release");
  first.stdin.end();
  expect(await first.exited).toBe(0);
  await ready(second);
  expect(await second.exited).toBe(0);
  expect(store.read()?.access).toBe("child-access");
  const logout = child(home, authFile, "logout");
  await ready(logout);
  expect(await logout.exited).toBe(0);
  expect(store.read()).toBeNull();
});

test("a colliding credential logout cannot remove a separate process's live lock", async () => {
  const { home, authFile, store } = fixture();
  await store.write({ access: "old", refresh: "old-refresh", expires: 100 });
  const owner = child(home, authFile, "hold");
  await ready(owner);
  const lock = `${authFile}.lock`;
  const before = statSync(lock);
  const collision = child(home, lock, "logout");
  expect(await collision.exited).not.toBe(0);
  expect(await new Response(collision.stderr).text()).toContain("reserved");
  expect(statSync(lock).ino).toBe(before.ino);
  expect(statSync(lock).dev).toBe(before.dev);
  await expect(store.logout({ timeoutMs: 30 })).rejects.toThrow("Timed out");
  const contender = child(home, authFile, "write");
  const starting = contender.stderr.getReader();
  expect(new TextDecoder().decode((await starting.read()).value)).toBe("waiting\n");
  starting.releaseLock();
  await Bun.sleep(100);
  expect(contender.exitCode).toBeNull();
  expect(store.read()?.access).toBe("old");
  owner.stdin.write("release");
  owner.stdin.end();
  expect(await owner.exited).toBe(0);
  await ready(contender);
  expect(await contender.exited).toBe(0);
  expect(store.read()?.access).toBe("child-access");
});

test("abort wakes promptly without blocking event loop; process death releases native lock", async () => {
  const { home, authFile, store } = fixture();
  const first = child(home, authFile, "hold");
  await ready(first);
  const controller = new AbortController();
  const started = performance.now();
  let heartbeatAt: number | undefined;
  let abortedAt: number | undefined;
  const heartbeat = setTimeout(() => {
    heartbeatAt = performance.now();
  }, 0);
  const abort = setTimeout(() => {
    abortedAt = performance.now();
    controller.abort();
  }, 20);
  try {
    const waiting = withCodexAuthLock(
      store,
      () => {
        throw new Error("must not acquire");
      },
      { signal: controller.signal, timeoutMs: 5000 },
    );
    const returnedAt = performance.now();
    // Generous CI allowance, still far below a native five-second busy wait.
    await expect(waiting).rejects.toThrow("aborted");
    const settledAt = performance.now();
    expect(returnedAt - started).toBeLessThan(1000);
    expect(heartbeatAt).toBeDefined();
    expect((heartbeatAt ?? Number.POSITIVE_INFINITY) - started).toBeLessThan(1000);
    expect(abortedAt).toBeDefined();
    expect((abortedAt ?? Number.POSITIVE_INFINITY) - started).toBeLessThan(1000);
    expect(settledAt - (abortedAt ?? started)).toBeLessThan(1000);
  } finally {
    clearTimeout(heartbeat);
    clearTimeout(abort);
    controller.abort();
  }
  first.kill("SIGKILL");
  await first.exited;
  const second = child(home, authFile, "write");
  await ready(second);
  expect(await second.exited).toBe(0);
  expect(store.read()?.access).toBe("child-access");
});

test("unsafe and corrupt SQLite sidecars are refused, not repaired", async () => {
  for (const scenario of [
    "mode",
    "symlink",
    "hardlink",
    "corrupt",
    "journal",
    "wal",
    "shm",
    "corrupt-journal",
    "corrupt-wal",
    "corrupt-shm",
  ]) {
    const { home, authFile, store } = fixture();
    mkdirSync(join(home, "private"), { mode: 0o700 });
    const lock = `${authFile}.lock`;
    if (scenario === "symlink") symlinkSync(join(home, "missing"), lock);
    else {
      writeFileSync(lock, scenario === "corrupt" ? "not SQLite fake-secret" : "", { mode: 0o600 });
      if (scenario === "mode") chmodSync(lock, 0o644);
      if (scenario === "hardlink") linkSync(lock, join(home, "link"));
      if (["journal", "wal", "shm"].includes(scenario))
        symlinkSync(join(home, "missing"), `${lock}-${scenario}`);
      if (scenario.startsWith("corrupt-"))
        writeFileSync(`${lock}-${scenario.slice(8)}`, "fake-secret-corrupt-sidecar", { mode: 0o600 });
    }
    await expect(withCodexAuthLock(store, () => {})).rejects.toThrow();
  }
});

test("abort after acquisition drains callback and synchronous commit before unlock", async () => {
  const { store } = fixture();
  const controller = new AbortController();
  let finish: (() => void) | undefined;
  const pending = withCodexAuthLock(
    store,
    async (locked) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      locked.write({ access: "drained", refresh: "fake-refresh", expires: 123 });
    },
    { signal: controller.signal },
  );
  controller.abort();
  await expect(store.logout({ timeoutMs: 30 })).rejects.toThrow("Timed out");
  if (!finish) throw new Error("callback did not acquire");
  finish();
  await pending;
  expect(store.read()?.access).toBe("drained");
  await store.logout();
  expect(store.read()).toBeNull();
});

test("local waiter timeout or abort cannot release a live owner's native lock", async () => {
  for (const abort of [false, true]) {
    const { home, authFile, store } = fixture();
    let finish!: () => void;
    const owner = withCodexAuthLock(store, async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const controller = new AbortController();
    const waiter = withCodexAuthLock(
      store,
      () => {
        throw new Error("entered waiter");
      },
      { timeoutMs: abort ? 5000 : 20, signal: controller.signal },
    );
    if (abort) controller.abort();
    await expect(waiter).rejects.toThrow(abort ? "aborted" : "Timed out");
    const contender = child(home, authFile, "write");
    try {
      const starting = contender.stderr.getReader();
      expect(new TextDecoder().decode((await starting.read()).value)).toBe("waiting\n");
      starting.releaseLock();
      await Bun.sleep(150);
      expect(contender.exitCode).toBeNull();
      expect(store.read()).toBeNull();
    } finally {
      finish();
      await owner;
    }
    await ready(contender);
    expect(await contender.exited).toBe(0);
  }
});

test("zero timeout permits only an immediate uncontended attempt", async () => {
  const { home, authFile, store } = fixture();
  let entered = false;
  await withCodexAuthLock(
    store,
    () => {
      entered = true;
    },
    { timeoutMs: 0 },
  );
  expect(entered).toBe(true);
  const owner = child(home, authFile, "hold");
  await ready(owner);
  await expect(
    withCodexAuthLock(
      store,
      () => {
        throw new Error("entered");
      },
      { timeoutMs: 0 },
    ),
  ).rejects.toThrow("Timed out");
  owner.stdin.write("release");
  owner.stdin.end();
  expect(await owner.exited).toBe(0);
});

test("delayed native retry never enters after the monotonic deadline", async () => {
  const { home, authFile, store } = fixture();
  const owner = child(home, authFile, "hold");
  await ready(owner);
  let entered = false;
  const pending = withCodexAuthLock(
    store,
    () => {
      entered = true;
    },
    { timeoutMs: 50 },
  );
  owner.stdin.write("release");
  owner.stdin.end();
  // Deliberately stall the local event loop past the retry deadline while the child releases.
  const until = performance.now() + 150;
  while (performance.now() < until) {
    /* event-loop delay */
  }
  await expect(pending).rejects.toThrow("Timed out");
  expect(entered).toBe(false);
  expect(await owner.exited).toBe(0);
});

test("native commit drains a peer reader despite cancellation and an expired acquisition deadline", async () => {
  const { home, authFile, store } = fixture();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReturnType<typeof child> | undefined;
  let heartbeat = false;
  try {
    await withCodexSubscriptionLock(
      store,
      "gate",
      async (db) => {
        db.exec("CREATE TABLE durable_test (value TEXT); INSERT INTO durable_test VALUES ('committed')");
        reader = child(home, authFile, "shared-reader");
        await ready(reader);
        controller.abort();
        await Bun.sleep(1050);
        // Readers may coexist with BEGIN IMMEDIATE, but delay COMMIT.
        // Release must yield without discarding the already-owned transaction.
        timer = setTimeout(() => {
          heartbeat = true;
          reader?.stdin.write("release");
          reader?.stdin.end();
        }, 100);
      },
      { signal: controller.signal, timeoutMs: 1000 },
    );
    expect(heartbeat).toBe(true);
    expect(await reader?.exited).toBe(0);
    const db = new Database(`${authFile}.subscription.lock`, { readonly: true });
    try {
      expect(db.query("SELECT value FROM durable_test").get()).toEqual({ value: "committed" });
    } finally {
      db.close();
    }
    await withCodexSubscriptionLock(store, "gate", () => {}, { timeoutMs: 0 });
  } finally {
    if (timer) clearTimeout(timer);
    if (reader?.exitCode === null && !heartbeat) {
      reader.stdin.write("release");
      reader.stdin.end();
    }
  }
});

test("callback failure releases ownership and escaped capability expires", async () => {
  const { store } = fixture();
  let escaped: { logout(): void } | undefined;
  await expect(
    withCodexAuthLock(store, (locked) => {
      escaped = locked;
      throw new Error("test");
    }),
  ).rejects.toThrow("test");
  expect(() => escaped?.logout()).toThrow("released");
  await withCodexAuthLock(store, () => {});
  const controller = new AbortController();
  controller.abort();
  await expect(withCodexAuthLock(store, () => {}, { signal: controller.signal })).rejects.toThrow("aborted");
});
