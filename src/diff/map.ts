import { REVIEWED_SOURCE_BYTES, git, isGitObjectId, parseUnifiedDiff } from "../input/git.ts";

const GIT_TIMEOUT_MS = 10_000;

type MapStatus = "unchanged" | "moved" | "in_changed_hunk" | "deleted";

export interface LineMapResult {
  status: "unchanged" | "changed" | "deleted" | "renamed" | "unknown";
  newPath: string | null;
  mapLine: (oldLine: number) => { line: number; status: MapStatus };
}

interface DiffLine {
  kind: " " | "+" | "-";
}

interface OldHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export async function mapOldToNew(
  repoPath: string,
  oldSha: string,
  newSha: string,
  oldPath: string,
): Promise<LineMapResult> {
  try {
    await Promise.all([
      git(
        repoPath,
        ["rev-parse", "--verify", "--quiet", `${oldSha}^{commit}`],
        undefined,
        true,
        GIT_TIMEOUT_MS,
      ),
      git(
        repoPath,
        ["rev-parse", "--verify", "--quiet", `${newSha}^{commit}`],
        undefined,
        true,
        GIT_TIMEOUT_MS,
      ),
    ]);
    const statuses = await git(
      repoPath,
      ["diff", "--find-renames", "-M", "--name-status", oldSha, newSha],
      undefined,
      true,
      GIT_TIMEOUT_MS,
    );
    const change = resolvePath(statuses, oldPath);
    const newPath = change?.kind === "deleted" ? null : (change?.newPath ?? oldPath);
    const paths = newPath ? [oldPath, newPath] : [oldPath];
    const diff = await git(
      repoPath,
      ["diff", "--find-renames", "-M", "-U0", oldSha, newSha, "--", ...paths],
      undefined,
      false,
      GIT_TIMEOUT_MS,
    );
    if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(diff)) return unknown();
    if (change?.kind === "deleted") return result("deleted", null, []);

    const sharedHunks = parseUnifiedDiff(diff);
    const hunks = parseOldHunks(diff);
    if (sharedHunks.length !== hunks.length) return unknown();
    return result(
      change?.kind === "renamed" ? "renamed" : hunks.length ? "changed" : "unchanged",
      newPath,
      hunks,
    );
  } catch {
    return unknown();
  }
}

export async function mapBlobToBlob(
  repoPath: string,
  oldBlob: string,
  newBlob: string,
): Promise<LineMapResult> {
  if (!isGitObjectId(oldBlob) || !isGitObjectId(newBlob)) return unknown();
  try {
    const sizes = await Promise.all([oldBlob, newBlob].map((oid) => blobSize(repoPath, oid)));
    if (sizes.some((size) => size === undefined || size > REVIEWED_SOURCE_BYTES)) return unknown();
    const diff = await git(
      repoPath,
      ["diff", "--no-ext-diff", "-U0", oldBlob, newBlob],
      undefined,
      false,
      GIT_TIMEOUT_MS,
    );
    if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(diff)) return unknown();
    const sharedHunks = parseUnifiedDiff(diff);
    const hunks = parseOldHunks(diff);
    if (sharedHunks.length !== hunks.length) return unknown();
    return result(hunks.length ? "changed" : "unchanged", null, hunks);
  } catch {
    return unknown();
  }
}

async function blobSize(repoPath: string, oid: string): Promise<number | undefined> {
  await git(repoPath, ["cat-file", "-e", `${oid}^{blob}`], undefined, true, GIT_TIMEOUT_MS);
  const text = await git(repoPath, ["cat-file", "-s", oid], undefined, true, GIT_TIMEOUT_MS);
  const size = /^(?:0|[1-9]\d*)$/.test(text) ? Number(text) : Number.NaN;
  return Number.isSafeInteger(size) ? size : undefined;
}

function resolvePath(
  statuses: string,
  oldPath: string,
): { kind: "deleted" | "renamed"; newPath?: string } | undefined {
  for (const line of statuses.split(/\r?\n/)) {
    const [status, from, to] = line.split("\t");
    if (from !== oldPath) continue;
    if (status === "D") return { kind: "deleted" };
    if (status?.startsWith("R") && to) return { kind: "renamed", newPath: to };
  }
  return undefined;
}

function parseOldHunks(diff: string): OldHunk[] {
  const hunks: OldHunk[] = [];
  let hunk: OldHunk | undefined;
  for (const line of diff.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      hunk = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (hunk && /^(?: |\+|-)/.test(line)) hunk.lines.push({ kind: line[0] as DiffLine["kind"] });
  }
  return hunks;
}

function result(status: LineMapResult["status"], newPath: string | null, hunks: OldHunk[]): LineMapResult {
  return { status, newPath, mapLine: (oldLine) => mapLine(oldLine, hunks) };
}

function unknown(): LineMapResult {
  return result("unknown", null, []);
}

function mapLine(oldLine: number, hunks: OldHunk[]): { line: number; status: MapStatus } {
  let shift = 0;
  for (const hunk of hunks) {
    if (hunk.oldLines > 0 && oldLine >= hunk.oldStart && oldLine < hunk.oldStart + hunk.oldLines) {
      // Unified diffs use 0 for a deleted first-line hunk; excerpts require 1-indexed lines.
      const newLine = Math.max(1, hunk.newStart);
      let oldCursor = hunk.oldStart;
      let newCursor = hunk.newStart;
      for (const line of hunk.lines) {
        if (line.kind === " ") {
          if (oldCursor === oldLine) return { line: newCursor, status: "unchanged" };
          oldCursor += 1;
          newCursor += 1;
        } else if (line.kind === "-") {
          if (oldCursor === oldLine) return { line: newLine, status: "in_changed_hunk" };
          oldCursor += 1;
        } else {
          newCursor += 1;
        }
      }
      return { line: newLine, status: "in_changed_hunk" };
    }
    if (oldLine < hunk.oldStart || (hunk.oldLines === 0 && oldLine === hunk.oldStart)) break;
    shift += hunk.newLines - hunk.oldLines;
  }
  return { line: oldLine + shift, status: shift === 0 ? "unchanged" : "moved" };
}
