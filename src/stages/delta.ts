import type { DiffHunk } from "../types.ts";
import type { PreparedFixCheckCandidate } from "./fixcheck.ts";

export type DeltaClass = "fix-local" | "substantive";

export interface DeltaClassification {
  hunks: DiffHunk[];
  classes: Map<DiffHunk, DeltaClass>;
  treatments: Map<DiffHunk, "light">;
}
export function classifyDeltaHunks(
  hunks: readonly DiffHunk[],
  candidates: readonly PreparedFixCheckCandidate[],
): DeltaClassification {
  const classes = new Map<DiffHunk, DeltaClass>();
  const treatments = new Map<DiffHunk, "light">();
  for (const hunk of hunks) {
    const classification = fixLocalHunk(hunk, candidates) ? "fix-local" : "substantive";
    classes.set(hunk, classification);
    if (classification === "fix-local") treatments.set(hunk, "light");
  }
  return { hunks: [...hunks], classes, treatments };
}

export function classifyScopedDeltaHunks(
  scopedHunks: readonly DiffHunk[],
  deltaHunks: readonly DiffHunk[],
  candidates: readonly PreparedFixCheckCandidate[],
  unverifiableFiles: ReadonlySet<string> = new Set(),
): DeltaClassification {
  const delta = classifyDeltaHunks(deltaHunks, candidates);
  const classes = new Map<DiffHunk, DeltaClass>();
  const treatments = new Map<DiffHunk, "light">();
  for (const scoped of scopedHunks) {
    const overlaps = deltaHunks.filter((deltaHunk) => hunkOverlap(scoped, deltaHunk));
    const scopedPositions = changedPositions(scoped);
    const fixLocalPositions = new Set(overlaps.flatMap(changedPositions));
    const classification =
      !unverifiableFiles.has(scoped.file) &&
      overlaps.length > 0 &&
      overlaps.length <= 20 &&
      overlaps.every((hunk) => delta.classes.get(hunk) === "fix-local") &&
      overlaps.flatMap(changedPositions).length <= 20 &&
      scopedPositions.length > 0 &&
      scopedPositions.every((line) => fixLocalPositions.has(line))
        ? "fix-local"
        : "substantive";
    classes.set(scoped, classification);
    if (classification === "fix-local") treatments.set(scoped, "light");
  }
  return { hunks: [...scopedHunks], classes, treatments };
}

function hunkOverlap(left: DiffHunk, right: DiffHunk): boolean {
  if (left.file !== right.file) return false;
  const leftStart = left.new_start;
  const leftEnd = leftStart + Math.max(left.new_lines, 1) - 1;
  const rightStart = right.new_start;
  const rightEnd = rightStart + Math.max(right.new_lines, 1) - 1;
  return leftStart <= rightEnd && rightStart <= leftEnd;
}

function fixLocalHunk(hunk: DiffHunk, candidates: readonly PreparedFixCheckCandidate[]): boolean {
  const positions = changedPositions(hunk);
  if (!positions.length || positions.length > 20) return false;
  return positions.every((line) =>
    candidates.some(
      (candidate) =>
        candidate.new_path === hunk.file &&
        line >= candidate.next_start - 10 &&
        line <= candidate.next_end + 10,
    ),
  );
}

function changedPositions(hunk: DiffHunk): number[] {
  const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.text);
  if (!header) return [];
  let line = Number(header[2]);
  const positions: number[] = [];
  for (const text of hunk.text.split(/\r?\n/).slice(1)) {
    if (text.startsWith("+")) {
      positions.push(line++);
    } else if (text.startsWith("-")) {
      positions.push(line);
    } else if (!text.startsWith("\\")) {
      line++;
    }
  }
  return positions;
}
