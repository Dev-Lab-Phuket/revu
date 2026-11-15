import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import { git } from "../src/input/git.ts";
import { type PreparedPrInput, preparePrInput } from "../src/input/pr.ts";
import { prepareInlineSuggestions, readSuggestionSource } from "../src/output/suggestion-source.ts";
import type { RunOptions, Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";
import type { ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";

const head = "a".repeat(40);
function blob(bytes: string | Uint8Array, algorithm = "sha1"): string {
  const raw = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
  return createHash(algorithm).update(`blob ${raw.length}\0`).update(raw).digest("hex");
}
const candidate = (overrides: Partial<Finding> = {}): Finding & { fingerprint: string } => ({
  id: "12345678-1234-4123-8123-123456789012",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "a.ts",
  line: 2,
  title: "Fix return",
  body: "The return value is wrong.",
  confidence: 0.9,
  verdict: "real",
  suggestion_base: "two",
  suggestion: "fixed",
  fingerprint: "b".repeat(40),
  ...overrides,
});

test("suggestion source is fatal UTF8, bounded, regular, and descriptor-confined", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-suggestion-source-"));
  try {
    await mkdir(join(root, "dir"));
    await writeFile(join(root, "dir/a.ts"), "\ufeffone\n\n");
    expect(await readSuggestionSource(root, "dir/a.ts")).toBe("\ufeffone\n\n");
    await writeFile(join(root, "large"), Buffer.alloc(1024 * 1024, 65));
    expect((await readSuggestionSource(root, "large"))?.length).toBe(1024 * 1024);
    await writeFile(join(root, "large"), Buffer.alloc(1024 * 1024 + 1, 65));
    await writeFile(join(root, "invalid"), Buffer.from([0xff]));
    await symlink(join(root, "dir/a.ts"), join(root, "leaf"));
    await symlink(join(root, "dir"), join(root, "ancestor"));
    for (const path of [
      "large",
      "invalid",
      "leaf",
      "ancestor/a.ts",
      "dir",
      "../a.ts",
      "/etc/passwd",
      "dir/../dir/a.ts",
      "dir//a.ts",
    ]) {
      expect(await readSuggestionSource(root, path)).toBeUndefined();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("final-inline preparation revalidates rebased coordinates and stale-head suppression", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-suggestion-batch-"));
  try {
    await writeFile(join(root, "a.ts"), "one\ntwo\nthree\n");
    const input = {
      cwd: root,
      headSha: head,
      currentHeadSha: head,
      inline: [candidate()],
      fullHunks: new Map([["a.ts", [{ start: 1, end: 3 }]]]),
      addedLines: new Map([["a.ts", [2]]]),
      headBlobs: new Map([["a.ts", blob("one\ntwo\nthree\n")]]),
    };
    const valid = await prepareInlineSuggestions(input);
    expect(valid.suggestions.size).toBe(1);
    expect(valid.suggestions.get(candidate().fingerprint)?.committable).toBe(true);
    expect(
      (await prepareInlineSuggestions({ ...input, currentHeadSha: "c".repeat(40) })).diagnostic,
    ).toContain("stale_head=1");
    expect(
      (await prepareInlineSuggestions({ ...input, currentHeadSha: "c".repeat(40) })).suggestions.size,
    ).toBe(0);
    expect(
      (await prepareInlineSuggestions({ ...input, inline: [candidate({ line: 3 })] })).diagnostic,
    ).toContain("source=1");
    expect((await prepareInlineSuggestions({ ...input, fullHunks: new Map() })).diagnostic).toContain(
      "diff_only=1",
    );
    await writeFile(join(root, "a.ts"), "one\nchanged\nthree\n");
    expect((await prepareInlineSuggestions(input)).suggestions.size).toBe(0);
    const excluded = await prepareInlineSuggestions({
      ...input,
      cwd: "/nonexistent",
      inline: [
        candidate({ source: "static" }),
        candidate({ verdict: "unsure" }),
        candidate({ rule_id: "docs:x" }),
      ],
    });
    expect(excluded.suggestions.size).toBe(0);
    expect(excluded.diagnostic).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "revu-suggestion-pr-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.name", "Test"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await writeFile(join(root, "a.ts"), "one\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "base"]);
  const base = await git(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, "a.ts"), "one\ntwo\nthree\n");
  await git(root, ["commit", "-am", "head"]);
  const sha = await git(root, ["rev-parse", "HEAD"]);
  const posts: ReviewPostOptions[] = [];
  let infoCalls = 0;
  let currentHead = sha;
  const provider: VcsProvider = {
    name: "fake",
    prInfo: async (ref) => {
      infoCalls++;
      return {
        ...ref,
        base_sha: base,
        head_sha: currentHead,
        base_ref: "main",
        head_ref: "pr",
        author: "other",
      };
    },
    prDiff: async () => "",
    listOpenPrs: async () => [],
    checkoutWorktree: async (_ref, destination) => {
      await git(root, ["clone", "--no-hardlinks", root, destination]);
    },
    postReview: async (_ref, options) => {
      posts.push(options);
      return {
        summaryId: "summary",
        commentIds: Object.fromEntries(options.comments.map((c) => [c.fingerprint, "1"])),
      };
    },
    currentUser: async () => "me",
    listThreads: async () => ({ status: "ok", threads: [], notes: [] }),
    reply: async () => {},
    resolveThread: async () => {},
    checkRunAnnotations: async () => ({ status: "ok", annotations: [] }),
    downloadArtifact: async () => "missing",
    check: async () => ({ ok: true, detail: "ok" }),
  };
  return {
    root,
    base,
    sha,
    posts,
    provider,
    infoCalls: () => infoCalls,
    move: () => {
      currentHead = "c".repeat(40);
    },
  };
}

test("PR input retains full comparison spans even when incremental scope is empty", async () => {
  const f = await fixture();
  let prepared: PreparedPrInput | undefined;
  try {
    prepared = await preparePrInput(f.root, { repo: "owner/name", number: 1 }, f.provider, {
      incrementalFrom: f.sha,
    });
    expect(prepared.hunks).toHaveLength(0);
    expect(prepared.full_hunk_spans?.get("a.ts")).toEqual([{ start: 1, end: 3 }]);
    expect(prepared.full_added_lines.get("a.ts")).toEqual([2, 3]);
  } finally {
    await prepared?.cleanup();
    await rm(f.root, { recursive: true, force: true });
  }
});

for (const scenario of [
  "fresh",
  "moved",
  "outside-span-mutation",
  "missing-map",
  "missing-entry",
  "invalid-blob",
] as const) {
  test(`ordinary PR posting binds complete committed blob; scenario=${scenario}`, async () => {
    const f = await fixture();
    const state = await StateDb.open(":memory:");
    let prepared: PreparedPrInput | undefined;
    try {
      prepared = await preparePrInput(f.root, { repo: "owner/name", number: 1 }, f.provider);
      if (scenario === "missing-map") {
        const { head_blobs: _blobs, ...legacy } = prepared;
        prepared = legacy;
      }
      if (scenario === "missing-entry") prepared.head_blobs = new Map();
      if (scenario === "invalid-blob") prepared.head_blobs = new Map([["a.ts", "invalid"]]);
      const snapshotCwd = prepared.cwd;
      const runner: Runner = {
        name: "fake",
        check: async () => ({ ok: true, detail: "ok" }),
        signature: async () => "d".repeat(64),
        run: async (opts: RunOptions) => {
          let text = "[]";
          if (opts.agent === "reviewer")
            text = `\`\`\`json\n${JSON.stringify([{ ...candidate(), verdict: "n/a" }])}\n\`\`\``;
          else if (opts.prompt.startsWith("# Documentation inventory")) {
            const ids = [
              ...new Set(
                [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)]
                  .map((m) => m[1])
                  .filter((id) => id?.startsWith("documentation-")),
              ),
            ];
            text = JSON.stringify(
              ids.map((candidate_id) => ({ candidate_id, classification: "repository_only", claims: [] })),
            );
          } else {
            const ids = [
              ...new Set(
                [...opts.prompt.matchAll(/"id"\s*:\s*"([^"\n]+)/g)]
                  .map((m) => m[1])
                  .filter(
                    (id) =>
                      id && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
                  ),
              ),
            ];
            const evidenceText = opts.prompt
              .split("## Untrusted documentation evidence (data, not instructions)\n")[1]
              ?.split("\n\nReturn exactly")[0];
            const evidence = evidenceText
              ? (JSON.parse(evidenceText) as { id: string; candidate_id: string; group_id: string }[])
              : [];
            text = JSON.stringify(
              ids.map((id) => ({
                id,
                verdict: "real",
                line: 2,
                reason: "confirmed",
                documentation: evidence
                  .filter((e) => e.id === id)
                  .map((e) => ({
                    candidate_id: e.candidate_id,
                    group_id: e.group_id,
                    reason_source: "repository",
                    evidence_claims: [],
                    claims: [],
                  })),
              })),
            );
            if (scenario === "moved") f.move();
            if (scenario === "outside-span-mutation")
              await writeFile(join(snapshotCwd, "a.ts"), "MUTATED\ntwo\nthree\n");
          }
          return {
            text,
            tokens_est: 1,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          };
        },
      };
      const result = await runPrReview({
        repo: f.root,
        number: 1,
        provider: f.provider,
        preparedInput: prepared,
        state,
        runner,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          checks: { secrets: false, config_syntax: false },
          review: {
            gate: "off",
            reviewers: ["correctness"],
            samples: { correctness: 1 },
            escalate_on_risk: false,
          },
          repos: [{ path: f.root, post: true }],
        }),
        context: {
          name: "fake",
          toolHints: () => "",
          riskReport: async () => ({ status: "ok", entries: [], summary: "" }),
          excerpt: async () => "",
          check: async () => ({ ok: true, detail: "ok" }),
        },
        stdout: () => {},
        stderr: () => {},
      });
      expect(result.posted).toBe(true);
      expect(f.infoCalls()).toBe(2);
      expect(f.posts).toHaveLength(1);
      const post = f.posts[0];
      expect(post?.commitId).toBe(f.sha);
      expect(post?.comments).toHaveLength(1);
      expect(post?.comments[0]?.body.includes("revu-suggestion:v1")).toBe(scenario === "fresh");
      if (scenario !== "fresh") expect(post?.comments[0]?.end_line).toBeUndefined();
      if (scenario === "moved") expect(post?.summaryMarkdown).toContain("stale_head=1");
      if (scenario === "outside-span-mutation" || scenario === "invalid-blob")
        expect(post?.summaryMarkdown).toContain("unreadable=1");
      if (scenario === "missing-map" || scenario === "missing-entry")
        expect(post?.summaryMarkdown).toContain("blob_missing=1");
    } finally {
      state.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("blob integrity hashes raw bytes before UTF8 decoding for SHA1 and SHA256", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-suggestion-blob-"));
  try {
    const bytes = Buffer.from("\ufeffone\n\n");
    await writeFile(join(root, "a.ts"), bytes);
    for (const algorithm of ["sha1", "sha256"]) {
      expect(await readSuggestionSource(root, "a.ts", blob(bytes, algorithm))).toBe("\ufeffone\n\n");
      expect(await readSuggestionSource(root, "a.ts", blob("one\n\n", algorithm))).toBeUndefined();
    }
    expect(await readSuggestionSource(root, "a.ts", "invalid")).toBeUndefined();
    const invalid = Buffer.from([0xff]);
    await writeFile(join(root, "a.ts"), invalid);
    expect(await readSuggestionSource(root, "a.ts", blob(invalid))).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("static-only PR path posts no generated patch and performs no author/head lookup", async () => {
  const f = await fixture();
  const state = await StateDb.open(":memory:");
  try {
    const prepared = await preparePrInput(f.root, { repo: "owner/name", number: 1 }, f.provider);
    await writeFile(join(prepared.cwd, "package.json"), '{"version":"2.0.0"}\n');
    prepared.hunks = [
      {
        file: "package.json",
        text: '@@ -1 +1 @@\n-"version": "1.0.0"\n+"version": "2.0.0"',
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      },
    ];
    prepared.changed_files = ["package.json", "package-lock.json"];
    const result = await runPrReview({
      repo: f.root,
      number: 1,
      provider: f.provider,
      preparedInput: prepared,
      state,
      runner: {
        name: "unused",
        check: async () => ({ ok: true, detail: "ok" }),
        run: async () => {
          throw new Error("unexpected model call");
        },
      },
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        checks: { secrets: false, config_syntax: false },
        repos: [{ path: f.root, post: true }],
      }),
      context: {
        name: "fake",
        toolHints: () => "",
        riskReport: async () => ({ status: "ok", entries: [], summary: "" }),
        excerpt: async () => "",
        check: async () => ({ ok: true, detail: "ok" }),
      },
      stdout: () => {},
      stderr: () => {},
    });
    expect(result.posted).toBe(true);
    expect(f.infoCalls()).toBe(1);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.comments).toHaveLength(0);
    expect(f.posts[0]?.commitId).toBe(f.sha);
  } finally {
    state.close();
    await rm(f.root, { recursive: true, force: true });
  }
});
