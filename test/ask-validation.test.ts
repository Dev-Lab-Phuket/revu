import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAskResponse, validateAskCitations } from "../src/ask/service.ts";
import { hasControl, hasUnsafeTextControl } from "../src/control.ts";

describe("terminal control predicates", () => {
  test("distinguishes permitted text separators from unsafe and path controls", () => {
    expect(hasUnsafeTextControl("\n\t\r")).toBe(false);
    expect(hasUnsafeTextControl("\x07\x7f\x9b")).toBe(true);
    expect(hasControl("\n\t")).toBe(true);
    expect(hasControl("\x00\x7f\x9b")).toBe(true);
  });
});
describe("parseAskResponse", () => {
  test("accepts plain JSON and a complete json fence with optional citations", () => {
    expect(parseAskResponse('{"answer":"plain"}')).toEqual({
      answer: "plain",
      citations: [],
      answer_truncated: false,
    });
    expect(parseAskResponse('\x60\x60\x60json\n{"answer":"fenced","citations":[]}\n\x60\x60\x60')).toEqual({
      answer: "fenced",
      citations: [],
      answer_truncated: false,
    });
  });

  test("rejects malformed fences and invalid response shapes", () => {
    for (const text of [
      '\x60\x60\x60json\n{"answer":"open"}',
      '{"answer":"close"}\n\x60\x60\x60',
      '{"answer":"extra","unexpected":true}',
      "[]",
      "null",
      '{"answer":1}',
      '{"answer":"bad citations","citations":{}}',
    ])
      expect(parseAskResponse(text)).toBeUndefined();
  });

  test("preserves 4000 Unicode code points and truncates 4001 astral code points", () => {
    expect(parseAskResponse(JSON.stringify({ answer: "é".repeat(4_000) }))).toMatchObject({
      answer: "é".repeat(4_000),
      answer_truncated: false,
    });
    expect(parseAskResponse(JSON.stringify({ answer: "😀".repeat(4_001) }))).toMatchObject({
      answer: "😀".repeat(4_000),
      answer_truncated: true,
    });
  });

  test("normalizes terminal controls before answer bounds", () => {
    expect(parseAskResponse(JSON.stringify({ answer: "one\x1b[2J\x07\x9b\r\ntwo\rthree" }))).toMatchObject({
      answer: "one[2J\ntwo\nthree",
      answer_truncated: false,
    });
    expect(parseAskResponse(JSON.stringify({ answer: `${"x".repeat(4_000)}\x1b` }))).toMatchObject({
      answer_truncated: false,
    });
    expect(parseAskResponse(JSON.stringify({ answer: `${"x".repeat(4_000)}\x1by` }))).toMatchObject({
      answer_truncated: true,
    });
  });

  test("keeps ask service outside presentation and feedback boundaries", async () => {
    const source = await readFile(new URL("../src/ask/service.ts", import.meta.url), "utf8");
    const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)]
      .map((match) => match[1])
      .filter((path): path is string => path !== undefined);
    expect(
      imports.some((path) => /(?:^|\/)(?:cli|feedback|memory)(?:\/|$)|output\/github(?:\/|$)/.test(path)),
    ).toBe(false);
  });
});

describe("validateAskCitations", () => {
  test("normalizes in-root paths and symlinks while rejecting escapes and path traversal", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-validation-"));
    const outside = await mkdtemp(join(tmpdir(), "revu-ask-outside-"));
    try {
      await writeFile(join(root, "file.ts"), "one\ntwo\n");
      await mkdir(join(root, "dir"));
      await writeFile(join(outside, "outside.ts"), "outside\n");
      await symlink("file.ts", join(root, "inside"));
      await symlink(join(outside, "outside.ts"), join(root, "escape"));

      const result = await validateAskCitations(
        [
          { path: "./file.ts", line: 1 },
          { path: "inside", line: 2, quote: "two" },
          { path: "dir/../file.ts", line: 1 },
          { path: "escape", line: 1 },
          { path: "/etc/passwd", line: 1 },
          { path: "", line: 1 },
        ],
        root,
      );

      expect(result.valid).toEqual([
        { path: "file.ts", line: 1 },
        { path: "file.ts", line: 2, quote: "two" },
      ]);
      expect(result.dropped).toBe(4);
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(outside, { recursive: true, force: true }),
      ]);
    }
  });

  test("validates files, line bounds, and verbatim quotes", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-validation-"));
    try {
      await writeFile(join(root, "source.ts"), "alpha\nbeta\n");
      await mkdir(join(root, "directory"));
      await writeFile(join(root, "large.ts"), "x".repeat(2 * 1024 * 1024 + 1));
      const result = await validateAskCitations(
        [
          { path: "source.ts", line: 1, end_line: 2, quote: "alpha\nbeta" },
          { path: "source.ts", line: 2 },
          { path: "source.ts", line: 3 },
          { path: "source.ts", line: 0 },
          { path: "source.ts", line: 1.5 },
          { path: "source.ts", line: 2, end_line: 1 },
          { path: "source.ts", line: 2, quote: "miss" },
          { path: "source.ts", line: 1, quote: "😀".repeat(501) },
          { path: "directory", line: 1 },
          { path: "missing.ts", line: 1 },
          { path: "large.ts", line: 1 },
        ],
        root,
      );

      expect(result.valid).toEqual([
        { path: "source.ts", line: 1, end_line: 2, quote: "alpha\nbeta" },
        { path: "source.ts", line: 2 },
      ]);
      expect(result.dropped).toBe(9);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("sanitizes citation quotes before their bound and source match", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-validation-"));
    try {
      await writeFile(join(root, "source.ts"), "one\n[2J\nthree\n");
      await writeFile(join(root, "capped.ts"), "x".repeat(500));
      await expect(
        validateAskCitations(
          [
            { path: "source.ts", line: 1, end_line: 3, quote: "one\r\n\x1b[2J\x07\x9b\rthree" },
            { path: "capped.ts", line: 1, quote: `\x1b${"x".repeat(500)}` },
          ],
          root,
        ),
      ).resolves.toEqual({
        valid: [
          { path: "source.ts", line: 1, end_line: 3, quote: "one\n[2J\nthree" },
          { path: "capped.ts", line: 1, quote: "x".repeat(500) },
        ],
        dropped: 0,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("drops malformed entries without dropping valid citations", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-validation-"));
    try {
      await writeFile(join(root, "source.ts"), "line\n");
      const result = await validateAskCitations(
        [
          { path: "source.ts", line: 1 },
          null,
          [],
          { path: 1, line: 1 },
          { path: "source.ts", line: "1" },
          { path: "source.ts", line: 1, end_line: "1" },
          { path: "source.ts", line: 1, quote: 1 },
          { path: "source.ts", line: 1, extra: true },
          { path: "x".repeat(1_025), line: 1 },
        ],
        root,
      );

      expect(result).toEqual({ valid: [{ path: "source.ts", line: 1 }], dropped: 8 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("enforces aggregate budget once per distinct file", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-validation-"));
    try {
      const files = Array.from({ length: 5 }, (_, index) => join(root, `${String(index)}.ts`));
      await Promise.all(files.map((file) => writeFile(file, "x".repeat(1_700_000))));
      const result = await validateAskCitations(
        [
          { path: "0.ts", line: 1 },
          { path: "0.ts", line: 1 },
          { path: "1.ts", line: 1 },
          { path: "2.ts", line: 1 },
          { path: "3.ts", line: 1 },
          { path: "4.ts", line: 1 },
        ],
        root,
      );

      expect(result.valid).toHaveLength(5);
      expect(result.dropped).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
