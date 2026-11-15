import { describe, expect, test } from "bun:test";
import { classifyDeltaHunks, classifyScopedDeltaHunks } from "../src/stages/delta.ts";
import type { PreparedFixCheckCandidate } from "../src/stages/fixcheck.ts";
import type { DiffHunk } from "../src/types.ts";

function hunk(file: string, text: string, added_lines: number[]): DiffHunk {
  return { file, text, new_start: added_lines[0] ?? 1, new_lines: added_lines.length, added_lines };
}

const candidate = (path: string, start: number, end: number) =>
  ({ new_path: path, next_start: start, next_end: end }) as PreparedFixCheckCandidate;

describe("delta classes", () => {
  test("keeps comment-like and string-content hunks substantive", () => {
    const comments = [
      hunk("a.ts", "@@ -1 +1 @@\n+// explain this", [1]),
      hunk("a.py", "@@ -2 +2 @@\n+# explain this", [2]),
      hunk("a.sql", "@@ -3 +3 @@\n+-- explain this", [3]),
      hunk("a.ts", "@@ -4 +4 @@\n+/* explain this */", [4]),
      hunk("a.ts", "@@ -5 +5 @@\n+const template = `// enabled`;", [5]),
      hunk("a.py", '@@ -6 +6 @@\n+value = """# value"""', [6]),
    ];
    const result = classifyDeltaHunks(comments, []);
    expect(result.hunks).toEqual(comments);
    for (const comment of comments) expect(result.classes.get(comment)).toBe("substantive");
  });

  test("keeps mixed changed context substantive", () => {
    const mixed = hunk("a.ts", "@@ -1,2 +1,2 @@\n const enabled = true;\n-// disabled\n+// enabled", [2]);
    expect(classifyDeltaHunks([mixed], []).classes.get(mixed)).toBe("substantive");
  });

  test("routes only bounded changed-region candidates to light", () => {
    const local = hunk("a.ts", "@@ -20 +20 @@\n+return fixed;", [20]);
    const unchanged = hunk("a.ts", "@@ -80 +80 @@\n+return changed;", [80]);
    const result = classifyDeltaHunks([local, unchanged], [candidate("a.ts", 15, 25)]);
    expect(result.classes.get(local)).toBe("fix-local");
    expect(result.treatments.get(local)).toBe("light");
    expect(result.classes.get(unchanged)).toBe("substantive");
  });

  test("requires scoped changed positions to be fully covered by fix-local delta hunks", () => {
    const exact = hunk("a.ts", "@@ -20 +20 @@\n+return fixed;", [20]);
    const mixed = hunk("a.ts", "@@ -20,2 +20,2 @@\n+return fixed;\n+return changed;", [20, 21]);
    const second = hunk("a.ts", "@@ -21 +21 @@\n+return fixedToo;", [21]);
    const substantive = hunk(
      "a.ts",
      `@@ -20,21 +20,21 @@\n${Array.from({ length: 21 }, (_, index) => `+line ${index}`).join("\n")}`,
      Array.from({ length: 21 }, (_, index) => index + 20),
    );
    const unrelated = hunk("b.ts", "@@ -20 +20 @@\n+return fixed;", [20]);
    const malformed = hunk("a.ts", "+return fixed;", [20]);
    const cap = Array.from({ length: 21 }, () => exact);
    const classify = (scoped: DiffHunk, delta: DiffHunk[]) =>
      classifyScopedDeltaHunks([scoped], delta, [candidate("a.ts", 15, 25)]).classes.get(scoped);

    expect(classify(exact, [exact])).toBe("fix-local");
    expect(classify(mixed, [exact])).toBe("substantive");
    expect(classify(mixed, [exact, second])).toBe("fix-local");
    expect(classify(mixed, [exact, substantive])).toBe("substantive");
    expect(classify(exact, [unrelated])).toBe("substantive");
    expect(classify(malformed, [exact])).toBe("substantive");
    expect(classify(exact, cap)).toBe("substantive");
  });

  test("covers duplicate positions but keeps pure deletions in larger scoped hunks substantive", () => {
    const exact = hunk("a.ts", "@@ -20 +20 @@\n+return fixed;", [20]);
    const pureDeletion: DiffHunk = {
      file: "a.ts",
      text: "@@ -20 +20 @@\n-return old;",
      new_start: 20,
      new_lines: 0,
      added_lines: [],
    };
    const largerContext: DiffHunk = {
      file: "a.ts",
      text: "@@ -20,2 +20,2 @@\n-return old;\n kept;\n+return fixed;",
      new_start: 20,
      new_lines: 2,
      added_lines: [21],
    };
    const classify = (scoped: DiffHunk, delta: DiffHunk[]) =>
      classifyScopedDeltaHunks([scoped], delta, [candidate("a.ts", 15, 25)]).classes.get(scoped);

    expect(classify(exact, [exact, exact])).toBe("fix-local");
    expect(classify(largerContext, [pureDeletion])).toBe("substantive");
  });

  test("keeps code after comments and blank-line whitespace substantive", () => {
    const code = hunk("a.ts", "@@ -1 +1 @@\n+/* note */ code();", [1]);
    const blank = hunk("a.ts", "@@ -2 +2 @@\n-\n+  ", [2]);
    const result = classifyDeltaHunks([code, blank], []);
    expect(result.classes.get(code)).toBe("substantive");
    expect(result.classes.get(blank)).toBe("substantive");
  });

  test("keeps moved statements across unchanged context substantive", () => {
    const moved = hunk(
      "a.ts",
      "@@ -1,3 +1,3 @@\n-await validate(x);\n await save(x);\n+await validate(x);",
      [3],
    );
    expect(classifyDeltaHunks([moved], []).classes.get(moved)).toBe("substantive");
  });
});
