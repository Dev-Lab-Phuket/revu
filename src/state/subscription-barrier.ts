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
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { CodexCredentialStore } from "../runner/codex-credentials.ts";

const invalid = () => new Error("Invalid subscription refusal barrier; use stable private auth storage");
function barrierPath(store: CodexCredentialStore, slot: number): string {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 32) throw invalid();
  // Reserved credential namespace, separate from every SQLite lock/journal inode.
  return `${store.path}.subscription-slot-${slot}-barrier.lock`;
}
/** Readers open only immutable snapshots, never the native lease's SQLite inode. */
export function readSubscriptionBarrier(store: CodexCredentialStore, slot: number): number | null {
  store.prepare(false);
  const path = barrierPath(store, slot);
  const stat = store.checkPrivateFile(path);
  if (!stat) return null;
  if (stat.size > 256 || stat.size === 0) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw invalid();
    const buffer = Buffer.alloc(257);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size !== stat.size) throw invalid();
    const value = JSON.parse(buffer.subarray(0, size).toString("utf8"));
    if (value?.version !== 1 || Object.keys(value).sort().join(",") !== "resetsAt,version") throw invalid();
    if (value.resetsAt === null) return null;
    if (
      !Number.isSafeInteger(value.resetsAt) ||
      value.resetsAt < 0 ||
      !Number.isFinite(new Date(value.resetsAt).getTime())
    )
      throw invalid();
    return value.resetsAt;
  } finally {
    closeSync(fd);
  }
}
/** Writer MUST own the corresponding native request slot. Publish synchronously
 * before yielding to any independent SQLite publication. File+directory fsync
 * makes refusal survive process death, even if the lease COMMIT later rolls back.
 * Retirement is another atomic snapshot, only after the gate durably covers it. */
export function writeSubscriptionBarrier(
  store: CodexCredentialStore,
  slot: number,
  resetsAt: number | null,
): void {
  if (
    resetsAt !== null &&
    (!Number.isSafeInteger(resetsAt) || resetsAt < 0 || !Number.isFinite(new Date(resetsAt).getTime()))
  )
    throw invalid();
  store.prepare(true);
  const path = barrierPath(store, slot);
  store.checkPrivateFile(path);
  const temporary = `${path}.init-${randomUUID()}.lock`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify({ version: 1, resetsAt }));
    fsyncSync(fd);
    store.checkPrivateFile(path);
    renameSync(temporary, path);
    const directory = openSync(
      dirname(path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    );
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    closeSync(fd);
    removeTemporary(temporary);
  }
}
function removeTemporary(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw invalid();
  }
}
