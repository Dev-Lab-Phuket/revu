import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isRepoRelativePath } from "../path.ts";
import type { Finding } from "../types.ts";
import {
  type SuggestionHunk,
  type SuggestionRejection,
  type ValidatedSuggestion,
  validateSuggestion,
} from "./suggestion.ts";

const MAX_BYTES = 1024 * 1024;
/** Descriptor-relative traversal pins every ancestor, following the equivalence-source reader pattern. */
export async function readSuggestionSource(
  cwd: string,
  file: string,
  expectedBlob?: string,
): Promise<string | undefined> {
  if (expectedBlob !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedBlob)) return undefined;
  if (
    !isRepoRelativePath(file) ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control bytes in untrusted repository paths.
    /[\\\x00-\x1f\x7f]/.test(file) ||
    file.split("/").some((part) => !part || part === ".")
  )
    return undefined;
  if (process.platform !== "darwin" && process.platform !== "linux") return undefined;
  const descriptors: number[] = [];
  let filesystem: Awaited<ReturnType<typeof open>> | undefined;
  let libc: ReturnType<typeof import("bun:ffi")["dlopen"]> | undefined;
  try {
    const root = await realpath(cwd);
    filesystem = await open("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const { dlopen } = await import("bun:ffi");
    const native = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      openat: { args: ["i32", "ptr", "i32", "i32"], returns: "i32" },
    });
    libc = native;
    const parts = [...root.split("/").filter(Boolean), ...file.split("/")];
    let parent = filesystem.fd;
    for (let index = 0; index < parts.length; index++) {
      const leaf = index === parts.length - 1;
      const fd = native.symbols.openat(
        parent,
        Buffer.from(`${parts[index]}\0`),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (leaf ? 0 : constants.O_DIRECTORY),
        0,
      );
      if (fd < 0) return undefined;
      descriptors.push(fd);
      parent = fd;
    }
    const before = fstatSync(parent);
    if (!before.isFile() || before.size > MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(parent, buffer, offset, buffer.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fstatSync(parent);
    if (
      offset !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.ino !== after.ino ||
      before.dev !== after.dev
    )
      return undefined;
    const bytes = buffer.subarray(0, offset);
    if (expectedBlob !== undefined) {
      const actual = createHash(expectedBlob.length === 40 ? "sha1" : "sha256")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
      if (actual !== expectedBlob) return undefined;
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  } finally {
    for (const fd of descriptors.reverse()) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      libc?.close();
    } catch {}
    try {
      await filesystem?.close();
    } catch {}
  }
}

export type SuggestionFallback =
  | SuggestionRejection
  | "unreadable"
  | "stale_head"
  | "diff_only"
  | "blob_missing";
export interface PreparedSuggestions {
  suggestions: ReadonlyMap<string, ValidatedSuggestion>;
  diagnostic?: string;
}
/** Called only with the final routed inline batch; no model or GitHub calls. */
export async function prepareInlineSuggestions(input: {
  cwd: string;
  headSha: string;
  currentHeadSha: string;
  inline: readonly (Finding & { fingerprint: string })[];
  fullHunks: ReadonlyMap<string, readonly SuggestionHunk[]>;
  addedLines: ReadonlyMap<string, readonly number[]>;
  headBlobs?: ReadonlyMap<string, string> | null;
}): Promise<PreparedSuggestions> {
  const suggestions = new Map<string, ValidatedSuggestion>();
  const counts = new Map<SuggestionFallback, number>();
  const count = (reason: SuggestionFallback) => counts.set(reason, (counts.get(reason) ?? 0) + 1);
  for (const finding of input.inline) {
    if (
      finding.verdict !== "real" ||
      !["correctness", "guidelines", "security", "maintainability"].includes(finding.source) ||
      finding.rule_id?.startsWith("docs:") ||
      (finding.suggestion === undefined && finding.suggestion_base === undefined)
    )
      continue;
    if (input.currentHeadSha !== input.headSha) {
      count("stale_head");
      continue;
    }
    if (typeof finding.suggestion !== "string" || typeof finding.suggestion_base !== "string") {
      count("missing");
      continue;
    }
    const expectedBlob = input.headBlobs?.get(finding.file);
    if (!expectedBlob) {
      count("blob_missing");
      continue;
    }
    const source = await readSuggestionSource(input.cwd, finding.file, expectedBlob);
    if (source === undefined) {
      count("unreadable");
      continue;
    }
    const result = validateSuggestion({
      finding,
      source,
      headSha: input.headSha,
      fullHunks: input.fullHunks.get(finding.file) ?? [],
      addedLines: new Set(input.addedLines.get(finding.file) ?? []),
    });
    if (result.ok) {
      suggestions.set(finding.fingerprint, result.value);
      if (!result.value.committable) count("diff_only");
    } else count(result.reason);
  }
  const diagnostic = counts.size
    ? `Inline suggestions: ${[...counts]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([reason, n]) => `${reason}=${n}`)
        .join(", ")}.`
    : undefined;
  return { suggestions, ...(diagnostic ? { diagnostic } : {}) };
}
