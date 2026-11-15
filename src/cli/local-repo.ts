import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { git, gitBytes } from "../input/git.ts";
import { canonicalPath } from "../path.ts";

export async function localReviewRoot(cwd: string, timeoutMs = 1_000): Promise<string> {
  const output = await git(cwd, ["rev-parse", "--show-toplevel"], undefined, false, timeoutMs);
  if (!output.endsWith("\n")) throw new Error("invalid Git root output");
  return canonicalPath(output.slice(0, -1));
}

// Best-effort legacy recovery: only tracked-tree directories, never an exhaustive disk scan.
export async function legacyReviewDirectories(root: string): Promise<string[]> {
  const deadline = Date.now() + 1_000;
  const bytes = await gitBytes(root, ["ls-tree", "-r", "-d", "-z", "HEAD"], 262_144, 1_000).catch(() => null);
  if (!bytes) return [];
  let names: string[];
  try {
    names = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\0");
  } catch {
    return [];
  }
  const directories: string[] = [];
  for (const entry of names.slice(0, 64)) {
    if (Date.now() >= deadline) break;
    if (!entry.startsWith("040000 tree ")) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const name = entry.slice(tab + 1);
    const parts = name.split("/");
    if (
      name.length > 4_096 ||
      parts.length > 32 ||
      parts.some((part) => !part || part === "." || part === ".." || part === ".git" || part.includes("\\"))
    )
      continue;
    const candidate = join(root, ...parts);
    try {
      if (!(await lstat(candidate)).isDirectory()) continue;
      // Equality rejects symlinked ancestors as well as escapes. Git root rejects nested checkouts.
      if ((await realpath(candidate)) !== candidate) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if ((await localReviewRoot(candidate, remaining)) === root) directories.push(candidate);
    } catch {
      // Missing, replaced, nested or inaccessible directories supply no alias.
    }
  }
  return directories;
}
