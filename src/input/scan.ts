import { createHash } from "node:crypto";
import { lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GateTreatment } from "../stages/gate.ts";
import type { DiffHunk } from "../types.ts";
import { type ChunkLimits, type ReviewChunk, classification } from "./chunk.ts";
import { type PreparedReviewInput, git, prepareHeadWorktree } from "./git.ts";

export const SCAN_MAX_FILE_BYTES = 1024 * 1024;
export const SCAN_CHUNK_MAX_BYTES = 256 * 1024;
export type ScanExclusionReason = "binary" | "empty" | "oversize" | "symlink" | "submodule" | "unsafe";
export interface ScanFile {
  path: string;
  oid: string;
  bytes: number;
  text: string;
}
export interface ScanInput extends PreparedReviewInput {
  mode: "scan";
  files: ScanFile[];
  exclusions: { file: string; reason: ScanExclusionReason }[];
}

/** Reads only detached exact-HEAD worktree; developer checkout is never an authority. */
export async function prepareScanInput(repo: string): Promise<ScanInput> {
  const worktree = await prepareHeadWorktree(repo);
  try {
    const entries = (await git(repo, ["ls-tree", "-r", "-z", worktree.head], undefined, false))
      .split("\0")
      .filter(Boolean);
    const files: ScanFile[] = [];
    const exclusions: ScanInput["exclusions"] = [];
    for (const entry of entries) {
      const tab = entry.indexOf("\t");
      const header = tab < 1 ? "" : entry.slice(0, tab);
      const path = tab < 1 ? "" : entry.slice(tab + 1);
      const match = /^(\d+) (blob|commit) ([0-9a-f]{40,64})$/.exec(header);
      const [, mode, kind, oid] = match ?? [];
      if (!mode || !kind || !oid || !path) continue;
      if (!safePath(path)) {
        exclusions.push({ file: path, reason: "unsafe" });
        continue;
      }
      if (mode === "120000") {
        exclusions.push({ file: path, reason: "symlink" });
        continue;
      }
      if (mode === "160000" || kind === "commit") {
        exclusions.push({ file: path, reason: "submodule" });
        continue;
      }
      if (mode !== "100644" && mode !== "100755") {
        exclusions.push({ file: path, reason: "unsafe" });
        continue;
      }
      const source = join(worktree.cwd, path);
      const stat = await lstat(source);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        exclusions.push({ file: path, reason: "unsafe" });
        continue;
      }
      const bytes = stat.size;
      if (bytes > SCAN_MAX_FILE_BYTES) {
        exclusions.push({ file: path, reason: "oversize" });
        continue;
      }
      const handle = await open(source, "r");
      const buffer = new Uint8Array(SCAN_MAX_FILE_BYTES + 1);
      let bytesRead = 0;
      try {
        while (bytesRead < buffer.byteLength) {
          const result = await handle.read(buffer, bytesRead, buffer.byteLength - bytesRead, bytesRead);
          if (!result.bytesRead) break;
          bytesRead += result.bytesRead;
        }
      } finally {
        await handle.close();
      }
      const raw = buffer.subarray(0, bytesRead);
      if (raw.byteLength > SCAN_MAX_FILE_BYTES) {
        exclusions.push({ file: path, reason: "oversize" });
        continue;
      }
      if (raw.includes(0)) {
        exclusions.push({ file: path, reason: "binary" });
        continue;
      }
      const text = new TextDecoder().decode(raw);
      if (!text) {
        exclusions.push({ file: path, reason: "empty" });
        continue;
      }
      files.push({ path, oid, bytes: raw.byteLength, text });
    }
    files.sort(comparePath);
    exclusions.sort((a, b) => compareString(a.file, b.file) || compareString(a.reason, b.reason));
    return {
      repo,
      cwd: worktree.cwd,
      mode: "scan",
      base_sha: worktree.head,
      head_sha: worktree.head,
      changed_files: files.map((file) => file.path),
      hunks: files.map(fullHunk),
      files,
      exclusions,
      cleanup: worktree.cleanup,
    };
  } catch (error) {
    await worktree.cleanup();
    throw error;
  }
}

export function scanReviewChunks(
  input: ScanInput,
  limits: ChunkLimits,
  treatments?: ReadonlyMap<string, GateTreatment>,
): ReviewChunk[] {
  if (treatments?.size) {
    const chunks = (["full", "light", "skip"] as const).flatMap((treatment) =>
      scanReviewChunks(
        {
          ...input,
          changed_files: input.changed_files.filter((path) => (treatments.get(path) ?? "full") === treatment),
          files: input.files.filter((file) => (treatments.get(file.path) ?? "full") === treatment),
        },
        limits,
      ).map((chunk) => ({ ...chunk, chunk: { ...chunk.chunk, gate_treatment: treatment } })),
    );
    return chunks.map((chunk, index) => ({
      ...chunk,
      chunk: { ...chunk.chunk, index, total: chunks.length },
    }));
  }
  const selected = new Set(input.changed_files);
  const byDirectory = new Map<string, ScanFile[]>();
  for (const file of input.files) {
    if (!selected.has(file.path)) continue;
    const directory = dirname(file.path);
    const group = byDirectory.get(directory);
    if (group) group.push(file);
    else byDirectory.set(directory, [file]);
  }
  const groups: ScanFile[][] = [];
  for (const directory of [...byDirectory.keys()].sort(compareString)) {
    let group: ScanFile[] = [];
    let lines = 0;
    let bytes = 0;
    for (const file of byDirectory.get(directory) ?? []) {
      const count = lineCount(file.text);
      if (
        group.length &&
        (group.length >= limits.maxFiles ||
          lines + count > limits.maxDiffLines ||
          bytes + file.bytes > SCAN_CHUNK_MAX_BYTES)
      ) {
        groups.push(group);
        group = [];
        lines = 0;
        bytes = 0;
      }
      group.push(file);
      lines += count;
      bytes += file.bytes;
      if (count > limits.maxDiffLines || file.bytes > SCAN_CHUNK_MAX_BYTES) {
        groups.push(group);
        group = [];
        lines = 0;
        bytes = 0;
      }
    }
    if (group.length) groups.push(group);
  }
  return groups.map((files, index) => ({
    ...input,
    changed_files: files.map((file) => file.path),
    hunks: files.map(fullHunk),
    chunk: {
      id: scanChunkId(input.head_sha, dirname(files[0]?.path ?? ""), files, limits),
      index,
      total: groups.length,
      files: files.map((file) => file.path),
      other_files: [],
      ...classification(files.map((file) => file.path)),
    },
  }));
}

export function scanChunkId(
  head: string,
  directory: string,
  files: readonly ScanFile[],
  limits: ChunkLimits,
): string {
  return createHash("sha256")
    .update(
      [
        "scan/v1",
        head,
        directory,
        String(limits.maxFiles),
        String(limits.maxDiffLines),
        String(SCAN_CHUNK_MAX_BYTES),
        ...files.flatMap((file) => [file.path, file.oid, String(file.bytes)]),
      ].join("\0"),
    )
    .digest("hex");
}
function fullHunk(file: ScanFile): DiffHunk {
  const count = lineCount(file.text);
  return {
    file: file.path,
    text: `@@ -0,0 +1,${count} @@\n${file.text
      .split("\n")
      .slice(0, count)
      .map((line) => `+${line}`)
      .join("\n")}`,
    new_start: 1,
    new_lines: count,
    added_lines: Array.from({ length: count }, (_, index) => index + 1),
  };
}
function lineCount(text: string): number {
  return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
}
function safePath(path: string): boolean {
  return (
    !!path &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").some((part) => !part || part === "." || part === "..")
  );
}
function comparePath(a: { path: string }, b: { path: string }): number {
  return compareString(a.path, b.path);
}
function compareString(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
