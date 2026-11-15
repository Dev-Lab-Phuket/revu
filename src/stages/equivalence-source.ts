import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveToolPath } from "../tools/path.ts";
import type { Finding } from "../types.ts";

export const EQUIVALENCE_LIMITS = Object.freeze({
  fileBytes: 1024 * 1024,
  windowLines: 80,
  windowBytes: 16 * 1024,
  findingBytes: 8 * 1024,
  pairBytes: 40 * 1024,
  requestBytes: 224 * 1024,
  responseBytes: 16 * 1024,
  pairs: 20,
  batchPairs: 5,
  requests: 4,
});
export interface SourceSnapshot {
  lines: readonly string[];
  digest: string;
}
export interface SourceWindow {
  start: number;
  end: number;
  numbered: string;
  digest: string;
}
export const digest = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");

/** openat pins every ancestor; pathname validation alone cannot enforce confinement. */
async function confinedOpen(rootFd: number, file: string, directory = false): Promise<number | undefined> {
  if (process.platform !== "darwin" && process.platform !== "linux") return undefined;
  const { dlopen } = await import("bun:ffi");
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    openat: { args: ["i32", "ptr", "i32", "i32"], returns: "i32" },
  });
  const directories: number[] = [];
  try {
    const parts = file.split("/");
    let parent = rootFd;
    for (let i = 0; i < parts.length; i++) {
      const leaf = i === parts.length - 1;
      const name = Buffer.from(`${parts[i]}\0`);
      const fd = libc.symbols.openat(
        parent,
        name,
        constants.O_RDONLY |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK |
          (leaf && !directory ? 0 : constants.O_DIRECTORY),
        0,
      );
      if (fd < 0) return undefined;
      if (leaf) return fd;
      directories.push(fd);
      parent = fd;
    }
    return undefined;
  } finally {
    for (const fd of directories.reverse()) closeSync(fd);
    libc.close();
  }
}

/** One bounded, fully verified snapshot per selected file. Never follows any symlink. */
export async function readEquivalenceSource(
  cwd: string,
  file: string,
  ignore: readonly string[] = [],
): Promise<SourceSnapshot | undefined> {
  if (file.split("/").some((p) => !p || p === ".")) return undefined;
  try {
    const root = await realpath(cwd);
    const filesystem = await open("/", constants.O_RDONLY | constants.O_DIRECTORY);
    let rootFd: number | undefined;
    let fd: number | undefined;
    try {
      rootFd = root === "/" ? filesystem.fd : await confinedOpen(filesystem.fd, root.slice(1), true);
      if (rootFd === undefined) return undefined;
      const safe = await resolveToolPath(root, file, ignore);
      if (safe.path !== file || safe.realPath !== resolve(root, file)) return undefined;
      fd = await confinedOpen(rootFd, file);
      if (fd === undefined) return undefined;
      const before = fstatSync(fd);
      if (!before.isFile() || before.size > EQUIVALENCE_LIMITS.fileBytes) return undefined;
      const buffer = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = fstatSync(fd);
      if (
        offset !== before.size ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        return undefined;
      const bytes = buffer.subarray(0, offset);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\0")) return undefined;
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      return { lines, digest: digest(bytes) };
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (rootFd !== undefined && rootFd !== filesystem.fd) closeSync(rootFd);
      await filesystem.close();
    }
  } catch {
    return undefined;
  }
}

export function equivalenceWindow(
  snapshot: SourceSnapshot,
  a: Finding,
  b: Finding,
): SourceWindow | undefined {
  for (const f of [a, b]) {
    const end = f.end_line ?? f.line;
    if (
      !Number.isInteger(f.line) ||
      !Number.isInteger(end) ||
      f.line < 1 ||
      end < f.line ||
      end > snapshot.lines.length
    )
      return undefined;
  }
  const start = Math.max(1, Math.min(a.line, b.line) - 20);
  const end = Math.min(snapshot.lines.length, Math.max(a.end_line ?? a.line, b.end_line ?? b.line) + 20);
  if (end - start + 1 > EQUIVALENCE_LIMITS.windowLines) return undefined;
  const numbered = snapshot.lines
    .slice(start - 1, end)
    .map((text, i) => `${String(start + i)}: ${text}`)
    .join("\n");
  if (Buffer.byteLength(numbered) > EQUIVALENCE_LIMITS.windowBytes) return undefined;
  return { start, end, numbered, digest: snapshot.digest };
}
