import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReviewedSources, prepareStagedInput } from "../src/input/git.ts";
import { type ReviewedSources, validatesReviewedSource } from "../src/input/reviewed-source.ts";
import type { DiffHunk } from "../src/types.ts";

const many = (prefix: string, eol = "\n", ending = eol) =>
  `${Array.from({ length: 401 }, (_, index) => `${prefix}-${index + 1}`).join(eol)}${ending}`;

const hunk = (file: string, text: string, eol = "\n", noNewline = false): DiffHunk => {
  const rows = text.endsWith(eol) ? text.slice(0, -eol.length).split(eol) : text.split(eol);
  return {
    file,
    text: [
      `@@ -0,0 +1,${rows.length} @@`,
      ...rows.map((row) => `+${row}`),
      ...(noNewline ? ["\\ No newline at end of file"] : []),
    ].join("\n"),
    new_start: 1,
    new_lines: rows.length,
    added_lines: rows.map((_, index) => index + 1),
  };
};

test("validates eligible subsets and rejects geometry, source, and marker drift", () => {
  const text = "one\ntwo\nthree\n";
  const base = (): DiffHunk => ({
    file: "source.ts",
    new_start: 1,
    new_lines: 3,
    added_lines: [2],
    text: "@@ -0,0 +1,3 @@\n+one\n+two\n+three\n\\ No newline at end of file",
  });
  expect(validatesReviewedSource(text, [base()])).toBe(true);
  expect(validatesReviewedSource(text.replace("two", "other"), [base()])).toBe(false);
  const duplicate = base();
  duplicate.added_lines = [2, 2];
  expect(validatesReviewedSource(text, [duplicate])).toBe(false);
  const missing = base();
  missing.added_lines = [4];
  expect(validatesReviewedSource(text, [missing])).toBe(false);
  const malformed = base();
  malformed.text = malformed.text.replace("No newline at end of file", "No newline");
  expect(validatesReviewedSource(text, [malformed])).toBe(false);
  const count = base();
  count.text = count.text.replace("+1,3", "+1,2");
  expect(validatesReviewedSource(text, [count])).toBe(false);
});

const status = (sources: ReviewedSources, path: string) => sources.get(path)?.status;

async function fixture(): Promise<string> {
  return mkdtemp(join(tmpdir(), "revu-reviewed-source-"));
}

async function run(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
}

test("loads only files with more than 400 distinct added lines", async () => {
  const cwd = await fixture();
  try {
    const text = many("reviewed");
    await writeFile(join(cwd, "large.ts"), text);
    await writeFile(join(cwd, "small.ts"), text);
    const small = hunk("small.ts", text);
    small.added_lines = small.added_lines.slice(0, 400);
    const sources = await loadReviewedSources({ cwd, hunks: [hunk("large.ts", text), small] });
    expect([...sources.keys()]).toEqual(["large.ts"]);
    expect(sources.get("large.ts")).toEqual({ status: "ok", text });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("rejects malformed hunk metadata, duplicate coordinates, and mismatched snapshots", async () => {
  const cwd = await fixture();
  try {
    const text = many("reviewed");
    await writeFile(join(cwd, "source.ts"), text);
    const malformed = hunk("source.ts", text);
    malformed.text = malformed.text.replace("@@ -0,0 +1,401 @@", "not a hunk");
    const counters = hunk("source.ts", text);
    counters.new_lines = 400;
    const duplicate = hunk("source.ts", text);
    duplicate.added_lines[400] = 400;
    const mismatch = hunk("source.ts", text);
    await writeFile(join(cwd, "mismatch.ts"), many("other"));
    mismatch.file = "mismatch.ts";
    const sources = await loadReviewedSources({ cwd, hunks: [malformed, counters, duplicate, mismatch] });
    expect([...sources.entries()].map(([path, source]) => [path, source.status])).toEqual([
      ["mismatch.ts", "snapshot-mismatch"],
      ["source.ts", "snapshot-mismatch"],
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("accepts CRLF snapshots and no-newline markers", async () => {
  const cwd = await fixture();
  try {
    const text = many("reviewed", "\r\n", "");
    await writeFile(join(cwd, "source.ts"), text);
    const sources = await loadReviewedSources({ cwd, hunks: [hunk("source.ts", text, "\r\n", true)] });
    expect(sources.get("source.ts")).toEqual({ status: "ok", text });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("returns unsafe for escaped, symlinked, and nonregular paths", async () => {
  const cwd = await fixture();
  const outside = await fixture();
  try {
    const text = many("reviewed");
    await writeFile(join(outside, "outside.ts"), text);
    await mkdir(join(cwd, "dir"));
    await symlink(outside, join(cwd, "dir", "link"), "dir");
    await symlink(join(outside, "outside.ts"), join(cwd, "final.ts"), "file");
    await mkdir(join(cwd, "folder.ts"));
    const sources = await loadReviewedSources({
      cwd,
      hunks: [
        hunk("../escape.ts", text),
        hunk("/absolute.ts", text),
        hunk("dir/link/outside.ts", text),
        hunk("final.ts", text),
        hunk("folder.ts", text),
      ],
    });
    expect(sources.size).toBeGreaterThan(0);
    expect([...sources.values()].every((source) => source.status === "unsafe")).toBe(true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("bounds pre-read bytes and propagates aborts", async () => {
  const cwd = await fixture();
  try {
    const text = many("reviewed");
    await writeFile(join(cwd, "large.ts"), "x".repeat(2 * 1024 * 1024 + 1));
    expect(status(await loadReviewedSources({ cwd, hunks: [hunk("large.ts", text)] }), "large.ts")).toBe(
      "oversized",
    );

    const entry = new AbortController();
    entry.abort(new Error("entry abort"));
    await expect(loadReviewedSources({ cwd, hunks: [hunk("large.ts", text)] }, entry.signal)).rejects.toThrow(
      "entry abort",
    );
    const empty = new AbortController();
    empty.abort(new Error("empty abort"));
    await expect(loadReviewedSources({ cwd, hunks: [] }, empty.signal)).rejects.toThrow("empty abort");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("reads prepared staged cwd instead of HEAD", async () => {
  const repo = await fixture();
  try {
    const head = many("head");
    const staged = many("staged");
    await run(repo, ["init"]);
    await run(repo, ["config", "user.email", "test@example.com"]);
    await run(repo, ["config", "user.name", "Test"]);
    await writeFile(join(repo, "source.ts"), head);
    await run(repo, ["add", "source.ts"]);
    await run(repo, ["commit", "-m", "base"]);
    await writeFile(join(repo, "source.ts"), staged);
    await run(repo, ["add", "source.ts"]);
    const input = await prepareStagedInput(repo);
    try {
      expect(input.hunks[0]?.added_lines).toHaveLength(401);
      expect(await loadReviewedSources(input)).toEqual(
        new Map([["source.ts", { status: "ok", text: staged }]]),
      );
    } finally {
      await input.cleanup();
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
