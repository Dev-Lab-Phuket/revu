import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sanitizedGitEnv } from "../child-env.ts";
import type { ContextProvider } from "../context/provider.ts";
import type { DiffHunk, RecordedInputEntry, RecordedInputSnapshot, ReviewInput } from "../types.ts";
import type { ReviewChunk } from "./chunk.ts";
import type { BaseTreeReader, PreparedChange } from "./docs-drift.ts";
import { type ReviewedSource, type ReviewedSources, validatesReviewedSource } from "./reviewed-source.ts";

const LIMIT = 4_000;
export const REVIEWED_SOURCE_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_LIMIT = 4_000_000;
const CALLER_TOTAL_LIMIT = 40;
const CALLER_PER_EXPORT_LIMIT = 10;
const GIT_BLOB_KILL_GRACE_MS = 50;

interface GitBlobTimer {
  unref?: () => void;
}

interface GitBlobReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
}

interface GitBlobRuntime {
  spawn?: typeof Bun.spawn;
  now?: () => number;
  timers?: {
    setTimeout(handler: () => void, ms: number): GitBlobTimer;
    clearTimeout(timer: GitBlobTimer): void;
  };
}

export interface PreparedReviewInput extends ReviewInput {
  cleanup(): Promise<void>;
  prepared_changes?: PreparedChange[];
  base_tree_reader?: BaseTreeReader;
  /** Trusted reviewed post-image blob ids; null when identity cannot be established. */
  head_blobs?: Map<string, string> | null;
}

export interface HeadWorktree {
  head: string;
  cwd: string;
  cleanup(): Promise<void>;
}

/** Materializes exact committed HEAD using the guarded temporary-worktree lifecycle. */
export async function prepareHeadWorktree(repo: string): Promise<HeadWorktree> {
  await ensureRepo(repo);
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]);
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  const cwd = join(root, basename(repo) || "repo");
  let ok = false;
  try {
    await git(repo, ["worktree", "add", "--detach", cwd, head]);
    ok = true;
    return { head, cwd, cleanup: () => cleanupWorktree(repo, cwd, root) };
  } finally {
    if (!ok) await cleanupAfterFailure(repo, cwd, root);
  }
}

export async function prepareBranchInput(repo: string, baseRef?: string): Promise<PreparedReviewInput> {
  await ensureRepo(repo);
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]);
  const base = await resolveBase(repo, baseRef);
  const baseSha = await mergeBase(repo, base, head);
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  const cwd = join(root, basename(repo) || "repo");
  let ok = false;
  try {
    await git(repo, ["worktree", "add", "--detach", cwd, head]);
    const diff = await git(cwd, ["diff", "--no-ext-diff", "--find-renames", baseSha, head]);
    const changed = await changedFiles(cwd, [baseSha, head]);
    const prepared = await preparedChanges(cwd, [baseSha, head]);
    ok = true;
    return withCleanup(
      {
        repo,
        cwd,
        mode: "branch",
        base_sha: baseSha,
        head_sha: head,
        hunks: parseUnifiedDiff(diff),
        changed_files: changed,
      },
      root,
      repo,
      prepared,
      baseTreeReader(cwd, baseSha),
      await currentTreeBlobs(cwd, head, new Set(changed)),
    );
  } finally {
    if (!ok) await cleanupAfterFailure(repo, cwd, root);
  }
}

export async function prepareStagedInput(repo: string): Promise<PreparedReviewInput> {
  await ensureRepo(repo);
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]);
  const diff = await git(
    repo,
    ["diff", "--no-ext-diff", "--cached", "--binary", "--find-renames"],
    undefined,
    false,
  );
  if (diff.trim().length === 0) throw new Error("no staged changes");
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  const cwd = join(root, basename(repo) || "repo");
  let ok = false;
  try {
    await git(repo, ["worktree", "add", "--detach", cwd, head]);
    await git(cwd, ["apply", "--index", "--binary"], diff);
    const changed = await changedFiles(cwd, ["--cached"]);
    const prepared = await preparedChanges(cwd, ["--cached"]);
    ok = true;
    return withCleanup(
      {
        repo,
        cwd,
        mode: "staged",
        base_sha: head,
        head_sha: head,
        hunks: parseUnifiedDiff(diff),
        changed_files: changed,
      },
      root,
      repo,
      prepared,
      baseTreeReader(cwd, head),
      await indexTreeBlobs(cwd, new Set(changed)),
    );
  } finally {
    if (!ok) await cleanupAfterFailure(repo, cwd, root);
  }
}

export async function prepareCommitInput(repo: string, ref: string): Promise<PreparedReviewInput> {
  await ensureRepo(repo);
  const head = await git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  const parent = await git(repo, ["rev-list", "--parents", "-n", "1", head]);
  const parts = parent.split(/\s+/).filter(Boolean);
  const baseSha = parts[1] ?? "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  const cwd = join(root, basename(repo) || "repo");
  let ok = false;
  try {
    await git(repo, ["worktree", "add", "--detach", cwd, head]);
    const diff = await git(cwd, ["diff", "--no-ext-diff", "--find-renames", baseSha, head]);
    const changed = await changedFiles(cwd, [baseSha, head]);
    const prepared = await preparedChanges(cwd, [baseSha, head]);
    ok = true;
    return withCleanup(
      {
        repo,
        cwd,
        mode: "branch",
        base_sha: baseSha,
        head_sha: head,
        hunks: parseUnifiedDiff(diff),
        changed_files: changed,
      },
      root,
      repo,
      prepared,
      baseTreeReader(cwd, baseSha),
      await currentTreeBlobs(cwd, head, new Set(changed)),
    );
  } finally {
    if (!ok) await cleanupAfterFailure(repo, cwd, root);
  }
}

export async function prepareAllChangesInput(repo: string): Promise<PreparedReviewInput> {
  await ensureRepo(repo);
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]);
  const diff = await git(
    repo,
    ["diff", "--no-ext-diff", "--binary", "--find-renames", "HEAD"],
    undefined,
    false,
  );
  if (diff.trim().length === 0) throw new Error("no tracked changes");
  const root = await mkdtemp(join(tmpdir(), "revu-worktree-"));
  const cwd = join(root, basename(repo) || "repo");
  let ok = false;
  try {
    await git(repo, ["worktree", "add", "--detach", cwd, head]);
    await git(cwd, ["apply", "--index", "--binary"], diff);
    const changed = await changedFiles(cwd, ["--cached"]);
    const prepared = await preparedChanges(cwd, ["--cached"]);
    ok = true;
    return withCleanup(
      {
        repo,
        cwd,
        mode: "staged",
        base_sha: head,
        head_sha: head,
        hunks: parseUnifiedDiff(diff),
        changed_files: changed,
      },
      root,
      repo,
      prepared,
      baseTreeReader(cwd, head),
      await indexTreeBlobs(cwd, new Set(changed)),
    );
  } finally {
    if (!ok) await cleanupAfterFailure(repo, cwd, root);
  }
}

export type RecordedSnapshotCapture =
  | { status: "ok"; snapshot: RecordedInputSnapshot }
  | { status: "unavailable"; reason: "unsupported" | "unsafe" | "too_large" | "capture_failed" };

export async function captureRecordedSnapshot(
  input: PreparedReviewInput,
  signal?: AbortSignal,
): Promise<RecordedSnapshotCapture> {
  throwIfAborted(signal);
  if (input.mode !== "staged") return { status: "unavailable", reason: "unsupported" };
  try {
    const patch = await git(
      input.cwd,
      ["diff", "--no-ext-diff", "--cached", "--binary", "--find-renames"],
      undefined,
      false,
    );
    throwIfAborted(signal);
    if (!patch) return { status: "unavailable", reason: "capture_failed" };
    const changed = await changedFiles(input.cwd, ["--cached"]);
    throwIfAborted(signal);
    return { status: "ok", snapshot: await recordedSnapshot(input.cwd, patch, changed, signal) };
  } catch (error) {
    throwIfAborted(signal);
    return { status: "unavailable", reason: snapshotUnavailableReason(error) };
  }
}

function snapshotUnavailableReason(error: unknown): "unsafe" | "too_large" | "capture_failed" {
  const detail = error instanceof Error ? error.message : "";
  if (detail.includes("snapshot exceeds size limit")) return "too_large";
  if (
    detail.includes("unsafe snapshot path") ||
    detail.includes("symlink snapshot entry") ||
    detail.includes("gitlink snapshot entry")
  )
    return "unsafe";
  return "capture_failed";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
}

export async function materializeRecordedInput(
  canonicalCheckoutPath: string,
  input: ReviewInput,
  signal?: AbortSignal,
): Promise<PreparedReviewInput> {
  const checkout = await realpath(canonicalCheckoutPath);
  if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
  if (input.mode !== "staged") return materializeCommitInput(checkout, input, signal);
  const snapshot = input.source_snapshot;
  if (!snapshot) throw new Error("rerun input unavailable: immutable snapshot missing");
  validateSnapshot(snapshot);
  const root = await mkdtemp(join(tmpdir(), "revu-rerun-"));
  const cwd = join(root, basename(checkout) || "repo");
  let ok = false;
  try {
    await git(checkout, ["worktree", "add", "--detach", cwd, input.base_sha]);
    if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
    const base = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
    if (base.toLowerCase() !== input.base_sha.toLowerCase())
      throw new Error(`rerun checkout base mismatch: expected ${input.base_sha}, got ${base}`);
    await git(cwd, ["apply", "--index", "--binary"], snapshot.patch);
    if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
    await verifySnapshot(cwd, snapshot);
    if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
    ok = true;
    return withCleanup({ ...input, cwd }, root, checkout);
  } finally {
    if (!ok) await cleanupAfterFailure(checkout, cwd, root);
  }
}

async function materializeCommitInput(
  repo: string,
  input: ReviewInput,
  signal?: AbortSignal,
): Promise<PreparedReviewInput> {
  const root = await mkdtemp(join(tmpdir(), "revu-rerun-"));
  const cwd = join(root, basename(repo) || "repo");
  let ok = false;
  try {
    await git(repo, ["worktree", "add", "--detach", cwd, input.head_sha]);
    if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
    const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
    if (head.toLowerCase() !== input.head_sha.toLowerCase())
      throw new Error(`rerun checkout HEAD mismatch: expected ${input.head_sha}, got ${head}`);
    if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
    ok = true;
    return withCleanup({ ...input, cwd }, root, repo);
  } finally {
    if (!ok) await cleanupAfterFailure(repo, cwd, root);
  }
}

async function recordedSnapshot(
  cwd: string,
  patch: string,
  changed: string[],
  signal?: AbortSignal,
): Promise<RecordedInputSnapshot> {
  const entries: RecordedInputEntry[] = [];
  throwIfAborted(signal);
  for (const path of changed) {
    assertSnapshotPath(path);
    const entry = await git(cwd, ["ls-files", "-s", "-z", "--", path], undefined, false);
    throwIfAborted(signal);
    if (!entry) {
      entries.push({ path, deleted: true });
      continue;
    }
    const match = /^(\d+) ([0-9a-f]{40,64}) \d\t([^\0]+)\0$/.exec(entry);
    const mode = match?.[1];
    const oid = match?.[2];
    if (!match || !mode || !oid || match[3] !== path) throw new Error(`invalid snapshot entry: ${path}`);
    if (mode === "120000") throw new Error(`symlink snapshot entry rejected: ${path}`);
    if (mode === "160000") throw new Error(`gitlink snapshot entry rejected: ${path}`);
    entries.push({ path, mode, oid, deleted: false });
  }
  const snapshot = { version: 1 as const, patch, entries, digest: "" };
  throwIfAborted(signal);
  if (snapshotBytes(snapshot) > SNAPSHOT_LIMIT) throw new Error("recorded input snapshot exceeds size limit");
  return { ...snapshot, digest: snapshotDigest(snapshot) };
}

function validateSnapshot(snapshot: RecordedInputSnapshot): void {
  if (snapshot.version !== 1 || !snapshot.patch || snapshotBytes(snapshot) > SNAPSHOT_LIMIT)
    throw new Error("rerun input unavailable: invalid snapshot");
  for (const entry of snapshot.entries) {
    assertSnapshotPath(entry.path);
    if (
      entry.deleted
        ? entry.mode || entry.oid
        : !/^(100644|100755)$/.test(entry.mode ?? "") || !/^[0-9a-f]{40,64}$/.test(entry.oid ?? "")
    )
      throw new Error("rerun input unavailable: invalid snapshot entry");
  }
  if (snapshot.digest !== snapshotDigest(snapshot))
    throw new Error("rerun input unavailable: snapshot digest mismatch");
}

async function verifySnapshot(cwd: string, snapshot: RecordedInputSnapshot): Promise<void> {
  const changed = await changedFiles(cwd, ["--cached"]);
  const expected = snapshot.entries.map((entry) => entry.path).sort();
  if (changed.length !== expected.length || changed.some((path, index) => path !== expected[index]))
    throw new Error("rerun snapshot changed-file mismatch");
  for (const entry of snapshot.entries) {
    const actual = await git(cwd, ["ls-files", "-s", "-z", "--", entry.path], undefined, false);
    if (entry.deleted) {
      if (actual) throw new Error(`rerun snapshot deletion mismatch: ${entry.path}`);
      continue;
    }
    const match = /^(\d+) ([0-9a-f]{40,64}) \d\t([^\0]+)\0$/.exec(actual);
    if (!match || match[1] !== entry.mode || match[2] !== entry.oid || match[3] !== entry.path)
      throw new Error(`rerun snapshot content mismatch: ${entry.path}`);
  }
}

function assertSnapshotPath(path: string): void {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes(String.fromCharCode(92)) ||
    path.split("/").some((part) => part === ".." || !part)
  )
    throw new Error(`unsafe snapshot path: ${path}`);
}

function snapshotDigest(snapshot: Omit<RecordedInputSnapshot, "digest">): string {
  return createHash("sha256")
    .update(JSON.stringify(snapshotPayload(snapshot)))
    .digest("hex");
}

function snapshotBytes(snapshot: Omit<RecordedInputSnapshot, "digest">): number {
  return new TextEncoder().encode(JSON.stringify(snapshotPayload(snapshot))).byteLength;
}

function snapshotPayload({
  version,
  patch,
  entries,
}: Pick<RecordedInputSnapshot, "version" | "patch" | "entries">): Omit<RecordedInputSnapshot, "digest"> {
  return { version, patch, entries };
}

function withCleanup(
  input: ReviewInput,
  root: string,
  repoPath = input.repo,
  prepared_changes: PreparedChange[] = [],
  base_tree_reader: BaseTreeReader = { read: async () => undefined },
  head_blobs: Map<string, string> | null = null,
): PreparedReviewInput {
  return {
    ...input,
    prepared_changes,
    base_tree_reader,
    head_blobs,
    cleanup: () => cleanupWorktree(repoPath, input.cwd, root),
  };
}

async function currentTreeBlobs(
  cwd: string,
  commit: string,
  paths: ReadonlySet<string>,
): Promise<Map<string, string> | null> {
  try {
    const tree = await resolveGitCommitTree(cwd, commit);
    return tree ? await listGitTreeBlobs(cwd, tree, paths) : null;
  } catch {
    return null;
  }
}

async function indexTreeBlobs(cwd: string, paths: ReadonlySet<string>): Promise<Map<string, string> | null> {
  try {
    return await listGitTreeBlobs(cwd, await git(cwd, ["write-tree"]), paths);
  } catch {
    return null;
  }
}

export async function cleanupWorktree(repo: string, cwd: string, root: string): Promise<void> {
  const resolvedRoot = await realpath(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    console.error(`worktree cleanup skipped: ${bounded(message(error))}`);
    return undefined;
  });
  if (!resolvedRoot) return;
  const [resolvedTmp, resolvedRepo, resolvedProcessCwd] = await Promise.all([
    realpath(tmpdir()),
    realpath(repo),
    realpath(process.cwd()),
  ]).catch((error: unknown) => {
    console.error(`worktree cleanup skipped: ${bounded(message(error))}`);
    return [] as string[];
  });
  if (!resolvedTmp || !resolvedRepo || !resolvedProcessCwd) return;
  const resolvedCwd = await realpath(cwd).catch(() => {
    const rel = relative(resolve(root), resolve(cwd));
    return rel && !rel.startsWith("..") && !isAbsolute(rel) ? resolve(resolvedRoot, rel) : undefined;
  });
  if (
    !resolvedCwd ||
    !isRemovableWorktreeRoot({
      root: resolvedRoot,
      cwd: resolvedCwd,
      repo: resolvedRepo,
      processCwd: resolvedProcessCwd,
      tmp: resolvedTmp,
    })
  ) {
    console.error("worktree cleanup skipped: unsafe path");
    return;
  }
  await git(repo, ["worktree", "remove", "--force", cwd]).catch(() => undefined);
  await rm(resolvedRoot, { recursive: true, force: true });
  const worktrees = await git(repo, ["worktree", "list", "--porcelain"]);
  if (worktrees?.includes(`worktree ${cwd}\n`)) {
    await git(repo, ["worktree", "remove", "--force", cwd]);
    if ((await git(repo, ["worktree", "list", "--porcelain"])).includes(`worktree ${cwd}\n`))
      throw new Error(`worktree cleanup left registration: ${cwd}`);
  }
}
export async function cleanupAfterFailure(repo: string, cwd: string, root: string): Promise<void> {
  try {
    await cleanupWorktree(repo, cwd, root);
  } catch (error) {
    console.error(`worktree cleanup failed: ${message(error)}`);
  }
}

async function ensureRepo(repo: string): Promise<void> {
  await git(repo, ["rev-parse", "--show-toplevel"]);
  await git(repo, ["rev-parse", "--verify", "HEAD"]);
}

export async function resolveBase(repo: string, explicit?: string): Promise<string> {
  if (explicit) {
    await git(repo, ["rev-parse", "--verify", "--end-of-options", explicit]);
    return explicit;
  }
  const symbolic = await git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(
    () => "",
  );
  if (symbolic) return symbolic;
  for (const ref of ["origin/main", "origin/master", "main", "master"]) {
    if (
      await git(repo, ["rev-parse", "--verify", ref]).then(
        () => true,
        () => false,
      )
    )
      return ref;
  }
  throw new Error("could not resolve base ref; pass an explicit base");
}

export async function changedFiles(repo: string, range: string[]): Promise<string[]> {
  const changes = await preparedChanges(repo, range);
  const paths = changes.flatMap((change) =>
    change.status === "copied" ? [change.newPath] : [change.oldPath, change.newPath],
  );
  return [
    ...new Set(
      paths
        .filter((path): path is string => !!path)
        .map(normalizePath)
        .filter(safeSourcePath),
    ),
  ].sort();
}

export async function preparedChanges(repo: string, range: string[]): Promise<PreparedChange[]> {
  const out = await git(
    repo,
    ["diff", "--no-ext-diff", "--name-status", "-z", "--find-renames", "--find-copies-harder", ...range],
    undefined,
    false,
  );
  const parts = out.split("\0").filter(Boolean);
  const changes: PreparedChange[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i] ?? "";
    const code = raw[0];
    const oldPath = parts[++i];
    const renamed = code === "R" || code === "C";
    const newPath = renamed ? parts[++i] : oldPath;
    const status =
      code === "A"
        ? "added"
        : code === "D"
          ? "deleted"
          : code === "R"
            ? "renamed"
            : code === "C"
              ? "copied"
              : "modified";
    if (!oldPath || !newPath) continue;
    changes.push(
      status === "renamed" || status === "copied"
        ? { status, oldPath, newPath }
        : status === "deleted"
          ? { status, oldPath }
          : { status, newPath },
    );
  }
  return changes;
}

export async function mergeBase(repo: string, base: string, head: string): Promise<string> {
  return git(repo, ["merge-base", base, head]).catch((error) => {
    throw new Error(
      `could not find merge-base for ${base} and ${head}; histories may be unrelated: ${message(error)}`,
    );
  });
}

export function parseUnifiedDiff(diff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let file = "";
  let lines: string[] = [];
  let newStart = 0;
  let newLines = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let newLine = 0;
  let added: number[] = [];
  const flush = () => {
    if (file && lines.length > 0) {
      hunks.push({
        file,
        text: lines.join("\n"),
        new_start: newStart,
        new_lines: newLines,
        added_lines: added,
      });
    }
    lines = [];
  };
  for (const line of diff.split(/\r?\n/)) {
    if (lines.length > 0) {
      lines.push(line);
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) {
        added.push(newLine);
        newLine += 1;
        newRemaining -= 1;
      } else if (line.startsWith("-")) {
        oldRemaining -= 1;
      } else {
        oldRemaining -= 1;
        newRemaining -= 1;
        newLine += 1;
      }
      if (oldRemaining <= 0 && newRemaining <= 0) flush();
      continue;
    }
    if (line.startsWith("diff --git ")) {
      file = parseDiffFile(line) ?? "";
      continue;
    }
    if (line.startsWith("+++ ")) {
      file = parseFileMarker(line.slice(4)) ?? file;
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    if (!file) throw new Error("unparseable diff hunk file header");
    newStart = Number(m[3]);
    newLines = m[4] === undefined ? 1 : Number(m[4]);
    oldRemaining = m[2] === undefined ? 1 : Number(m[2]);
    newRemaining = newLines;
    newLine = newStart;
    added = [];
    lines = [line];
    if (oldRemaining === 0 && newRemaining === 0) flush();
  }
  flush();
  return hunks;
}

function parseDiffFile(line: string): string | undefined {
  const match = /^diff --git (?:"a\/(.*)"|a\/([^\t]+)) (?:"b\/(.*)"|b\/(.+))$/.exec(line);
  return match ? normalizePath(unquote(match[3] ?? match[4] ?? match[1] ?? match[2] ?? "")) : undefined;
}

function parseFileMarker(marker: string): string | undefined {
  if (marker === "/dev/null") return undefined;
  const path = marker.split("\t", 1)[0] ?? "";
  if (!path.startsWith("b/")) throw new Error(`unparseable diff file header: ${marker}`);
  return normalizePath(unquote(path.slice(2)));
}

function unquote(value: string): string {
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/\\"/g, '"') : value;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

export async function loadReviewedSources(
  input: Pick<ReviewInput, "cwd" | "hunks">,
  signal?: AbortSignal,
): Promise<ReviewedSources> {
  throwIfAborted(signal);
  const added = new Map<string, Set<number>>();
  for (const hunk of input.hunks) {
    const lines = added.get(hunk.file) ?? new Set<number>();
    for (const line of hunk.added_lines) lines.add(line);
    added.set(hunk.file, lines);
  }
  const candidates = [...added]
    .filter(([, lines]) => lines.size > 400)
    .map(([path]) => path)
    .sort();
  if (candidates.length === 0) {
    throwIfAborted(signal);
    return new Map();
  }

  const sources = new Map<string, ReviewedSource>();
  for (const path of candidates) {
    throwIfAborted(signal);
    if (!safeSourcePath(path)) {
      sources.set(path, { status: "unsafe" });
      continue;
    }
    try {
      const root = await realpath(input.cwd);
      throwIfAborted(signal);
      const target = resolve(root, path);
      if (!isInside(root, target)) {
        sources.set(path, { status: "unsafe" });
        continue;
      }
      const resolved = await reviewedSourcePath(root, path);
      throwIfAborted(signal);
      if (!resolved) {
        sources.set(path, { status: "unsafe" });
        continue;
      }
      const info = await lstat(resolved);
      throwIfAborted(signal);
      if (!info.isFile() || info.isSymbolicLink()) {
        sources.set(path, { status: "unsafe" });
        continue;
      }
      if (info.size > REVIEWED_SOURCE_BYTES) {
        sources.set(path, { status: "oversized" });
        continue;
      }
      throwIfAborted(signal);
      const bytes = await readFile(resolved, { signal });
      throwIfAborted(signal);
      if (bytes.byteLength > REVIEWED_SOURCE_BYTES) {
        sources.set(path, { status: "oversized" });
        continue;
      }
      const text = bytes.toString("utf8");
      if (
        !validatesReviewedSource(
          text,
          input.hunks.filter((hunk) => hunk.file === path),
        )
      ) {
        sources.set(path, { status: "snapshot-mismatch" });
        continue;
      }
      sources.set(path, { status: "ok", text });
    } catch (error) {
      throwIfAborted(signal);
      sources.set(path, { status: "snapshot-unavailable" });
    }
  }
  throwIfAborted(signal);
  return sources;
}

/** Candidate references only; lexical search cannot prove a call edge. */
export async function enrichCallerContext(
  input: Pick<ReviewInput, "cwd"> | ReviewInput,
  chunks: ReviewChunk[],
  signal?: AbortSignal,
  options?: { provider?: ContextProvider; enabled?: boolean },
): Promise<ReviewChunk[]> {
  if (options?.enabled && options.provider?.callerEvidence && "hunks" in input)
    return enrichCallerEvidence(input, chunks, options.provider, signal);
  const targets = chunks.filter((chunk) => chunk.work?.kind === "file-level");
  if (!targets.length) return chunks;
  throwIfAborted(signal);
  let files: string[];
  try {
    files = (await git(input.cwd, ["ls-files", "-z"], undefined, false, 10_000))
      .split("\0")
      .filter(safeSourcePath)
      .sort();
  } catch (error) {
    throwIfAborted(signal);
    return callerUnavailable(chunks);
  }
  let root: string;
  try {
    root = await realpath(input.cwd);
  } catch (error) {
    throwIfAborted(signal);
    return callerUnavailable(chunks);
  }
  const sources = new Map<string, Promise<string[] | undefined>>();
  const sourceFor = (file: string): Promise<string[] | undefined> => {
    let source = sources.get(file);
    if (!source) {
      source = (async () => {
        try {
          const path = await reviewedSourcePath(root, file);
          if (!path) return undefined;
          const info = await lstat(path);
          if (!info.isFile() || info.isSymbolicLink() || info.size > REVIEWED_SOURCE_BYTES) return undefined;
          const bytes = await readFile(path, { signal });
          if (bytes.byteLength > REVIEWED_SOURCE_BYTES || bytes.includes(0)) return undefined;
          return bytes.toString("utf8").split(/\r?\n/);
        } catch (error) {
          throwIfAborted(signal);
          return undefined;
        }
      })();
      sources.set(file, source);
    }
    return source;
  };
  return Promise.all(
    chunks.map(async (chunk) => {
      if (chunk.work?.kind !== "file-level") return chunk;
      const work = chunk.work;
      const all: { export_name: string; file: string; line: number; text: string }[] = [];
      let partial = false;
      for (const file of files) {
        if (file === work.file) continue;
        throwIfAborted(signal);
        const lines = await sourceFor(file);
        throwIfAborted(signal);
        if (!lines) {
          partial = true;
          continue;
        }
        for (const item of work.exports) {
          const expression = new RegExp(
            `(?<![A-Za-z0-9_$])${item.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_$])`,
          );
          const found = lines.flatMap((line, index) =>
            expression.test(line)
              ? [{ export_name: item.name, file, line: index + 1, text: bounded(`candidate: ${line}`) }]
              : [],
          );
          if (found.length > CALLER_PER_EXPORT_LIMIT) partial = true;
          all.push(...found.slice(0, CALLER_PER_EXPORT_LIMIT));
          if (all.length > CALLER_TOTAL_LIMIT) {
            partial = true;
            break;
          }
        }
        if (all.length > CALLER_TOTAL_LIMIT) break;
      }
      throwIfAborted(signal);
      const callers = [
        ...new Map(
          all.map((caller) => [
            `${caller.export_name}\0${caller.file}\0${caller.line}\0${caller.text}`,
            caller,
          ]),
        ).values(),
      ]
        .sort(
          (a, b) =>
            a.export_name.localeCompare(b.export_name) ||
            a.file.localeCompare(b.file) ||
            a.line - b.line ||
            a.text.localeCompare(b.text),
        )
        .slice(0, CALLER_TOTAL_LIMIT);
      return {
        ...chunk,
        work: { ...work, callers: { status: partial ? "partial" : "ok", callers } },
      };
    }),
  );
}

async function enrichCallerEvidence(
  input: ReviewInput,
  chunks: ReviewChunk[],
  provider: ContextProvider,
  signal?: AbortSignal,
): Promise<ReviewChunk[]> {
  const callerEvidence = provider.callerEvidence;
  if (!callerEvidence) return callerUnavailable(chunks);
  const result: ReviewChunk[] = [];
  for (let start = 0; start < chunks.length; start += 4) {
    const batch = await Promise.all(
      chunks.slice(start, start + 4).map(async (chunk): Promise<ReviewChunk> => {
        throwIfAborted(signal);
        try {
          const callerSymbols = declarationCallerSymbols(chunks, chunk);
          const chunkInput = {
            ...input,
            caller_symbols: callerSymbols.symbols,
            caller_symbols_complete: callerSymbols.complete,
          };
          const evidence = await callerEvidence.call(provider, chunkInput, chunk.chunk.files, {
            maxSymbols: 12,
            maxSitesPerSymbol: 3,
            maxBytes: 24 * 1024,
            ...(signal ? { signal } : {}),
          });
          throwIfAborted(signal);
          const work = chunk.work;
          const callerEntries = evidence.symbols.flatMap(({ symbol, sites }) =>
            sites.map(({ file, line, excerpt }) => ({
              export_name: symbol,
              file,
              line,
              text: bounded(excerpt),
            })),
          );
          const callerExports = work?.kind === "file-level" ? work.exports : [];
          const callers = callerEntries
            .filter((caller) => callerExports.some((item) => item.name === caller.export_name))
            .slice(0, CALLER_TOTAL_LIMIT);
          return {
            ...chunk,
            caller_evidence: evidence,
            ...(work?.kind === "file-level" && callers
              ? { work: { ...work, callers: { status: evidence.status, callers } } }
              : {}),
          };
        } catch (error) {
          throwIfAborted(signal);
          return {
            ...chunk,
            caller_evidence: { status: "unavailable", symbols: [] },
          };
        }
      }),
    );
    result.push(...batch);
  }
  return result;
}

function declarationCallerSymbols(
  chunks: readonly ReviewChunk[],
  target: ReviewChunk,
): { symbols: { file: string; symbol: string; line: number }[]; complete: boolean } {
  const file = target.work?.kind === "file-level" ? target.work.file : undefined;
  if (!file) return { symbols: [], complete: true };
  const declarations = chunks.flatMap((chunk) => {
    const work = chunk.work;
    if (work?.kind !== "body" || work.file !== file) return [];
    return work.declarations
      .filter(
        (item) =>
          item.exported &&
          work.owned_added.some((range) => range.start <= item.end && item.start <= range.end),
      )
      .map((item) => ({
        file,
        symbol: item.name,
        line: item.start,
        declaration_added: work.owned_added.some(
          (range) => range.start <= item.start && item.start <= range.end,
        ),
      }));
  });
  const symbols = [
    ...new Map(declarations.map((item) => [`${item.file}:${item.symbol}`, item])).values(),
  ].sort((a, b) => `${a.file}:${a.symbol}`.localeCompare(`${b.file}:${b.symbol}`));
  return {
    symbols: symbols.map(({ file, symbol, line }) => ({ file, symbol, line })),
    complete: symbols.every((item) => item.declaration_added),
  };
}

function callerUnavailable(chunks: ReviewChunk[]): ReviewChunk[] {
  return chunks.map((chunk) =>
    chunk.work?.kind === "file-level"
      ? { ...chunk, work: { ...chunk.work, callers: { status: "unavailable", callers: [] } } }
      : chunk,
  );
}

function safeSourcePath(path: string): boolean {
  return (
    !!path &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").some((part) => !part || part === "." || part === "..")
  );
}

async function reviewedSourcePath(root: string, path: string): Promise<string | undefined> {
  let current = root;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = await lstat(current);
    if (
      info.isSymbolicLink() ||
      (index < parts.length - 1 && !info.isDirectory()) ||
      (index === parts.length - 1 && !info.isFile())
    )
      return undefined;
  }
  const resolved = await realpath(current);
  return isInside(root, resolved) ? resolved : undefined;
}

export function baseTreeReader(cwd: string, baseSha: string, runtime: GitBlobRuntime = {}): BaseTreeReader {
  const now = runtime.now ?? Date.now;
  return {
    read: async (path, { maxBytes, deadlineMs }) => {
      if (!safeTreePath(path) || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || deadlineMs <= 0)
        return { kind: "failure" as const };
      const started = now();
      try {
        const entry = await git(
          cwd,
          ["ls-tree", "-z", baseSha, "--", `:(literal)${path}`],
          undefined,
          false,
          deadlineMs,
        );
        const [header, entryPath] = entry.split("\t");
        const oid = /^100[0-7]{3} blob ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(header ?? "")?.[1];
        if (!entry) return { kind: "missing" as const };
        if (!oid || entryPath !== `${path}\0`) return { kind: "failure" as const };
        const remaining = deadlineMs - (now() - started);
        if (remaining <= 0) return { kind: "failure" as const };
        const rawSize = await git(cwd, ["cat-file", "-s", oid], undefined, true, remaining);
        const sourceSize = Number(rawSize);
        if (!Number.isSafeInteger(sourceSize) || sourceSize < 0) return { kind: "failure" as const };
        if (sourceSize > maxBytes) return { kind: "oversized" as const, size: sourceSize };
        const bytes = await readGitBlob(cwd, oid, maxBytes, deadlineMs - (now() - started), runtime);
        return bytes
          ? { kind: "blob" as const, bytes, size: sourceSize }
          : { kind: "failure" as const, size: sourceSize };
      } catch {
        return { kind: "failure" as const };
      }
    },
  };
}

export async function gitObjectExists(cwd: string, oid: string): Promise<boolean> {
  assertObjectId(oid);
  const proc = Bun.spawn(["git", "rev-parse", "--quiet", "--verify", `${oid}^{object}`], {
    cwd,
    env: cleanGitEnv(),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code === 0) return true;
  if (code === 1) return false;
  throw new Error(`git rev-parse --quiet --verify failed (exit ${code}): ${bounded(stderr)}`);
}

const TREE_LIST_BYTES = 3 * 1024 * 1024;
const TREE_BLOB_LIMIT = 10_000;
const TREE_REQUEST_BYTES = 2 * 1024 * 1024;
const TREE_PATHS_PER_CHUNK = 1_000;

export async function resolveGitCommitTree(
  cwd: string,
  oid: string,
  signal?: AbortSignal,
): Promise<string | null> {
  assertObjectId(oid);
  throwIfAborted(signal);
  if (!(await gitObjectExists(cwd, oid))) return null;
  throwIfAborted(signal);
  const tree = await git(cwd, ["rev-parse", "--quiet", "--verify", `${oid}^{tree}`]);
  throwIfAborted(signal);
  if (tree.length !== oid.length || !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(tree))
    throw new Error("invalid git tree id");
  return tree;
}

export async function listGitTreeBlobs(
  cwd: string,
  tree: string,
  wantedPaths: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Map<string, string> | null> {
  assertObjectId(tree);
  const paths = [...wantedPaths].sort();
  if (
    paths.length > TREE_BLOB_LIMIT ||
    paths.some((path) => !safeTreePath(path)) ||
    new TextEncoder().encode(paths.join("\0")).byteLength > TREE_REQUEST_BYTES
  )
    return null;
  throwIfAborted(signal);
  if (!(await gitObjectExists(cwd, tree))) return null;
  const blobs = new Map<string, string>();
  let outputBytes = 0;
  for (let index = 0; index < paths.length; index += TREE_PATHS_PER_CHUNK) {
    throwIfAborted(signal);
    const output = await gitTreeOutput(cwd, [
      "ls-tree",
      "-z",
      tree,
      "--",
      ...paths.slice(index, index + TREE_PATHS_PER_CHUNK).map((path) => `:(literal)${path}`),
    ]);
    throwIfAborted(signal);
    if (output === null) return null;
    outputBytes += new TextEncoder().encode(output).byteLength;
    if (outputBytes > TREE_LIST_BYTES) return null;
    const chunk = parseGitTreeBlobs(output, tree.length);
    if (!chunk || chunk.size + blobs.size > TREE_BLOB_LIMIT) return null;
    for (const [path, oid] of chunk) {
      if (!wantedPaths.has(path) || blobs.has(path)) return null;
      blobs.set(path, oid);
    }
  }
  return blobs;
}

function safeTreePath(path: string): boolean {
  return (
    safeSourcePath(path) && ![...path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  );
}

function parseGitTreeBlobs(output: string, width: number): Map<string, string> | null {
  const entries = output.split("\0");
  if (entries.pop() !== "") return null;
  const blobs = new Map<string, string>();
  const paths = new Set<string>();
  for (const entry of entries) {
    const match = /^(\d+) ([a-z]+) ([0-9a-f]+)\t(.*)$/.exec(entry);
    const type = match?.[2];
    const oid = match?.[3];
    const path = match?.[4];
    if (
      !type ||
      !oid ||
      path === undefined ||
      oid.length !== width ||
      !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(oid)
    )
      return null;
    if (!safeSourcePath(path) || paths.has(path)) return null;
    paths.add(path);
    if (type !== "blob") continue;
    if (blobs.size === TREE_BLOB_LIMIT) return null;
    blobs.set(path, oid);
  }
  return blobs;
}

export async function gitTreeOutput(cwd: string, args: string[]): Promise<string | null> {
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "core.quotePath=false",
      "-c",
      "diff.mnemonicPrefix=false",
      "-c",
      "diff.noprefix=false",
      ...args,
    ],
    { cwd, env: cleanGitEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  let overflow = false;
  const stop = () => {
    overflow = true;
    proc.kill("SIGTERM");
  };
  const [stdout, stderr, code] = await Promise.all([
    readBoundedGitStream(proc.stdout, TREE_LIST_BYTES, stop),
    readBoundedGitStream(proc.stderr, LIMIT, stop),
    proc.exited,
  ]);
  if (overflow || stdout === null) return null;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${code}): ${stderr ?? ""}`);
  return stdout;
}

async function readBoundedGitStream(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onOverflow: () => void,
): Promise<string | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      onOverflow();
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

async function readGitBlob(
  cwd: string,
  oid: string,
  maxBytes: number,
  deadlineMs: number,
  runtime: GitBlobRuntime,
): Promise<Uint8Array | undefined> {
  if (deadlineMs <= 0) return undefined;
  const proc = (runtime.spawn ?? Bun.spawn)(["git", "cat-file", "blob", oid], {
    cwd,
    env: cleanGitEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const timers = runtime.timers ?? {
    setTimeout: (handler: () => void, ms: number) => setTimeout(handler, ms),
    clearTimeout: (timer: GitBlobTimer) => clearTimeout(timer as never),
  };
  const reader = proc.stdout.getReader();
  let failed = false;
  let exitCode: number | undefined;
  let timeout: GitBlobTimer | undefined;
  let grace: GitBlobTimer | undefined;
  let finish!: () => void;
  const deadline = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  const stop = () => {
    if (failed) return;
    failed = true;
    proc.kill("SIGTERM");
    cancel();
    grace = timers.setTimeout(() => {
      if (exitCode === undefined) proc.kill("SIGKILL");
      finish();
    }, GIT_BLOB_KILL_GRACE_MS);
    grace.unref?.();
  };
  timeout = timers.setTimeout(stop, deadlineMs);
  timeout.unref?.();
  try {
    const completed = Promise.all([
      readBoundedGitBytes(reader, maxBytes, stop).catch(() => undefined),
      proc.exited.then((code) => {
        exitCode = code;
        return code;
      }),
    ]);
    const [bytes, code] = await Promise.race([
      completed,
      deadline.then(() => [undefined, undefined] as const),
    ]);
    return !failed && code === 0 ? bytes : undefined;
  } finally {
    if (timeout) timers.clearTimeout(timeout);
    if (grace) timers.clearTimeout(grace);
    cancel();
    reader.releaseLock();
  }
}

async function readBoundedGitBytes(
  reader: GitBlobReader,
  limit: number,
  onOverflow: () => void,
): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) return undefined;
    size += value.byteLength;
    if (size > limit) {
      onOverflow();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function isGitObjectId(oid: unknown): oid is string {
  return typeof oid === "string" && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(oid);
}

function assertObjectId(oid: string): void {
  if (!isGitObjectId(oid)) throw new Error("invalid git object id");
}

export async function gitBytes(
  cwd: string,
  args: string[],
  limit: number,
  timeoutMs = 0,
): Promise<Uint8Array | null> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("invalid git byte limit");
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "core.quotePath=false",
      "-c",
      "diff.mnemonicPrefix=false",
      "-c",
      "diff.noprefix=false",
      ...args,
    ],
    { cwd, env: cleanGitEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const reader = proc.stdout.getReader();
  let overflow = false;
  let timedOut = false;
  let kill: ReturnType<typeof setTimeout> | undefined;
  const term = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill("SIGTERM");
        kill = setTimeout(() => proc.kill("SIGKILL"), 1_000);
        kill.unref?.();
      }, timeoutMs)
    : undefined;
  term?.unref?.();
  const stop = () => {
    overflow = true;
    proc.kill("SIGTERM");
    void reader.cancel();
  };
  try {
    const [stdout, stderr, code] = await Promise.all([
      readBoundedGitBytes(reader, limit, stop),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new Error(`git timed out after ${timeoutMs}ms: ${args.join(" ")}`);
    if (overflow || stdout === undefined) return null;
    if (code !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${code}): ${bounded(stderr)}`);
    return stdout;
  } finally {
    if (term) clearTimeout(term);
    if (kill) clearTimeout(kill);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function git(
  cwd: string,
  args: string[],
  stdin?: string,
  trim = true,
  timeoutMs = 0,
): Promise<string> {
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "core.quotePath=false",
      "-c",
      "diff.mnemonicPrefix=false",
      "-c",
      "diff.noprefix=false",
      ...args,
    ],
    {
      cwd,
      env: cleanGitEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const writeStdin = (async () => {
    try {
      await proc.stdin.write(stdin ?? "");
      await proc.stdin.end();
    } catch (error) {
      return error;
    }
  })();
  let timedOut = false;
  let kill: ReturnType<typeof setTimeout> | undefined;
  const term = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill("SIGTERM");
        kill = setTimeout(() => proc.kill("SIGKILL"), 1_000);
        kill.unref?.();
      }, timeoutMs)
    : undefined;
  term?.unref?.();
  const [stdout, stderr, code, stdinError] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
    writeStdin,
  ]);
  if (term) clearTimeout(term);
  if (kill) clearTimeout(kill);
  if (timedOut) throw new Error(`git timed out after ${timeoutMs}ms: ${args.join(" ")}`);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${code}): ${bounded(stderr)}`);
  if (stdinError) throw stdinError;
  return trim ? stdout.trimEnd() : stdout;
}

function cleanGitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizedGitEnv())) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function isRemovableWorktreeRoot({
  root,
  cwd,
  repo,
  processCwd,
  tmp,
}: {
  root: string;
  cwd: string;
  repo: string;
  processCwd: string;
  tmp: string;
}): boolean {
  const rootFromTmp = relative(tmp, root);
  return (
    !!rootFromTmp &&
    !rootFromTmp.startsWith("..") &&
    !isAbsolute(rootFromTmp) &&
    !rootFromTmp.includes(sep) &&
    /^(revu-worktree-|revu-rerun-|revu-pr-)/.test(basename(root)) &&
    isStrictDescendant(root, cwd) &&
    !isInside(root, repo) &&
    !isInside(root, processCwd)
  );
}

function isStrictDescendant(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!!rel && !rel.startsWith("..") && !rel.startsWith("/"));
}

function bounded(value: string): string {
  return value.length > LIMIT ? `${value.slice(0, LIMIT)}…` : value;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
