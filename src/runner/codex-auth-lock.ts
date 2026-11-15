import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { CodexCredentialSnapshot, CodexCredentialStore, CodexCredentials } from "./codex-credentials.ts";

export interface CodexLockOptions {
  signal?: AbortSignal;
  /** Waiting time only. Once acquired, the callback must settle before release. */
  timeoutMs?: number;
}
export interface CodexAuthMutation {
  read(): CodexCredentials | null;
  snapshot(): CodexCredentialSnapshot | null;
  write(credentials: CodexCredentials): void;
  logout(): void;
}
const owners = new WeakMap<object, CodexCredentialStore>();
// Paths are canonical (no symlink ancestors) and lock files are single-link.
// Never open/close a second descriptor for an inode owned by local SQLite:
// POSIX close() can release ALL of this process's advisory locks on that inode.
const localOwners = new Set<string>();
const localInodes = new Set<string>();
function locallyOwned(store: CodexCredentialStore, path: string): boolean {
  if (localOwners.has(path)) return true;
  const stat = store.checkPrivateFile(path);
  return !!stat && localInodes.has(`${stat.dev}:${stat.ino}`);
}
export class CodexLockBusyError extends Error {}
function timedOut(): Error {
  return new CodexLockBusyError(
    "Timed out waiting for Codex auth mutation lock; retry after the other auth operation finishes",
  );
}
export function assertCodexAuthLock(store: CodexCredentialStore, ownership: object): void {
  if (owners.get(ownership) !== store) throw new Error("Codex auth mutation lock is released or not owned");
}
function aborted(): Error {
  return new Error("Codex auth lock acquisition aborted");
}
function busy(error: unknown): boolean {
  const e = error as { code?: string; errno?: number; errcode?: number };
  return (
    e.code === "SQLITE_BUSY" ||
    e.code === "SQLITE_LOCKED" ||
    (typeof e.errno === "number" && e.errno >= 0 && [5, 6].includes(e.errno & 255)) ||
    (typeof e.errcode === "number" && [5, 6].includes(e.errcode & 255))
  );
}
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      reject(aborted());
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
function checkJournal(store: CodexCredentialStore, path: string): void {
  if (store.checkPrivateFile(`${path}-wal`) || store.checkPrivateFile(`${path}-shm`))
    throw new Error(
      "Unexpected Codex auth WAL sidecar; use a dedicated private lock path (do not delete an active lock)",
    );
  const journal = `${path}-journal`;
  const stat = store.checkPrivateFile(journal);
  if (!stat || stat.size === 0) return;
  let fd: number;
  try {
    fd = openSync(journal, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // The native owner may have committed/deleted the journal during our check.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot inspect Codex auth journal safely; check private storage");
  }
  try {
    const header = Buffer.alloc(8);
    const n = readSync(fd, header, 0, header.length, 0);
    // SQLite leaves a zero header before commit; a hot journal has this fixed magic.
    if (
      !header.subarray(0, n).every((byte) => byte === 0) &&
      !header.equals(Buffer.from("d9d505f920a163d7", "hex"))
    )
      throw new Error(
        "Corrupt Codex auth journal; choose a dedicated private auth path (do not delete an active lock)",
      );
  } finally {
    closeSync(fd);
  }
}
async function release(
  db: Database | undefined,
  held: boolean,
  acquired: boolean,
  fd: number,
): Promise<void> {
  try {
    // A peer probing journal_mode can briefly hold a shared reader beside our
    // BEGIN IMMEDIATE. SQLITE_BUSY on COMMIT leaves the transaction active;
    // closing here would roll back an owned exhaustion barrier. Drain commit
    // independently of the expired acquisition deadline/caller cancellation,
    // retaining local/native ownership while yielding to the peer.
    const deadline = performance.now() + 60_000;
    while (held) {
      try {
        db?.exec(acquired ? "COMMIT" : "ROLLBACK");
        break;
      } catch (error) {
        if (!acquired || !busy(error) || performance.now() >= deadline) throw error;
        await wait(Math.min(25, deadline - performance.now()));
      }
    }
  } catch {
    throw new Error("Cannot release Codex auth lock durably; retry with private storage");
  } finally {
    try {
      db?.close();
    } finally {
      closeSync(fd);
    }
  }
}
/** Native SQLite ownership, never a PID/TTL file. Do not unlink the lock database. */
export async function withCodexAuthLock<T>(
  store: CodexCredentialStore,
  fn: (mutation: CodexAuthMutation) => T | Promise<T>,
  options: CodexLockOptions = {},
): Promise<T> {
  return withDatabaseLock(
    store,
    `${store.path}.lock`,
    async (db, ownership) => {
      owners.set(ownership, store);
      try {
        const mutation: CodexAuthMutation = Object.freeze({
          read: () => {
            assertCodexAuthLock(store, ownership);
            return store.read();
          },
          snapshot: () => {
            assertCodexAuthLock(store, ownership);
            return store.readSnapshot();
          },
          write: (credentials: CodexCredentials) => store.writeLocked(credentials, ownership),
          logout: () => store.logoutLocked(ownership),
        });
        store.recoverLocked(ownership);
        return await fn(mutation);
      } finally {
        owners.delete(ownership);
      }
    },
    options,
  );
}
/** Fixed auth-adjacent namespace; never accepts arbitrary host paths. */
export async function withCodexSubscriptionLock<T>(
  store: CodexCredentialStore,
  slot: number | "gate" | "exhaustion" | `slot-${number}-exhaustion`,
  fn: (db: Database) => T | Promise<T>,
  options: CodexLockOptions = {},
  initialize?: (db: Database) => void,
): Promise<T> {
  if (typeof slot === "number" && (!Number.isInteger(slot) || slot < 0 || slot >= 32))
    throw new Error("Invalid subscription slot");
  if (
    typeof slot === "string" &&
    slot !== "gate" &&
    slot !== "exhaustion" &&
    !/^slot-(?:[0-9]|[12][0-9]|3[01])-exhaustion$/.test(slot)
  )
    throw new Error("Invalid subscription slot marker");
  if (options.signal?.aborted) return Promise.reject(aborted());
  const suffix =
    slot === "gate"
      ? ".subscription.lock"
      : slot === "exhaustion"
        ? ".subscription-exhaustion.lock"
        : typeof slot === "number"
          ? `.subscription-slot-${slot}.lock`
          : `.subscription-${slot}.lock`;
  store.prepare(true);
  if (!store.checkPrivateFile(store.path + suffix))
    await withDatabaseLock(
      store,
      // End in .lock so credential stores reserve this inode and its SQLite
      // sidecars against login/logout replacement, including during publication.
      `${store.path + suffix}.bootstrap.lock`,
      () => initializeSubscriptionStorage(store, store.path + suffix, initialize),
      options,
    );
  return withDatabaseLock(store, store.path + suffix, fn, options, true);
}
/** Publish fully committed storage without ever replacing an existing coordinator.
 * Crashes before publication leave no ambiguous file at the authoritative path. */
function initializeSubscriptionStorage(
  store: CodexCredentialStore,
  path: string,
  initialize?: (db: Database) => void,
): void {
  try {
    store.prepare(true);
    if (store.checkPrivateFile(path)) return;
    for (const suffix of ["-journal", "-wal", "-shm"])
      if (store.checkPrivateFile(path + suffix))
        throw new Error("Invalid subscription coordinator sidecar without storage");
    const temporary = `${path}.init-${randomUUID()}`;
    const fd = openSync(
      temporary,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const db = new Database(temporary, { readwrite: true, create: false });
      try {
        db.exec(
          "PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE revu_auth_lock (id INTEGER PRIMARY KEY)",
        );
        initialize?.(db);
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      fsyncSync(fd);
      try {
        // The stable native bootstrap lock serializes the absence check and rename.
        // A published database always has one link, even if this process dies here.
        renameSync(temporary, path);
      } catch {
        throw new Error("Cannot publish private subscription coordinator; check storage access");
      }
    } finally {
      closeSync(fd);
      removeTemporary(temporary);
    }
    const directory = openSync(
      dirname(path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    );
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch {
    // Initialization can fail in open/fsync/SQLite/cleanup with an auth-derived
    // pathname. Never retain those raw errors or causes in admission output.
    throw new Error("Cannot initialize private subscription coordinator; check storage access");
  }
}

function removeTemporary(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function withDatabaseLock<T>(
  store: CodexCredentialStore,
  path: string,
  fn: (db: Database, ownership: object) => T | Promise<T>,
  options: CodexLockOptions,
  strictInitialization = false,
): Promise<T> {
  const timeout = options.timeoutMs ?? 60_000;
  if (!Number.isFinite(timeout) || timeout < 0)
    throw new Error("Codex auth lock timeout must be finite and nonnegative");
  if (options.signal?.aborted) throw aborted();
  const deadline = performance.now() + timeout;
  store.prepare(false);
  let waited = false;
  while (locallyOwned(store, path)) {
    if (options.signal?.aborted) throw aborted();
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw timedOut();
    waited = true;
    await wait(Math.min(25, remaining), options.signal);
  }
  if (options.signal?.aborted) throw aborted();
  if (waited && performance.now() >= deadline) throw timedOut();
  localOwners.add(path);
  try {
    return await acquireNative(store, path, fn, options, deadline, waited, strictInitialization);
  } finally {
    localOwners.delete(path);
  }
}
async function acquireNative<T>(
  store: CodexCredentialStore,
  path: string,
  fn: (db: Database, ownership: object) => T | Promise<T>,
  options: CodexLockOptions,
  deadline: number,
  previouslyWaited: boolean,
  strictInitialization: boolean,
): Promise<T> {
  let waited = previouslyWaited;
  store.prepare(true);
  const check = () => {
    store.prepare(false);
    for (const suffix of ["", "-journal", "-wal", "-shm"]) store.checkPrivateFile(path + suffix);
    checkJournal(store, path);
  };
  check();
  // SQLite cannot set creation permissions: exclusively create the empty file ourselves.
  if (!store.checkPrivateFile(path)) {
    if (strictInitialization) throw new Error("Missing subscription coordinator during acquisition");
    let fd: number | undefined;
    try {
      fd = openSync(
        path,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      fsyncSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST")
        throw new Error("Cannot create private Codex auth lock; check storage access");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const directory = openSync(
      dirname(path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    );
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
  check();
  const initial = store.checkPrivateFile(path);
  if (!initial || initial.size > 65_536 || (strictInitialization && initial.size === 0))
    throw new Error("Invalid Codex auth lock database; use a dedicated private auth path");
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const opened = fstatSync(fd);
  const identity = `${opened.dev}:${opened.ino}`;
  localInodes.add(identity);
  let db: Database | undefined;
  let held = false;
  let acquired = false;
  const ownership = Object.freeze({});
  try {
    if (opened.dev !== initial.dev || opened.ino !== initial.ino)
      throw new Error("Codex auth lock changed during access; retry with stable private storage");
    try {
      db = new Database(path, { readwrite: true, create: false });
    } catch {
      throw new Error(
        "Invalid or inaccessible Codex auth lock database; choose a dedicated private auth path",
      );
    }
    let configured = false;
    while (true) {
      if (options.signal?.aborted) throw aborted();
      if ((waited || options.timeoutMs !== 0) && performance.now() >= deadline) throw timedOut();
      waited = true;
      check();
      const current = store.checkPrivateFile(path);
      if (!current || current.dev !== opened.dev || current.ino !== opened.ino)
        throw new Error("Codex auth lock replaced during acquisition; retry with stable private storage");
      if (!configured) {
        try {
          db.exec("PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL");
          configured = true;
        } catch (error) {
          // A valid DELETE-mode database can be excluded by a peer at startup.
          // Retry only SQLite contention (primary BUSY/LOCKED, including extended
          // variants) within the deadline; all other startup errors stay sanitized.
          if (!busy(error))
            throw new Error(
              "Invalid or inaccessible Codex auth lock database; choose a dedicated private auth path",
            );
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw timedOut();
          await wait(Math.min(25, remaining), options.signal);
          continue;
        }
      }
      try {
        const mode = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
        if (mode.journal_mode !== "delete") throw new Error("unsupported journal mode");
        db.exec("BEGIN IMMEDIATE");
        held = true;
        // Subscription storage is fully initialized before publication; never repair it here.
        if (!strictInitialization)
          db.exec("CREATE TABLE IF NOT EXISTS revu_auth_lock (id INTEGER PRIMARY KEY)");
        check();
        break;
      } catch (error) {
        if (held || !busy(error))
          throw new Error(
            "Invalid or corrupt Codex auth lock database; choose a dedicated private auth path (do not delete an active lock)",
          );
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw timedOut();
        await wait(Math.min(25, remaining), options.signal);
      }
    }
    if (options.signal?.aborted) throw aborted();
    if (options.timeoutMs !== 0 && performance.now() >= deadline) throw timedOut();
    acquired = true;
    // Deliberately no abort race: drain callback/worker termination before unlocking.
    return await fn(db, ownership);
  } finally {
    owners.delete(ownership);
    try {
      await release(db, held, acquired, fd);
    } finally {
      localInodes.delete(identity);
    }
  }
}
