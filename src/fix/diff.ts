import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { git, gitBytes } from "../input/git.ts";
import { MAX_FIX_FILE_BYTES, type WriteScope, type WriteScopeEntry } from "../runner/runner.ts";

const STATUS_LIMIT = 1024 * 1024;
export const DENIED_PATH =
  /^(?:\.git(?:\/|$)|\.github(?:\/|$)|engine(?:\/|$)|\.revu\.yaml$|\.coderabbit\.yaml$)/i;
const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

export interface FixFile {
  path: string;
  text: string;
  mode: "100644" | "100755";
}

export interface FixDiffResult {
  status: "ok" | "empty" | "rejected";
  reason?: string;
  files: FixFile[];
  diff_bytes: number;
  parent_tree_sha: string;
}

export async function inspectFixDiff({
  cwd,
  allowlist,
  limits,
}: {
  cwd: string;
  allowlist: readonly string[];
  limits: { max_files: number; max_diff_bytes: number };
}): Promise<FixDiffResult> {
  const parent_tree_sha = await parentTree(cwd);
  const rejected = (reason: string): FixDiffResult => ({
    status: "rejected",
    reason,
    files: [],
    diff_bytes: 0,
    parent_tree_sha,
  });
  if (!validLimits(limits)) return rejected("invalid limits");
  if (!validAllowlist(allowlist)) return rejected("invalid allowlist");
  const status = await gitBytes(cwd, ["status", "--porcelain=v1", "-z"], STATUS_LIMIT, 10_000);
  if (status === null) return rejected("status output too large");
  const changed = parseStatus(status);
  if (!changed) return rejected("invalid worktree status");
  if (changed.length === 0) return { status: "empty", files: [], diff_bytes: 0, parent_tree_sha };
  if (changed.length > limits.max_files) return rejected("too many files");
  if (changed.some((path) => !allowlist.includes(path))) return rejected("path outside allowlist");

  const files: FixFile[] = [];
  for (const path of changed) {
    const entry = await trackedEntry(cwd, parent_tree_sha, path);
    if (!entry) return rejected("invalid tracked file");
    const stat = await lstat(join(cwd, path));
    if (!stat.isFile() || stat.isSymbolicLink()) return rejected("non-regular worktree file");
    const mode = stat.mode & 0o100 ? "100755" : "100644";
    if (mode !== entry.mode) return rejected("worktree mode changed");
    const bytes = await readFile(join(cwd, path));
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return rejected("non-utf8 worktree file");
    }
    if (text.includes("\0")) return rejected("nul worktree file");
    files.push({ path, text, mode });
  }
  const diff = await gitBytes(
    cwd,
    ["diff", "--no-ext-diff", "--binary", "--", ...changed.map((path) => `:(literal)${path}`)],
    limits.max_diff_bytes,
    10_000,
  );
  if (diff === null) return rejected("diff exceeds limit");
  if (diff.byteLength === 0) return { status: "empty", files: [], diff_bytes: 0, parent_tree_sha };
  return { status: "ok", files, diff_bytes: diff.byteLength, parent_tree_sha };
}

async function parentTree(cwd: string): Promise<string> {
  const tree = await git(cwd, ["rev-parse", "--verify", "HEAD^{tree}"]);
  if (!SHA.test(tree)) throw new Error("invalid HEAD tree");
  return tree;
}

function validLimits(limits: { max_files: number; max_diff_bytes: number }): boolean {
  return (
    Number.isSafeInteger(limits?.max_files) &&
    limits.max_files > 0 &&
    Number.isSafeInteger(limits?.max_diff_bytes) &&
    limits.max_diff_bytes > 0
  );
}

function validAllowlist(paths: readonly string[]): boolean {
  let previous: Buffer | undefined;
  for (const path of paths) {
    if (!safePath(path) || DENIED_PATH.test(path)) return false;
    const bytes = Buffer.from(path, "utf8");
    if (previous && Buffer.compare(previous, bytes) >= 0) return false;
    previous = bytes;
  }
  return true;
}

function parseStatus(bytes: Uint8Array): string[] | undefined {
  let output: string;
  try {
    output = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (!output) return [];
  const records = output.split("\0");
  if (records.pop() !== "") return undefined;
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (!record.startsWith(" M ")) return undefined;
    const path = record.slice(3);
    if (!safePath(path) || seen.has(path)) return undefined;
    seen.add(path);
    paths.push(path);
  }
  return paths.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

export async function trackedEntry(
  cwd: string,
  parentTree: string,
  path: string,
): Promise<{ mode: FixFile["mode"] } | undefined> {
  const [entry, index] = await Promise.all([
    gitBytes(cwd, ["ls-tree", "-z", parentTree, "--", `:(literal)${path}`], 1024, 10_000),
    gitBytes(cwd, ["ls-files", "--stage", "-z", "--", `:(literal)${path}`], 1024, 10_000),
  ]);
  if (!entry || !index) return undefined;
  const value = decodeEntry(entry, /^((?:100644|100755)) blob [0-9a-f]{40,64}\t(.+)\0$/);
  const staged = decodeEntry(index, /^((?:100644|100755)) [0-9a-f]{40,64} 0\t(.+)\0$/);
  if (!value || !staged || value.path !== path || staged.path !== path || value.mode !== staged.mode)
    return undefined;
  return { mode: value.mode };
}

function decodeEntry(
  bytes: Uint8Array,
  pattern: RegExp,
): { mode: FixFile["mode"]; path: string } | undefined {
  try {
    const match = pattern.exec(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!match?.[1] || match[2] === undefined) return undefined;
    return { mode: match[1] as FixFile["mode"], path: match[2] };
  } catch {
    return undefined;
  }
}

export function safePath(path: string): boolean {
  return (
    !!path &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    ![...path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    !path.split("/").some((part) => !part || part === "." || part === "..")
  );
}

/** Called only by runFixCommand after exact-head preparation. */
export async function prepareWriteScope(cwd: string, allowlist: readonly string[]): Promise<WriteScope> {
  if (!validAllowlist(allowlist) || !allowlist.length) throw new Error("invalid fixer write scope");
  const root = await realpath(cwd);
  const tree = await parentTree(root);
  const files: WriteScopeEntry[] = [];
  for (const path of allowlist) {
    const entry = await trackedEntry(root, tree, path);
    const target = join(root, path);
    const stat = await lstat(target);
    if (
      !entry ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.mode & 0o7000 ||
      (stat.mode & 0o100 ? "100755" : "100644") !== entry.mode ||
      (await realpath(target)) !== target ||
      stat.size > MAX_FIX_FILE_BYTES
    )
      throw new Error("invalid fixer write scope");
    files.push(Object.freeze({ path, mode: entry.mode, permissions: stat.mode & 0o777 }));
  }
  return Object.freeze({ root, files: Object.freeze(files), maxFileBytes: MAX_FIX_FILE_BYTES });
}
