import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { type Golden, parseGolden } from "../src/bench/index.ts";
import { captureGolden, goldenFromThreads, writeGolden } from "../src/bench/record.ts";
import { validateSuggestion } from "../src/output/suggestion.ts";
import type { Finding } from "../src/types.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { inlineBody } from "../src/vcs/provider.ts";

const sha = "a".repeat(40);
const base = "b".repeat(40);
const fingerprint = "1".repeat(40);
const ref = { repo: "owner/repo", number: 7 };

function golden(): Golden {
  return {
    version: 1,
    repo: "owner/repo",
    pr: 7,
    head_sha: sha,
    base_sha: base,
    captured_at: "2026-01-01T00:00:00.000Z",
    complete: true,
    entries: [],
  };
}

function thread(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    isResolved: false,
    isOutdated: false,
    path: "src/a.ts",
    line: 7,
    diffSide: "RIGHT",
    originalLine: 5,
    comments: {
      nodes: [
        {
          id: `c-${id}`,
          body: `Title ${id}\n<!-- revu:${fingerprint} -->`,
          isMinimized: false,
          author: { __typename: "Bot", login: "revu" },
          originalCommit: { oid: sha },
        },
      ],
    },
    ...overrides,
  };
}

function page(
  nodes: unknown[],
  hasNextPage = false,
  endCursor: string | null = null,
  head = sha,
  baseOid = base,
) {
  return {
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          baseRefOid: baseOid,
          reviewThreads: { pageInfo: { hasNextPage, endCursor }, nodes },
        },
      },
    },
  };
}

describe("benchmark Slice B VCS capture", () => {
  test("fake gh uses the current Bun executable without PATH lookup", async () => {
    const response = page([]);
    const { dir, bin, log } = await fakeGh([response]);
    try {
      // No bun or mise shim is available in this child-only PATH.
      const child = Bun.spawn([bin, "api", "graphql", "--input", "-"], {
        env: { PATH: dir },
        stdin: new Blob([JSON.stringify({ query: "fixture boundary" })]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(JSON.parse(stdout)).toEqual(response);
      expect(await callsFrom(log)).toEqual([
        { input: JSON.stringify({ query: "fixture boundary" }), argv: ["api", "graphql", "--input", "-"] },
      ]);
      expect((await Bun.file(bin).text()).split("\n")[0]).toBe("#!/bin/sh");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fake gh preserves spaced and quoted Bun paths and forwarded arguments", async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), "revu-bench-bun '\"-"));
    try {
      const bunPath = join(runtimeDir, "bun");
      await symlink(process.execPath, bunPath);
      const response = page([]);
      const { dir, bin, log } = await fakeGh([response], bunPath);
      try {
        const argv = ["api", "graphql", "--input", "-", "space 'quoted' \"argument\"", "", "$HOME"];
        const input = JSON.stringify({ query: "fixture boundary" });
        const child = Bun.spawn([bin, ...argv], {
          env: { PATH: dir },
          stdin: new Blob([input]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(JSON.parse(stdout)).toEqual(response);
        expect(await callsFrom(log)).toEqual([{ input, argv }]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      await rm(runtimeDir, { recursive: true, force: true });
    }
  });

  test(">100 all-author threads paginate and retain only root comments", async () => {
    const first = Array.from({ length: 100 }, (_, index) => thread(`t${index}`));
    first[0] = thread("mapped", {
      isResolved: true,
      isOutdated: true,
      diffSide: "LEFT",
      comments: {
        nodes: [
          {
            id: "root",
            body: `Mapped title\n<!-- revu:${fingerprint} -->`,
            isMinimized: true,
            author: { __typename: "Bot", login: "revu" },
          },
          { id: "reply", body: "reply must not become root", author: { __typename: "User", login: "octo" } },
        ],
      },
    });
    const { dir, bin, log } = await fakeGh([page(first, true, "next"), page([thread("t100")]), page([])]);
    try {
      const result = await new GhVcsProvider(bin).listAllThreads(ref);
      expect(result).toMatchObject({ complete: true, repo: "owner/repo", head_sha: sha, base_sha: base });
      expect(result.threads).toHaveLength(101);
      expect(result.threads[0]).toMatchObject({
        id: "mapped",
        resolved: true,
        outdated: true,
        side: "LEFT",
        minimized: true,
        root: { id: "root", body: `Mapped title\n<!-- revu:${fingerprint} -->` },
      });
      expect(result.threads[0]?.root?.body).not.toContain("reply");
      const calls = await callsFrom(log);
      expect(calls).toHaveLength(3);
      const first = JSON.parse(calls[0]?.input ?? "{}");
      expect(first.query).toContain("comments(first: 1)");
      expect(first.query).toContain("diffSide");
      expect(first.query).not.toContain("line side originalLine");
      expect(first.variables).toEqual({ owner: "owner", name: "repo", number: 7, after: null });
      expect(JSON.parse(calls[1]?.input ?? "{}").variables.after).toBe("next");
      expect(JSON.parse(calls[2]?.input ?? "{}").variables.after).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("thread cap stops pagination and marks capture incomplete", async () => {
    const threads = Array.from({ length: 401 }, (_, index) => thread(`t${index}`));
    const { dir, bin, log } = await fakeGh([page(threads, true, "next")]);
    try {
      const result = await new GhVcsProvider(bin).listAllThreads(ref);
      expect(result).toMatchObject({ complete: false, reasons: ["thread cap reached"] });
      expect(result.threads).toHaveLength(400);
      expect(await callsFrom(log)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("maps roots, title/source/fingerprint and absent root deterministically", () => {
    const result = goldenFromThreads(
      {
        complete: true,
        reasons: [],
        repo: "owner/repo",
        pr: 7,
        head_sha: sha,
        base_sha: base,
        threads: [
          {
            id: "one",
            root: {
              id: "comment",
              body: `Title\n<!-- revu:${fingerprint} -->`,
              author: "revu",
              author_type: "Bot",
            },
            file: "src/a.ts",
            line: 9,
            side: "LEFT",
            original_line: 7,
            original_commit: sha,
            resolved: true,
            outdated: true,
            minimized: true,
            fingerprint,
          },
          {
            id: "missing",
            root: null,
            file: null,
            line: null,
            side: null,
            original_line: null,
            original_commit: null,
            resolved: false,
            outdated: false,
            minimized: false,
            fingerprint: null,
          },
        ],
      },
      "2026-01-01T00:00:00.000Z",
    );
    expect(result.entries).toEqual([
      expect.objectContaining({
        title: "Title",
        source: "revu",
        source_kind: "bot",
        fingerprint,
        resolved: true,
        outdated: true,
        minimized: true,
        side: "LEFT",
      }),
      expect.objectContaining({
        comment_id: null,
        title: "[missing root comment]",
        body: "[missing root comment]",
        source: null,
        source_kind: "unknown",
        fingerprint: null,
      }),
    ]);
  });

  test("excludes inline agent prompts from golden bodies", () => {
    const body = inlineBody({
      id: fingerprint,
      fingerprint,
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "src/a.ts",
      line: 9,
      title: "Title",
      body: "Original body",
      suggestion:
        "</details>\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n```text\n@user <html>\n```",
      confidence: 1,
      verdict: "real",
    });
    const golden = goldenFromThreads({
      complete: true,
      reasons: [],
      repo: "owner/repo",
      pr: 7,
      head_sha: sha,
      base_sha: base,
      threads: [
        {
          id: "one",
          root: { id: "comment", body, author: "revu", author_type: "Bot" },
          file: "src/a.ts",
          line: 9,
          side: "RIGHT",
          original_line: 9,
          original_commit: sha,
          resolved: false,
          outdated: false,
          minimized: false,
          fingerprint,
        },
      ],
    });
    expect(golden.entries[0]).toMatchObject({
      title: "Original body",
      body: `Original body\n\n<!-- revu:${fingerprint} -->`,
    });
  });

  test("bounds captured bodies while retaining full-body fingerprints", async () => {
    const body = `Title ${"x".repeat(20_000)}\n<!-- revu:${fingerprint} -->`;
    const { dir, bin } = await fakeGh([
      page([
        thread("long", {
          comments: {
            nodes: [
              {
                id: "c-long",
                body,
                isMinimized: false,
                author: { __typename: "Bot", login: "revu" },
                originalCommit: { oid: sha },
              },
            ],
          },
        }),
      ]),
      page([]),
    ]);
    try {
      const result = await new GhVcsProvider(bin).listAllThreads(ref);
      expect(result).toMatchObject({ complete: true });
      expect(result.threads[0]).toMatchObject({ fingerprint, root: { body: body.slice(0, 16_384) } });
      expect(goldenFromThreads(result).entries[0]?.body).toHaveLength(16_384);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("strips complete generated sections before the benchmark capture limit", async () => {
    const authored = "x".repeat(12_000);
    const finding: Finding & { fingerprint: string } = {
      id: "large-edit",
      fingerprint,
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "src/a.ts",
      line: 1,
      title: "Title",
      body: authored,
      confidence: 1,
      verdict: "real",
      suggestion_base: "a".repeat(8_000),
      suggestion: "b".repeat(8_000),
    };
    const checked = validateSuggestion({
      finding,
      source: finding.suggestion_base ?? "",
      headSha: sha,
      fullHunks: [{ start: 1, end: 1 }],
      addedLines: new Set([1]),
    });
    if (!checked.ok) throw new Error(checked.reason);
    const body = inlineBody(finding, checked.value);
    expect(body.indexOf("<!-- revu-suggestion:v1 -->")).toBeLessThan(16_384);
    expect(body.indexOf("<!-- /revu-suggestion:v1 -->")).toBeGreaterThan(16_384);
    const { dir, bin } = await fakeGh([
      page([
        thread("generated", {
          comments: {
            nodes: [
              {
                id: "c-generated",
                body,
                author: { __typename: "Bot", login: "revu" },
                originalCommit: { oid: sha },
              },
            ],
          },
        }),
      ]),
      page([]),
    ]);
    try {
      const result = await new GhVcsProvider(bin).listAllThreads(ref);
      expect(result.complete).toBe(true);
      expect(result.threads[0]?.fingerprint).toBe(fingerprint);
      const expected = [authored, ["<!-- revu:", fingerprint, " -->"].join("")].join("\n\n");
      expect(result.threads[0]?.root?.body).toBe(expected);
      const entry = goldenFromThreads(result).entries[0];
      expect(entry?.body).toBe(expected);
      expect(entry?.body).not.toContain("Proposed fix");
      expect(entry?.body).not.toContain("Committable suggestion");
      expect(entry?.body).not.toContain("Prompt for AI agents");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("malformed, API, cursor, abort, cap and head changes stay incomplete and cannot publish", async () => {
    const capped = Array.from({ length: 100 }, (_, index) => page([], true, `cursor-${index}`));
    const cases: Array<{ responses: unknown[]; reason: string }> = [
      { responses: [{ nope: true }], reason: "malformed response" },
      { responses: ["not json"], reason: "api error" },
      { responses: [page([], true, null)], reason: "missing cursor" },
      { responses: [page([], true, "again"), page([], true, "again")], reason: "repeated cursor" },
      { responses: [page([], true, "next"), page([], false, null, "c".repeat(40))], reason: "head changed" },
      {
        responses: [page([], true, "next"), page([], false, null, sha, "c".repeat(40))],
        reason: "base changed",
      },
      { responses: [page([]), page([], false, null, sha, "c".repeat(40))], reason: "base changed" },
      { responses: capped, reason: "page cap reached" },
    ];
    for (const { responses, reason } of cases) {
      const { dir, bin } = await fakeGh(responses);
      try {
        const result = await new GhVcsProvider(bin).listAllThreads(ref);
        expect(result).toMatchObject({ complete: false });
        expect(result.reasons).toContain(reason);
        expect(() => goldenFromThreads(result)).toThrow("incomplete thread capture");
        expect(await Bun.file(join(dir, ".revu", "bench", "owner", "repo", "7.yaml")).exists()).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const abort = new AbortController();
    abort.abort();
    const { dir, bin, log } = await fakeGh([]);
    try {
      const result = await new GhVcsProvider(bin).listAllThreads(ref, { signal: abort.signal });
      expect(result).toMatchObject({ complete: false, reasons: ["aborted"] });
      expect(() => goldenFromThreads(result)).toThrow("incomplete thread capture");
      expect(await Bun.file(log).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("create-exclusive publication preserves existing bytes, rejects symlinks, cleans temp and roundtrips", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-bench-"));
    const outside = await mkdtemp(join(tmpdir(), "revu-bench-outside-"));
    try {
      const target = await writeGolden(root, golden());
      const bytes = await readFile(target, "utf8");
      expect(parseGolden(YAML.parse(bytes))).toEqual(golden());
      expect(bytes).toBe(await readFile(target, "utf8"));
      await Bun.write(target, "owner-edited bytes");
      await expect(writeGolden(root, golden())).rejects.toThrow("golden already exists");
      expect(await readFile(target, "utf8")).toBe("owner-edited bytes");
      expect(
        (await readdir(join(root, ".revu", "bench", "owner", "repo"))).some((name) => name.endsWith(".tmp")),
      ).toBe(false);
      const symlinkRoot = await mkdtemp(join(tmpdir(), "revu-bench-link-"));
      try {
        await symlink(outside, join(symlinkRoot, ".revu"));
        await expect(writeGolden(symlinkRoot, golden())).rejects.toThrow("symlink escape");
        expect(await Bun.file(join(outside, "bench", "owner", "repo", "7.yaml")).exists()).toBe(false);
      } finally {
        await rm(symlinkRoot, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("concurrent parent creation preserves exclusive golden publication", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-bench-race-"));
    try {
      const paths = await Promise.all(
        Array.from({ length: 12 }, (_, index) => writeGolden(root, { ...golden(), pr: index + 1 })),
      );
      expect(new Set(paths).size).toBe(12);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("unsupported optional provider fails explicitly", async () => {
    await expect(captureGolden({}, ref, "2026-01-01T00:00:00.000Z")).rejects.toThrow("does not support");
  });
});

async function fakeGh(responses: unknown[], bunPath = process.execPath) {
  const dir = await mkdtemp(join(tmpdir(), "revu-bench-gh '\"-"));
  const responseFile = join(dir, "responses.json");
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "fake-gh");
  const script = join(dir, "fake-gh.js");
  await Bun.write(responseFile, JSON.stringify(responses));
  await Bun.write(
    script,
    [
      "const input=await Bun.stdin.text();",
      `const log=${JSON.stringify(log)};`,
      `const responses=${JSON.stringify(responseFile)};`,
      'const old=await Bun.file(log).exists()?await Bun.file(log).text():"";',
      "const index=old.trim()?old.trim().split('\\n').length:0;",
      "await Bun.write(log,old+JSON.stringify({input,argv:process.argv.slice(2)})+'\\n');",
      "const value=JSON.parse(await Bun.file(responses).text())[index];",
      'process.stdout.write(typeof value==="string"?value:JSON.stringify(value));',
    ].join("\n"),
  );
  // Pin the runtime without PATH lookup; shebang interpreter paths cannot contain spaces.
  const command = [bunPath, script].map((path) => `'${path.replace(/'/g, "'\\''")}'`).join(" ");
  await Bun.write(bin, `#!/bin/sh\nexec ${command} "$@"\n`);
  await chmod(bin, 0o755);
  return { dir, bin, log };
}

async function callsFrom(path: string): Promise<Array<{ input: string; argv: string[] }>> {
  return (await Bun.file(path).text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
