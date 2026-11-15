import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEOWNERS_MAX_BYTES,
  CODEOWNERS_MAX_DIAGNOSTICS,
  CODEOWNERS_MAX_RULES,
  isSafeRepoPath,
  loadCodeowners,
  matchCodeowners,
  parseCodeowners,
} from "../src/scan/codeowners.ts";
import { parseBlameOwner, resolveOwnership } from "../src/scan/ownership.ts";

const nl = String.fromCharCode(10);
const owners = (text: string) => parseCodeowners(text).rules;

test("loads only the first CODEOWNERS location in GitHub order", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-codeowners-"));
  try {
    await mkdir(join(root, ".github"));
    await mkdir(join(root, "docs"));
    await writeFile(join(root, ".github", "CODEOWNERS"), "* @first");
    await writeFile(join(root, "CODEOWNERS"), "* @root");
    await writeFile(join(root, "docs", "CODEOWNERS"), "* @docs");
    const loaded = await loadCodeowners(root);
    expect(loaded.path).toBe(".github/CODEOWNERS");
    expect(matchCodeowners(loaded, "src/a.ts")?.owners).toEqual(["@first"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("matches documented subset, preserves order, casing, and owner tokens", () => {
  const parsed = parseCodeowners(
    [
      "* @all",
      "/root/ @root",
      "foo/ @nested",
      "docs/* @immediate",
      "src/**/a.ts @recursive",
      "src/a.ts @last one@example.com",
    ].join(nl),
  );
  expect(matchCodeowners(parsed, "src/a.ts")?.owners).toEqual(["@last", "one@example.com"]);
  expect(matchCodeowners(parsed, "root/a.ts")?.owners).toEqual(["@root"]);
  expect(matchCodeowners(parsed, "x/foo/a.ts")?.owners).toEqual(["@nested"]);
  expect(matchCodeowners(parsed, "docs/a.ts")?.owners).toEqual(["@immediate"]);
  expect(matchCodeowners(parsed, "docs/deep/a.ts")?.owners).toEqual(["@all"]);
  expect(matchCodeowners(parsed, "src/deep/a.ts")?.owners).toEqual(["@recursive"]);
  expect(matchCodeowners(parsed, "SRC/a.ts")?.owners).toEqual(["@all"]);
});

test("rejects unsupported or malformed input within bounds", () => {
  const parsed = parseCodeowners(
    ["# comment", "", "!src @no", "[ab] @no", "\\#not-comment @no", "src @ok @org/team", "src @bad!"].join(
      nl,
    ),
  );
  expect(parsed.rules).toEqual([{ pattern: "src", owners: ["@ok", "@org/team"], line: 6 }]);
  expect(parsed.diagnostics).toHaveLength(4);
  expect(isSafeRepoPath(`src/${String.fromCharCode(0)}a.ts`)).toBe(false);
  expect(owners(`src/${String.fromCharCode(0)}a.ts @no`)).toEqual([]);
  const capped = parseCodeowners(
    Array.from({ length: CODEOWNERS_MAX_RULES + 2 }, (_, i) => `x${i} @a`).join(nl),
  );
  expect(capped.rules).toHaveLength(CODEOWNERS_MAX_RULES);
  const diagnostics = parseCodeowners(
    Array.from({ length: CODEOWNERS_MAX_DIAGNOSTICS + 2 }, () => "!bad @a").join(nl),
  );
  expect(diagnostics.diagnostics).toHaveLength(CODEOWNERS_MAX_DIAGNOSTICS);
});

test("rejects oversized first CODEOWNERS file without falling through", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-codeowners-"));
  try {
    await writeFile(join(root, "CODEOWNERS"), "x".repeat(CODEOWNERS_MAX_BYTES));
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "CODEOWNERS"), "* @later");
    const loaded = await loadCodeowners(root);
    expect(loaded.path).toBe("CODEOWNERS");
    expect(loaded.rules).toEqual([]);
    expect(loaded.diagnostics[0]).toContain("exceeds");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CODEOWNERS wins; otherwise blame uses the scanned commit and normalized porcelain email", async () => {
  let argv: string[] = [];
  const runner = async (_cwd: string, value: string[]) => {
    argv = value;
    return {
      code: 0,
      stdout: [
        "abc 1 3 1",
        "author Test Name",
        "author-mail <author@example.com>",
        "\tsource author-mail <ignored@example.com>",
      ].join(nl),
      stderr: "",
    };
  };
  const codeowners = parseCodeowners("src/a.ts @owner");
  expect(
    (
      await resolveOwnership({
        cwd: "/repo",
        file: "src/a.ts",
        line: 3,
        head: "scanned-head",
        codeowners,
        run: runner,
      })
    ).source,
  ).toBe("codeowners");
  const resolution = await resolveOwnership({
    cwd: "/repo",
    file: "src/a.ts",
    line: 3,
    head: "scanned-head",
    run: runner,
  });
  expect(resolution).toMatchObject({ owners: ["author@example.com"], source: "blame" });
  expect(argv).toEqual(["git", "blame", "--line-porcelain", "-L", "3,3", "scanned-head", "--", "src/a.ts"]);
  expect(parseBlameOwner(`author-mail <a@example.com>${nl}\tauthor-mail <bad@example.com>`)).toBe(
    "a@example.com",
  );
  expect(parseBlameOwner(`\tsource${nl}author-mail <fake@example.com>`)).toBeUndefined();
});

test("bounds blame output and terminates timed-out processes", async () => {
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      controller.close();
    },
  });
  const closed = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
  const signals: string[] = [];
  const overflow = await resolveOwnership({
    cwd: "/repo",
    file: "a.ts",
    line: 1,
    head: "scanned-head",
    spawn: () => ({
      stdout: oversized,
      stderr: closed,
      exited: Promise.resolve(0),
      kill: (signal) => signals.push(signal ?? ""),
    }),
  });
  expect(overflow.source).toBe("none");
  expect(signals).toContain("SIGTERM");
  expect(signals).toContain("SIGKILL");

  let close!: () => void;
  let exit!: (code: number) => void;
  const pending = new ReadableStream<Uint8Array>({
    start(controller) {
      close = () => controller.close();
    },
  });
  const timeoutSignals: string[] = [];
  const timedOut = await resolveOwnership({
    cwd: "/repo",
    file: "a.ts",
    line: 1,
    head: "scanned-head",
    timeoutMs: 1,
    spawn: () => ({
      stdout: pending,
      stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      exited: new Promise<number>((resolve) => {
        exit = resolve;
      }),
      kill: (signal) => {
        timeoutSignals.push(signal ?? "");
        close();
        exit(1);
      },
    }),
  });
  expect(timedOut.source).toBe("none");
  expect(timeoutSignals).toContain("SIGTERM");
  expect(timeoutSignals).toContain("SIGKILL");
});

test("normalizes bare fallback logins without changing owner precedence or emails", async () => {
  const failed = async () => ({ code: 1, stdout: "", stderr: "nope" });
  expect(
    await resolveOwnership({
      cwd: "/repo",
      file: "a.ts",
      line: 1,
      head: "scanned-head",
      fallbackOwner: "octocat",
      run: failed,
    }),
  ).toMatchObject({ owners: ["@octocat"], source: "fallback" });
  expect(
    await resolveOwnership({
      cwd: "/repo",
      file: "a.ts",
      line: 1,
      head: "scanned-head",
      fallbackOwner: "@octocat",
      run: failed,
    }),
  ).toMatchObject({ owners: ["@octocat"], source: "fallback" });
  expect(
    await resolveOwnership({
      cwd: "/repo",
      file: "a.ts",
      line: 1,
      head: "scanned-head",
      fallbackOwner: "octocat",
      codeowners: parseCodeowners("a.ts @codeowners owner@example.com"),
      run: failed,
    }),
  ).toMatchObject({ owners: ["@codeowners", "owner@example.com"], source: "codeowners" });
  const invalid = await resolveOwnership({
    cwd: "/repo",
    file: "a.ts",
    line: 1,
    head: "scanned-head",
    fallbackOwner: "not-valid!",
    run: failed,
  });
  expect(invalid).toMatchObject({ owners: [], source: "none" });
  expect(invalid.diagnostics).toContain("invalid fallback owner");
});

test("malformed blame output and unsafe locations fail closed", async () => {
  expect(
    await resolveOwnership({
      cwd: "/repo",
      file: "a.ts",
      line: 1,
      head: "scanned-head",
      run: async () => ({ code: 0, stdout: "author-mail <not-valid>", stderr: "" }),
    }),
  ).toMatchObject({ owners: [], source: "none" });
  let called = false;
  const run = async () => {
    called = true;
    return { code: 0, stdout: "", stderr: "" };
  };
  expect(
    await resolveOwnership({
      cwd: "/repo",
      file: "../a.ts",
      line: 0,
      head: "scanned-head",
      fallbackOwner: "octocat",
      run,
    }),
  ).toMatchObject({ owners: ["@octocat"], source: "fallback" });
  expect(called).toBe(false);
});
