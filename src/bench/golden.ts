import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { type Golden, MAX_SNAPSHOT_BYTES, parseGolden } from "./index.ts";
import { goldenPath } from "./record.ts";

export type GoldenRead =
  | { status: "ok"; golden: Golden; bytes: string; digest: string }
  | { status: "missing" | "unsafe" | "oversized" | "malformed"; reason: string };

export async function readGolden(root: string, repo: string, pr: number): Promise<GoldenRead> {
  let base: string;
  let file: string;
  try {
    base = await realpath(root);
    file = goldenPath(base, repo, pr);
    if (!file.startsWith(`${base}${path.sep}`)) return unsafe("golden path escapes root");
    await safeAncestors(base, path.dirname(file));
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return unsafe("golden path symlink escape");
    if (stat.size > MAX_SNAPSHOT_BYTES) return { status: "oversized", reason: "golden exceeds byte limit" };
    const raw = await readFile(file);
    if (raw.byteLength > MAX_SNAPSHOT_BYTES)
      return { status: "oversized", reason: "golden exceeds byte limit" };
    const golden = parseGolden(YAML.parse(raw.toString("utf8")));
    if (golden.repo !== repo || golden.pr !== pr)
      return { status: "malformed", reason: "golden identity mismatch" };
    return {
      golden,
      bytes: raw.toString("utf8"),
      digest: createHash("sha256").update(raw).digest("hex"),
      status: "ok",
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { status: "missing", reason: "golden missing" };
    return error instanceof Error && /path (escapes|symlink)/.test(error.message)
      ? unsafe(error.message)
      : { status: "malformed", reason: error instanceof Error ? error.message : "golden read failed" };
  }
}

async function safeAncestors(base: string, directory: string): Promise<void> {
  const relative = path.relative(base, directory);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("golden path escapes root");
  let current = base;
  for (const segment of relative.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("golden path symlink escape");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}
function unsafe(reason: string): GoldenRead {
  return { status: "unsafe", reason };
}
