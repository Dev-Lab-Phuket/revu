import type { Dirent } from "node:fs";
import { lstat, readdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MIN_AGE_MS = 24 * 60 * 60 * 1000;
const prefixes = ["revu-pr-", "revu-worktree-"];

type CandidateReader = (parent: string) => Promise<Dirent[]>;
type PathStat = (path: string) => Promise<{
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  mtimeMs: number;
  dev: number;
  ino: number;
}>;
type DirectoryRemover = (path: string) => ReturnType<typeof rmdir>;

const defaultRead: CandidateReader = (path) => readdir(path, { withFileTypes: true });
const defaultStat: PathStat = (path) => lstat(path);

export interface PruneDeps {
  parent?: string;
  now?: () => number;
  readdir?: CandidateReader;
  lstat?: PathStat;
  rmdir?: DirectoryRemover;
  stdout?: (text: string) => void;
}

export interface PruneResult {
  removed: string[];
  dryRun: string[];
  skipped: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; reason: string }>;
}

export async function worktreeCandidates(
  parent: string,
  read: CandidateReader = defaultRead,
): Promise<string[]> {
  const entries = await read(parent);
  return entries
    .filter((entry) => entry.isDirectory() && prefixes.some((prefix) => entry.name.startsWith(prefix)))
    .map((entry) => join(parent, entry.name))
    .sort();
}

export async function runPrune({
  parent = tmpdir(),
  now = Date.now,
  readdir: read = defaultRead,
  lstat: stat = defaultStat,
  rmdir: remove = rmdir,
  stdout = console.log,
  ...options
}: PruneDeps & { dryRun?: boolean } = {}): Promise<PruneResult> {
  const result: PruneResult = { removed: [], dryRun: [], skipped: [], failed: [] };
  for (const path of await worktreeCandidates(parent, read)) {
    let before: Awaited<ReturnType<PathStat>>;
    try {
      before = await stat(path);
      if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("not a directory");
    } catch {
      result.skipped.push({ path, reason: "unavailable" });
      continue;
    }
    if (now() - before.mtimeMs < MIN_AGE_MS) {
      result.skipped.push({ path, reason: "under 24h" });
      continue;
    }
    let current: Awaited<ReturnType<PathStat>>;
    try {
      if ((await read(path)).length > 0) {
        result.skipped.push({ path, reason: "not empty" });
        continue;
      }
      current = await stat(path);
      if (!current.isDirectory() || current.isSymbolicLink()) throw new Error("not a directory");
    } catch {
      result.skipped.push({ path, reason: "unavailable" });
      continue;
    }
    if (current.dev !== before.dev || current.ino !== before.ino || current.mtimeMs !== before.mtimeMs) {
      result.skipped.push({ path, reason: "changed during inspection" });
      continue;
    }
    if (now() - current.mtimeMs < MIN_AGE_MS) {
      result.skipped.push({ path, reason: "under 24h" });
      continue;
    }
    if (options.dryRun) {
      result.dryRun.push(path);
      continue;
    }
    try {
      await remove(path);
      result.removed.push(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") result.skipped.push({ path, reason: "became active" });
      else if (code === "ENOENT") result.skipped.push({ path, reason: "already gone" });
      else result.failed.push({ path, reason: message(error) });
    }
  }
  for (const path of result.dryRun) stdout(`would remove ${path}`);
  for (const path of result.removed) stdout(`removed ${path}`);
  for (const { path, reason } of result.skipped) stdout(`skipped ${path}: ${reason}`);
  for (const { path, reason } of result.failed) stdout(`failed ${path}: ${reason}`);
  if (!result.dryRun.length && !result.removed.length && !result.skipped.length && !result.failed.length)
    stdout("no stale worktrees");
  return result;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
