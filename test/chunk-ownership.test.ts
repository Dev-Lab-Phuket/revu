import { expect, test } from "bun:test";
import { chunkReviewInput, isReportableSpan, projectOwnedRows } from "../src/input/chunk.ts";
import type { DiffHunk, ReviewInput } from "../src/types.ts";

const file = "src/example.ts";
const source = Array.from({ length: 601 }, (_, index) => `export const value${index} = ${index};`).join("\n");
const lines = Array.from({ length: 601 }, (_, index) => index + 1);
const hunk: DiffHunk = {
  file,
  new_start: 1,
  new_lines: 601,
  added_lines: lines,
  text: `@@ -0,0 +1,601 @@\n${source
    .split("\n")
    .map((line) => `+${line}`)
    .join("\n")}`,
};
const input: ReviewInput = {
  repo: "repo",
  cwd: "repo",
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: [file],
  hunks: [hunk],
};

test("declaration chunks retain original hunk evidence and disjoint eligible ownership", () => {
  const chunks = chunkReviewInput(
    input,
    new Map(),
    { maxFiles: 1, maxDiffLines: 100 },
    new Map([[file, { status: "ok", text: source }]]),
  );
  const bodies = chunks.filter((chunk) => chunk.work?.kind === "body");
  const fileLevel = chunks.find((chunk) => chunk.work?.kind === "file-level");
  expect(bodies).toHaveLength(3);
  expect(bodies.every((chunk) => chunk.hunks[0] === hunk)).toBe(true);
  expect(fileLevel?.hunks).toEqual([hunk]);
  expect(
    bodies
      .flatMap((chunk) =>
        chunk.work?.kind === "body"
          ? chunk.work.owned_added.flatMap((range) =>
              Array.from({ length: range.end - range.start + 1 }, (_, index) => range.start + index),
            )
          : [],
      )
      .sort((a, b) => a - b),
  ).toEqual(lines);
  expect(bodies.every((chunk) => chunk.work?.kind === "body" && chunk.work.file_end === 601)).toBe(true);
  expect(fileLevel?.work).toMatchObject({ kind: "file-level", file_end: 601 });
});

test("eligible file without reviewed source is isolated fallback", () => {
  const [chunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  expect(chunk?.work).toMatchObject({ kind: "ordinary", fallback: { file, reason: "snapshot-unavailable" } });
  expect(chunk?.hunks).toEqual([hunk]);
});

test("assigns deletion blocks to next new-side group and falls back out of range", () => {
  const replacement: DiffHunk = {
    ...hunk,
    text: hunk.text.replace("@@ -0,0", "@@ -1,1").replace("\n+", "\n-old\n+"),
  };
  const eof: DiffHunk = {
    file,
    new_start: 601,
    new_lines: 0,
    added_lines: [],
    text: "@@ -601,1 +601,0 @@\n-old",
  };
  const chunks = chunkReviewInput(
    { ...input, hunks: [replacement, eof] },
    new Map(),
    { maxFiles: 1, maxDiffLines: 100 },
    new Map([[file, { status: "ok", text: source }]]),
  );
  const bodies = chunks.filter((chunk) => chunk.work?.kind === "body");
  expect(bodies).toHaveLength(3);
  expect(bodies[0]?.hunks).toContain(replacement);
  expect(bodies.at(-1)?.hunks).toContain(eof);

  const invalid: DiffHunk = { ...eof, new_start: 999, text: "@@ -999,1 +999,0 @@\n-old" };
  expect(
    chunkReviewInput(
      { ...input, hunks: [replacement, invalid] },
      new Map(),
      { maxFiles: 1, maxDiffLines: 100 },
      new Map([[file, { status: "ok", text: source }]]),
    )[0]?.work,
  ).toMatchObject({ kind: "ordinary", fallback: { file, reason: "snapshot-mismatch" } });
});

test("projects truthful rows with eligible additions and deletion anchors", () => {
  const projected = projectOwnedRows(
    [
      {
        file,
        new_start: 4,
        new_lines: 4,
        added_lines: [6],
        text: "@@ -4,3 +4,4 @@\n old4\n-old5\n+visible\n+eligible\n old6",
      },
    ],
    [{ start: 4, end: 7 }],
    [{ start: 6, end: 6 }],
  );
  expect(projected).toEqual([
    { classification: "context-only", old_line: 4, new_line: 4, text: "old4" },
    { classification: "reportable-deletion", old_line: 5, new_line: 5, text: "old5" },
    { classification: "context-only", old_line: 6, new_line: 5, text: "visible" },
    { classification: "reportable-added", old_line: 6, new_line: 6, text: "eligible" },
    { classification: "context-only", old_line: 6, new_line: 7, text: "old6" },
  ]);
  expect(isReportableSpan(projected, 5, 6)).toBe(true);
  expect(isReportableSpan(projected, 4)).toBe(false);
  expect(isReportableSpan(projected, 6, 7)).toBe(false);

  const eof = projectOwnedRows(
    [{ file, new_start: 9, new_lines: 0, added_lines: [], text: "@@ -9,1 +9,0 @@\n-old" }],
    [{ start: 1, end: 9 }],
    [],
    9,
  );
  expect(eof).toEqual([{ classification: "reportable-deletion", old_line: 9, new_line: 10, text: "old" }]);
});

test("projects mixed EOF deletion only with complete file geometry", () => {
  const mixed: DiffHunk = {
    file,
    new_start: 9,
    new_lines: 1,
    added_lines: [],
    text: "@@ -9,2 +9,1 @@\n kept\n-deleted",
  };
  const final = projectOwnedRows([mixed], [{ start: 1, end: 9 }], [], 9);
  expect(final.at(-1)).toEqual({
    classification: "reportable-deletion",
    old_line: 10,
    new_line: 10,
    text: "deleted",
  });
  expect(isReportableSpan(final, 10)).toBe(true);

  const boundary: DiffHunk = { ...mixed, new_start: 4, text: "@@ -4,2 +4,1 @@\n kept\n-deleted" };
  expect(projectOwnedRows([boundary], [{ start: 1, end: 4 }], [], 9)).toEqual([
    { classification: "context-only", old_line: 4, new_line: 4, text: "kept" },
  ]);
  expect(projectOwnedRows([boundary], [{ start: 5, end: 9 }], [], 9)).toEqual([
    { classification: "reportable-deletion", old_line: 5, new_line: 5, text: "deleted" },
  ]);

  const beyond = { ...mixed, new_start: 10, text: "@@ -10,2 +10,1 @@\n kept\n-deleted" };
  expect(projectOwnedRows([beyond], [{ start: 1, end: 9 }], [], 9)).toEqual([]);
});

test("proves file extent for sparse bodies and only final EOF owners", () => {
  const sparse: DiffHunk = {
    file,
    new_start: 1,
    new_lines: 20,
    added_lines: [10],
    text: `@@ -1,0 +1,20 @@\n${Array.from({ length: 20 }, (_, i) => `+line${i + 1}`).join("\n")}`,
  };
  expect(
    isReportableSpan(projectOwnedRows([sparse], [{ start: 1, end: 300 }], [{ start: 10, end: 10 }], 600), 10),
  ).toBe(true);

  const eof: DiffHunk = {
    file,
    new_start: 600,
    new_lines: 0,
    added_lines: [],
    text: "@@ -600,1 +600,0 @@\n-old",
  };
  expect(isReportableSpan(projectOwnedRows([eof], [{ start: 301, end: 600 }], [], 600), 601)).toBe(true);
  expect(isReportableSpan(projectOwnedRows([eof], [{ start: 1, end: 300 }], [], 600), 601)).toBe(false);
  expect(isReportableSpan(projectOwnedRows([eof], [{ start: 1, end: 599 }], [], 600), 601)).toBe(false);
});

test("file-level projection exposes only eligible additions", () => {
  const visible: DiffHunk = {
    file,
    new_start: 1,
    new_lines: 3,
    added_lines: [3],
    text: "@@ -0,0 +1,3 @@\n+one\n+two\n+three",
  };
  const rows = projectOwnedRows([visible], [{ start: 1, end: 3 }], [{ start: 3, end: 3 }], 3);
  expect(isReportableSpan(rows, 3)).toBe(true);
  expect(isReportableSpan(rows, 2)).toBe(false);
});
