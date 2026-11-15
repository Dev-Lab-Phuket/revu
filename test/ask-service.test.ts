import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASK_MAX_CITATIONS, parseAskResponse, validateAskCitations } from "../src/ask/service.ts";

describe("ask response parser", () => {
  test("accepts complete plain or fenced answers with optional citations", () => {
    const expected = { answer: "ok", citations: [], answer_truncated: false };
    expect(parseAskResponse('{"answer":"ok"}')).toEqual(expected);
    expect(parseAskResponse('\x60\x60\x60json\n{"answer":"ok","citations":[]}\n\x60\x60\x60')).toEqual(
      expected,
    );
  });

  test("rejects incomplete, extra, and wrongly typed responses", () => {
    for (const value of [
      '\x60\x60\x60json\n{"answer":"ok"}',
      '{"answer":"ok","extra":true}',
      '{"answer":1}',
      '{"answer":"ok","citations":{}}',
    ])
      expect(parseAskResponse(value)).toBeUndefined();
  });

  test("truncates astral answers by Unicode code point", () => {
    expect(parseAskResponse(JSON.stringify({ answer: "😀".repeat(4_001) }))).toMatchObject({
      answer: "😀".repeat(4_000),
      answer_truncated: true,
    });
  });
});

describe("ask citations", () => {
  test("validates paths, ranges, quotes, normalization, and EOF", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-test-"));
    try {
      await writeFile(join(root, "a.ts"), "one\ntwo\n");
      await mkdir(join(root, "dir"));
      await symlink("a.ts", join(root, "in"));
      await symlink("/tmp", join(root, "out"));
      const result = await validateAskCitations(
        [
          { path: "a.ts", line: 2, quote: "two" },
          { path: "in", line: 1, end_line: 2, quote: "one\ntwo" },
          { path: "/etc/passwd", line: 1 },
          { path: "../x", line: 1 },
          { path: "out/x", line: 1 },
          { path: "missing", line: 1 },
          { path: "dir", line: 1 },
          { path: "a.ts", line: 0 },
          { path: "a.ts", line: 2, end_line: 1 },
          { path: "a.ts", line: 3 },
          { path: "a.ts", line: 2, quote: "miss" },
        ],
        root,
      );
      expect(result.valid).toEqual([
        { path: "a.ts", line: 2, quote: "two" },
        { path: "a.ts", line: 1, end_line: 2, quote: "one\ntwo" },
      ]);
      expect(result.dropped).toBe(9);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects over-large files and aggregate reads while memoizing files", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-test-"));
    try {
      await writeFile(join(root, "big.ts"), "x".repeat(2 * 1024 * 1024 + 1));
      await Promise.all(
        Array.from({ length: 5 }, (_, index) => writeFile(join(root, `${index}.ts`), "x".repeat(1_700_000))),
      );
      const result = await validateAskCitations(
        [
          { path: "big.ts", line: 1 },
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
      expect(result.dropped).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("caps model citations before processing surplus paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-ask-test-"));
    try {
      await writeFile(join(root, "source.ts"), "first\nsecond\n");
      const result = await validateAskCitations(
        [
          ...Array.from({ length: ASK_MAX_CITATIONS }, () => ({ path: "source.ts", line: 1 })),
          { path: "source.ts", line: 2 },
        ],
        root,
      );
      expect(result.valid).toEqual(
        Array.from({ length: ASK_MAX_CITATIONS }, () => ({ path: "source.ts", line: 1 })),
      );
      expect(result.dropped).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
