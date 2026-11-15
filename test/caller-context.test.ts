import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitContextProvider } from "../src/context/git.ts";
import {
  type ReviewChunk,
  buildRecordedRunInput,
  chunkRerunManifestV3,
  reconstructRecordedChunk,
  serializeRecordedRunInput,
} from "../src/input/chunk.ts";
import { enrichCallerContext } from "../src/input/git.ts";
import { callerEvidenceStats, effectiveToolReadBudget } from "../src/input/pack.ts";

// biome-ignore format: exact rendered-byte regression vector.
test("caller evidence stats reflect the rendered bounded payload", () => {
  const evidence = {
    status: "partial" as const,
    symbols: [
      { file: "src/a.ts", symbol: "alpha", sites: [{ file: "src/caller.ts", line: 1, excerpt: "α" }], truncated: false, missing: false },
      { file: "src/a.ts", symbol: "beta", sites: [], truncated: true, missing: true },
    ],
  };
  const rendered = `## Caller evidence (untrusted)\n\`\`\`json\n${JSON.stringify({ instruction: "Candidate/reference locations only; not proven calls. Search only missing or truncated symbols, or when a shown caller passes the changed value further.", status: evidence.status, symbols: evidence.symbols }, null, 2)}\n\`\`\``;
  expect(callerEvidenceStats(evidence)).toEqual({
    status: "partial",
    symbols: 2,
    sites: 1,
    bytes: Buffer.byteLength(rendered, "utf8"),
    truncated: 1,
    missing: 1,
  });
  expect(callerEvidenceStats({ status: "unavailable", symbols: [] })).toEqual({
    status: "unavailable",
    symbols: 0,
    sites: 0,
    bytes: Buffer.byteLength(`## Caller evidence (untrusted)\n\`\`\`json\n${JSON.stringify({ instruction: "Candidate/reference locations only; not proven calls. Search only missing or truncated symbols, or when a shown caller passes the changed value further.", status: "unavailable", symbols: [] }, null, 2)}\n\`\`\``, "utf8"),
    truncated: 0,
    missing: 0,
  });
  expect(callerEvidenceStats(undefined)).toBeUndefined();
});
test("enriches bounded lexical caller candidates deterministically", async () => {
  const repo = await fixtureRepo({
    "target.ts": "export const foo = 1;\n",
    "a.ts": "import { foo } from './target';\nfoo();\nfoobar();\n",
    "b.ts": "export { foo } from './target';\nexport { default as foo } from './target';\n",
    "c.ts": "const moduleRef = foo;\r\nfoo();\r\n",
  });
  try {
    const [chunk] = await enrichCallerContext({ cwd: repo }, [fileChunk("target.ts", ["foo"])]);
    const callers = fileWork(chunk).callers;
    expect(callers.status).toBe("ok");
    expect(callers.callers).toEqual([
      { export_name: "foo", file: "a.ts", line: 1, text: "candidate: import { foo } from './target';" },
      { export_name: "foo", file: "a.ts", line: 2, text: "candidate: foo();" },
      { export_name: "foo", file: "b.ts", line: 1, text: "candidate: export { foo } from './target';" },
      {
        export_name: "foo",
        file: "b.ts",
        line: 2,
        text: "candidate: export { default as foo } from './target';",
      },
      { export_name: "foo", file: "c.ts", line: 1, text: "candidate: const moduleRef = foo;" },
      { export_name: "foo", file: "c.ts", line: 2, text: "candidate: foo();" },
    ]);
    expect(callers.callers.some(({ text }) => text.includes("foobar"))).toBe(false);
    expect(callers.callers.every(({ file }) => file !== "target.ts")).toBe(true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("prefetches a finally-block caller and honors site bounds", async () => {
  const repo = await fixtureRepo({
    "target.ts": "export function close() {}\n",
    "caller.ts": "try { work(); } finally { close(); }\n",
    "caller.test.ts": "close();\n",
  });
  try {
    const evidence = await new GitContextProvider().callerEvidence(
      {
        repo: "owner/repo",
        cwd: repo,
        mode: "branch",
        base_sha: "base",
        head_sha: "head",
        changed_files: ["target.ts"],
        hunks: [
          {
            file: "target.ts",
            text: "@@ -1 +1 @@\n+export function close() {}",
            new_start: 1,
            new_lines: 1,
            added_lines: [1],
          },
        ],
      },
      ["target.ts"],
      { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 24 * 1024 },
    );
    expect(evidence.status).toBe("ok");
    expect(evidence.symbols[0]?.sites).toMatchObject([{ file: "caller.ts", line: 1 }]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("matches caller identifiers with dollar signs exactly", async () => {
  const repo = await fixtureRepo({
    "target.ts": "export const $run = 1;\nexport const run$ = 2;\nexport const run = 3;\n",
    "calls.ts": "$run();\nrun$();\nrun();\nfoofix();\n",
  });
  try {
    const [chunk] = await enrichCallerContext({ cwd: repo }, [
      fileChunk("target.ts", ["$run", "run$", "run"]),
    ]);
    const callers = fileWork(chunk).callers;
    expect(callers.status).toBe("ok");
    expect(callers.callers).toEqual([
      { export_name: "$run", file: "calls.ts", line: 1, text: "candidate: $run();" },
      { export_name: "run", file: "calls.ts", line: 3, text: "candidate: run();" },
      { export_name: "run$", file: "calls.ts", line: 2, text: "candidate: run$();" },
    ]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("caps each export and each file-level chunk independently", async () => {
  const perExport = Array.from({ length: 11 }, () => "foo();").join("\n");
  const names = Array.from({ length: 41 }, (_, index) => `v${index}`);
  const repo = await fixtureRepo({
    "target.ts": "export const foo = 1;\n",
    "other.ts": "export const bar = 1;\n",
    "calls.ts": `${perExport}\n${names.join("\n")}\n`,
  });
  try {
    const [perExportChunk] = await enrichCallerContext({ cwd: repo }, [fileChunk("target.ts", ["foo"])]);
    expect(fileWork(perExportChunk).callers).toMatchObject({ status: "partial" });
    expect(fileWork(perExportChunk).callers.callers).toHaveLength(10);

    const exact = await enrichCallerContext({ cwd: repo }, [fileChunk("target.ts", names.slice(0, 40))]);
    expect(fileWork(exact[0]).callers).toMatchObject({ status: "ok" });
    expect(fileWork(exact[0]).callers.callers).toHaveLength(40);
    const enriched = await enrichCallerContext({ cwd: repo }, [
      fileChunk("target.ts", names),
      fileChunk("other.ts", ["bar"]),
    ]);
    expect(fileWork(enriched[0]).callers).toMatchObject({ status: "partial" });
    expect(fileWork(enriched[0]).callers.callers).toHaveLength(40);
    expect(fileWork(enriched[1]).callers).toEqual({ status: "ok", callers: [] });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("marks unsafe and binary candidates partial while retaining safe callers", async () => {
  const repo = await fixtureRepo({
    "target.ts": "export const foo = 1;\n",
    "safe.ts": `foo ${"x".repeat(5_000)}\n`,
    "large.ts": "x".repeat(2 * 1024 * 1024 + 1),
    "binary.bin": new Uint8Array([0, 102, 111, 111]),
  });
  try {
    await symlink("safe.ts", join(repo, "link.ts"));
    await run(repo, ["add", "link.ts"]);
    await run(repo, ["commit", "-m", "link"]);
    const [first, second] = await enrichCallerContext({ cwd: repo }, [
      fileChunk("target.ts", ["foo"]),
      fileChunk("target.ts", ["foo"]),
    ]);
    for (const chunk of [first, second]) {
      const callers = fileWork(chunk).callers;
      expect(callers.status).toBe("partial");
      expect(callers.callers).toHaveLength(1);
      expect(callers.callers[0]?.text).toEndWith("…");
      expect(callers.callers[0]?.text.length).toBe(4_001);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("reports unavailable for git-list failure and preserves abort reason", async () => {
  const chunk = fileChunk("target.ts", ["foo"]);
  expect(fileWork((await enrichCallerContext({ cwd: "/missing/revu" }, [chunk]))[0]).callers).toEqual({
    status: "unavailable",
    callers: [],
  });
  const controller = new AbortController();
  const reason = new Error("caller enrichment aborted");
  controller.abort(reason);
  await expect(enrichCallerContext({ cwd: "/missing/revu" }, [chunk], controller.signal)).rejects.toBe(
    reason,
  );
  const repo = await fixtureRepo({ "target.ts": "export const foo = 1;\n", "use.ts": "foo();\n" });
  try {
    const during = new AbortController();
    const running = enrichCallerContext({ cwd: repo }, [chunk], during.signal);
    during.abort(reason);
    await expect(running).rejects.toBe(reason);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("preserves ordinary chunks and records enriched file work for replay", async () => {
  const repo = await fixtureRepo({ "target.ts": "export const foo = 1;\n", "use.ts": "foo();\n" });
  try {
    const ordinary = {
      ...fileChunk("target.ts", ["foo"]),
      work: { kind: "ordinary" as const, semantic_id: "ordinary" },
    };
    const file = fileChunk("target.ts", ["foo"]);
    const [sameOrdinary, enriched] = await enrichCallerContext({ cwd: repo }, [ordinary, file]);
    expect(sameOrdinary).toBe(ordinary);
    if (!enriched) throw new Error("missing enriched chunk");
    const recorded = buildRecordedRunInput([enriched]);
    const parsed = JSON.parse(serializeRecordedRunInput(recorded));
    const reconstructed = reconstructRecordedChunk(
      parsed,
      chunkRerunManifestV3(recorded, enriched.chunk.id),
      "/removed-worktree",
    );
    expect(reconstructed).toMatchObject({ available: true, input: { work: fileWork(enriched) } });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("uses actual declaration offsets and marks unsupported exports missing", async () => {
  const repo = await fixtureRepo({
    "target.ts": "const before = 1;\nexport function foo() {}\nfoo();\n",
    "only-tests.test.ts": Array.from({ length: 51 }, () => "foo();").join("\n"),
  });
  const input = {
    repo: "owner/repo",
    cwd: repo,
    mode: "branch" as const,
    base_sha: "base",
    head_sha: "head",
    changed_files: ["target.ts"],
    hunks: [
      {
        file: "target.ts",
        text: "@@ -1 +1,2 @@\n+const before = 1;\n+export function foo() {}",
        new_start: 1,
        new_lines: 2,
        added_lines: [1, 2],
      },
    ],
  };
  try {
    const ambiguous = await new GitContextProvider().callerEvidence(input, ["target.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 24 * 1024,
    });
    expect(ambiguous.symbols.find((item) => item.symbol === "foo")).toMatchObject({
      missing: true,
      note: "ambiguous name",
    });
    await writeFile(join(repo, "only-tests.test.ts"), "");
    const evidence = await new GitContextProvider().callerEvidence(input, ["target.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 24 * 1024,
    });
    expect(evidence.symbols.find((item) => item.symbol === "foo")?.sites).toMatchObject([
      { file: "target.ts", line: 3 },
    ]);
    const unsupported = await new GitContextProvider().callerEvidence(
      {
        ...input,
        hunks: [
          {
            file: "target.ts",
            text: "@@ -1 +1 @@\n+export default function () {}",
            new_start: 1,
            new_lines: 1,
            added_lines: [1],
          },
        ],
      },
      ["target.ts"],
      { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 24 * 1024 },
    );
    expect(unsupported.symbols).toContainEqual(
      expect.objectContaining({
        symbol: "<unsupported export>",
        missing: true,
        note: "unsupported export form",
      }),
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("marks mixed ordinary hunk coverage partial and retains 40 reads", async () => {
  const repo = await fixtureRepo({
    "target.ts": "export function foo() { return 1; }\n\nexport function bar() {}\n",
    "caller.ts": "bar();\n",
  });
  const input = {
    repo: "owner/repo",
    cwd: repo,
    mode: "branch" as const,
    base_sha: "base",
    head_sha: "head",
    changed_files: ["target.ts"],
    hunks: [
      {
        file: "target.ts",
        text: "@@ -1 +1 @@\n-export function foo() { return 1; }\n+export function foo() { return 2; }",
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      },
      {
        file: "target.ts",
        text: "@@ -3 +3 @@\n+export function bar() {}",
        new_start: 3,
        new_lines: 1,
        added_lines: [3],
      },
    ],
  };
  try {
    const evidence = await new GitContextProvider().callerEvidence(input, ["target.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 24 * 1024,
    });
    const chunk = { ...fileChunk("target.ts", ["bar"]), caller_evidence: evidence };
    expect(evidence.status).toBe("partial");
    expect(evidence.symbols.find((symbol) => symbol.symbol === "bar")).toMatchObject({ truncated: true });
    expect(effectiveToolReadBudget(input, { chunk, reviewer: "correctness", evidenceReadBudget: 10 })).toBe(
      40,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("bounds provider excerpts before recording file-level caller context", async () => {
  const chunk = fileChunk("target.ts", ["foo"]);
  const provider = {
    callerEvidence: async () => ({
      status: "ok" as const,
      symbols: [
        {
          file: "target.ts",
          symbol: "foo",
          sites: [{ file: "caller.ts", line: 1, excerpt: "x".repeat(5_001) }],
          truncated: false,
          missing: false,
        },
      ],
    }),
  };
  const [enriched] = await enrichCallerContext(chunk, [chunk], undefined, {
    enabled: true,
    provider: provider as never,
  });
  expect(fileWork(enriched).callers.callers[0]?.text).toHaveLength(4_001);
  if (!enriched) throw new Error("expected enriched chunk");
  expect(() => buildRecordedRunInput([enriched])).not.toThrow();
});

test("keeps 40 reads for incomplete foo body changes with bar context", async () => {
  const input = {
    ...fileChunk("target.ts", ["foo", "bar"]),
    hunks: [
      {
        file: "target.ts",
        text: "@@ -1,3 +1,3 @@\n export function foo() {\n+  changed();\n }\n export function bar() {}",
        new_start: 1,
        new_lines: 4,
        added_lines: [2],
      },
    ],
  };
  const body: ReviewChunk = {
    ...input,
    chunk: { ...input.chunk, id: "body" },
    work: {
      kind: "body",
      semantic_id: "body",
      file: "target.ts",
      file_end: 4,
      declarations: [
        {
          id: "foo",
          file: "target.ts",
          start: 1,
          end: 3,
          text: "export function foo() {\n  changed();\n}",
          kind: "function",
          name: "foo",
          exported: true,
          signature: "foo()",
        },
      ],
      ranges: [{ start: 1, end: 3 }],
      owned_added: [{ start: 2, end: 2 }],
      header: { file: "target.ts", start: 1, end: 4, text: "" },
    },
  };
  const file = { ...input, chunk: { ...input.chunk, id: "file" } };
  const provider = {
    callerEvidence: async (chunk: typeof input & { caller_symbols_complete?: boolean }) => ({
      status: chunk.caller_symbols_complete ? ("ok" as const) : ("partial" as const),
      symbols: [
        {
          file: "target.ts",
          symbol: "foo",
          sites: [{ file: "caller.ts", line: 1, excerpt: "foo()" }],
          truncated: !chunk.caller_symbols_complete,
          missing: false,
        },
      ],
    }),
  };
  const [, enriched] = await enrichCallerContext(input, [body, file], undefined, {
    enabled: true,
    provider: provider as never,
  });
  if (!enriched) throw new Error("missing file chunk");
  expect(enriched.caller_evidence).toMatchObject({
    status: "partial",
    symbols: [{ symbol: "foo", truncated: true }],
  });
  expect(
    effectiveToolReadBudget(input, { chunk: enriched, reviewer: "correctness", evidenceReadBudget: 10 }),
  ).toBe(40);
});

test("reuses bounded full risk reports and scopes oversized inputs to each chunk", async () => {
  const provider = new GitContextProvider(async () => ({
    code: 1,
    stdout: "",
    stderr: "",
  }));
  const calls: ReviewChunk[] = [];
  (
    provider as unknown as {
      buildRiskReport: (input: ReviewChunk) => Promise<unknown>;
    }
  ).buildRiskReport = async (input) => {
    calls.push(input);
    return {
      status: "ok",
      entries: input.changed_files.map((file) => ({
        file,
        symbol: file === "a.ts" ? "foo" : "bar",
        fan_in: 0,
        flows: [],
        has_test: "no",
        priority: "low",
      })),
      summary: "0 changed symbols",
    };
  };
  const input = {
    ...fileChunk("a.ts", ["foo"]),
    changed_files: ["b.ts", "a.ts"],
    hunks: [
      {
        file: "a.ts",
        text: "+export const foo = 1",
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      },
      {
        file: "b.ts",
        text: "+export const bar = 1",
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      },
    ],
  };
  const [a, b] = await enrichCallerContext(
    input,
    [fileChunk("a.ts", ["foo"]), fileChunk("b.ts", ["bar"])],
    undefined,
    { enabled: true, provider: provider as never },
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ ...input, caller_symbols: [], caller_symbols_complete: true });
  expect(a?.caller_evidence?.symbols.map(({ file, symbol }) => ({ file, symbol }))).toEqual([
    { file: "a.ts", symbol: "foo" },
  ]);
  expect(b?.caller_evidence?.symbols.map(({ file, symbol }) => ({ file, symbol }))).toEqual([
    { file: "b.ts", symbol: "bar" },
  ]);

  await provider.callerEvidence(
    {
      ...input,
      changed_files: [...Array.from({ length: 100 }, (_, index) => `file-${index}.ts`), "target.ts"],
      hunks: [
        {
          file: "target.ts",
          text: "+export const foo = 1",
          new_start: 1,
          new_lines: 1,
          added_lines: [1],
        },
      ],
    },
    ["target.ts"],
    { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 24 * 1024 },
  );
  expect(calls[1]?.changed_files).toEqual(["target.ts"]);
});

test("prioritizes declaration-backed caller symbols over heuristics", async () => {
  const repo = await fixtureRepo({
    "target.ts":
      "const before = 1;\nexport function declared() {}\nexport const hunked = 1;\nexport default function () {}\n",
    "calls.ts": "declared();\nhunked;\nheuristic;\n",
  });
  try {
    const provider = new GitContextProvider();
    (provider as unknown as { buildRiskReport: () => Promise<unknown> }).buildRiskReport = async () => ({
      status: "ok",
      entries: [
        { file: "target.ts", symbol: "declared", fan_in: 0, flows: [], has_test: "no", priority: "high" },
        { file: "target.ts", symbol: "heuristic", fan_in: 0, flows: [], has_test: "no", priority: "low" },
      ],
      summary: "",
    });
    const evidence = await provider.callerEvidence(
      {
        repo: "owner/repo",
        cwd: repo,
        mode: "branch",
        base_sha: "base",
        head_sha: "head",
        changed_files: ["target.ts"],
        caller_symbols: [{ file: "target.ts", symbol: "declared", line: 2 }],
        hunks: [
          {
            file: "target.ts",
            text: "@@ -1 +1,4 @@\n+const before = 1;\n+export function declared() {}\n+export const hunked = 1;\n+export default function () {}",
            new_start: 1,
            new_lines: 4,
            added_lines: [1, 2, 3, 4],
          },
        ],
      } as never,
      ["target.ts"],
      { maxSymbols: 3, maxSitesPerSymbol: 3, maxBytes: 24 * 1024 },
    );
    expect(evidence.symbols.map(({ symbol }) => symbol)).toEqual([
      "declared",
      "hunked",
      "<unsupported export>",
      "heuristic",
    ]);
    expect(evidence.symbols[0]?.sites).toMatchObject([{ file: "calls.ts", line: 1 }]);
    expect(evidence.symbols[2]).toMatchObject({ missing: true, note: "unsupported export form" });
    expect(evidence.symbols[3]).toMatchObject({ missing: true, note: "symbol limit" });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("memoizes risk reports by SHA and hunk order, and retries failures", async () => {
  const provider = new GitContextProvider();
  let calls = 0;
  let fail = true;
  (provider as unknown as { buildRiskReport: (input: ReviewChunk) => Promise<unknown> }).buildRiskReport =
    async (input) => {
      calls++;
      if (input.head_sha === "failed" && fail) {
        fail = false;
        throw new Error("risk work failed");
      }
      return { status: "ok", entries: [], summary: "0 changed symbols" };
    };

  const input = {
    ...fileChunk("target.ts", ["foo"]),
    hunks: [
      { file: "target.ts", text: "first", new_start: 1, new_lines: 1, added_lines: [1] },
      { file: "target.ts", text: "second", new_start: 2, new_lines: 1, added_lines: [2] },
    ],
  };
  await Promise.all([provider.riskReport(input), provider.riskReport({ ...input, hunks: [...input.hunks] })]);
  expect(calls).toBe(1);

  await provider.riskReport({ ...input, base_sha: "other-base" });
  await provider.riskReport({ ...input, head_sha: "other-head" });
  await provider.riskReport({ ...input, hunks: [...input.hunks].reverse() });
  expect(calls).toBe(4);

  const failed = { ...input, head_sha: "failed" };
  await expect(provider.riskReport(failed)).rejects.toThrow("risk work failed");
  await expect(provider.riskReport(failed)).resolves.toMatchObject({ status: "ok" });
  expect(calls).toBe(6);
});

function fileChunk(file: string, names: string[]): ReviewChunk {
  return {
    repo: "owner/repo",
    cwd: "/unused",
    mode: "branch",
    base_sha: "base",
    head_sha: "head",
    changed_files: [file],
    hunks: [],
    chunk: { id: `file:${file}:${names.join(",")}`, index: 0, total: 1, files: [file], other_files: [] },
    work: {
      kind: "file-level",
      semantic_id: `file:${file}:${names.join(",")}`,
      file,
      file_end: 1,
      exports: names.map((name, index) => ({
        id: `${name}:${index}`,
        name,
        kind: "variable",
        line: 1,
        signature: name,
      })),
      callers: { status: "unavailable", callers: [] },
    },
  };
}

function fileWork(chunk: ReviewChunk | undefined) {
  if (chunk?.work?.kind !== "file-level") throw new Error("missing file work");
  return chunk.work;
}

async function fixtureRepo(files: Record<string, string | Uint8Array>): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "revu-callers-"));
  await run(repo, ["init", "-b", "main"]);
  await run(repo, ["config", "user.email", "revu@example.com"]);
  await run(repo, ["config", "user.name", "revu"]);
  for (const [path, text] of Object.entries(files)) await writeFile(join(repo, path), text);
  await run(repo, ["add", "."]);
  await run(repo, ["commit", "-m", "base"]);
  return repo;
}

async function run(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
}
