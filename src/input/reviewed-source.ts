import type { DiffHunk } from "../types.ts";

export type ReviewedSourceStatus = "snapshot-unavailable" | "snapshot-mismatch" | "oversized" | "unsafe";

export type ReviewedSource = { status: "ok"; text: string } | { status: ReviewedSourceStatus };

export type ReviewedSources = ReadonlyMap<string, ReviewedSource>;

/** Validates diff geometry plus only the explicitly eligible added rows. */
export function validatesReviewedSource(source: string, hunks: DiffHunk[]): boolean {
  const lines = source.split(/\r?\n/);
  const eligible = new Set<number>();
  for (const hunk of hunks) {
    if (
      !Number.isSafeInteger(hunk.new_start) ||
      !Number.isSafeInteger(hunk.new_lines) ||
      hunk.new_start < 0 ||
      hunk.new_lines < 0 ||
      new Set(hunk.added_lines).size !== hunk.added_lines.length
    )
      return false;
    for (const line of hunk.added_lines) {
      if (!Number.isSafeInteger(line) || line < 1 || eligible.has(line)) return false;
      eligible.add(line);
    }
  }

  const seen = new Set<number>();
  for (const hunk of hunks) {
    const rows = hunk.text.replace(/\r\n/g, "\n").split("\n");
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(rows[0] ?? "");
    if (!header) return false;
    const oldStart = Number(header[1]);
    const oldCount = Number(header[2] ?? 1);
    const newStart = Number(header[3]);
    const newCount = Number(header[4] ?? 1);
    if (
      ![oldStart, oldCount, newStart, newCount].every(Number.isSafeInteger) ||
      oldStart < 0 ||
      oldCount < 0 ||
      newStart < 0 ||
      newCount < 0 ||
      hunk.new_start !== newStart ||
      hunk.new_lines !== newCount
    )
      return false;

    let oldRemaining = oldCount;
    let newRemaining = newCount;
    let line = newStart;
    const declared = new Set(hunk.added_lines);
    for (const row of rows.slice(1)) {
      if (row === "\\ No newline at end of file") continue;
      if (row.startsWith("+")) {
        if (newRemaining-- <= 0) return false;
        if (declared.delete(line)) {
          if (seen.has(line) || lines[line - 1] !== row.slice(1)) return false;
          seen.add(line);
        }
        line++;
      } else if (row.startsWith("-")) {
        if (oldRemaining-- <= 0) return false;
      } else if (row.startsWith(" ")) {
        if (oldRemaining-- <= 0 || newRemaining-- <= 0) return false;
        line++;
      } else return false;
    }
    if (oldRemaining !== 0 || newRemaining !== 0 || declared.size !== 0) return false;
  }
  return seen.size === eligible.size;
}
