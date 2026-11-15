import { expect, test } from "bun:test";
import { chunkReviewInput } from "../src/input/chunk.ts";
import type { DiffHunk, ReviewInput } from "../src/types.ts";

const file = "large.ts";
const fixtures = [
  { name: "split export declaration", source: "const first=1\nexport const\n second=2;" },
  { name: "export list", source: "const first=1\nexport { first };" },
  { name: "double-quoted initializer", source: 'const first = "value"\nexport const second=2;' },
  { name: "single-quoted initializer", source: "const first = 'value'\nexport const second=2;" },
];

for (const { name, source: prefix } of fixtures)
  test(`falls back whole-file for ${name}`, () => {
    const source = [
      prefix,
      ...Array.from(
        { length: 401 - prefix.split("\n").length },
        (_, index) => `export const value${index} = ${index};`,
      ),
    ].join("\n");
    const hunk: DiffHunk = {
      file,
      new_start: 1,
      new_lines: 401,
      added_lines: Array.from({ length: 401 }, (_, index) => index + 1),
      text: `@@ -0,0 +1,401 @@\n${source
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
    const chunks = chunkReviewInput(
      input,
      new Map(),
      { maxFiles: 1, maxDiffLines: 100 },
      new Map([[file, { status: "ok", text: source }]]),
    );

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.work).toMatchObject({ kind: "ordinary", fallback: { file, reason: "unsupported" } });
    expect(chunks.some((chunk) => chunk.work?.kind === "file-level")).toBe(false);
    expect(chunks[0]?.work).not.toHaveProperty("exports");
  });
