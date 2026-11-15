import { describe, expect, test } from "bun:test";
import type { ReviewChunk } from "../src/input/chunk.ts";
import {
  buildRecordedRunInput,
  chunkRerunManifest,
  chunkRerunManifestV3,
  chunkReviewInput,
  chunkRules,
  isRecordedRunInput,
  reconstructChunk,
  reconstructRecordedChunk,
  recordedRunInputRef,
  rerunManifestV3Digest,
} from "../src/input/chunk.ts";
import type { DiffHunk, MatchedRule, ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: "/repo",
  cwd: "/repo",
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["pkg/b.ts", "pkg/a.ts", "app/x.ts", "root.ts"],
  hunks: [h("pkg/b.ts", 1), h("pkg/a.ts", 2), h("app/x.ts", 3), h("root.ts", 4)],
};

describe("chunkReviewInput", () => {
  test("returns one passthrough chunk under limits", () => {
    const [chunk] = chunkReviewInput(input, rules(), { maxFiles: 10, maxDiffLines: 100 });
    expect(chunk?.chunk.id).toMatch(/^[a-f0-9]{64}$/);
    expect(chunk?.hunks).toBe(input.hunks);
    expect(chunk?.changed_files).toEqual(["app/x.ts", "pkg/a.ts", "pkg/b.ts", "root.ts"]);
  });

  test.each([10, 3])("separates source from same-directory artifacts with maxFiles=%i", (maxFiles) => {
    const source = ["pkg/device_layout.dart", "pkg/fold_split.dart", "pkg/package.json"];
    const artifacts = [
      "pkg/mockup.html",
      "pkg/pubspec.lock",
      "pkg/README.md",
      "pkg/layout.generated.dart",
      "pkg/generated/package.json",
      "pkg/generated/Cargo.toml",
      "pkg/generated/package-lock.json",
    ];
    const files = [...source, ...artifacts];
    const mixed = { ...input, changed_files: files, hunks: files.map((file) => h(file, 1)) };
    const limits = { maxFiles, maxDiffLines: 100 };
    const chunks = chunkReviewInput(mixed, new Map(), limits);
    const sourceChunk = chunks.find((chunk) => chunk.changed_files.includes(source[0] ?? ""));
    expect(sourceChunk?.changed_files).toEqual(source);
    expect(sourceChunk?.chunk.classification).toBe("source");
    expect(sourceChunk?.chunk.classification_mix).toEqual(["source"]);
    expect(chunks.flatMap((chunk) => chunk.changed_files).sort()).toEqual(files.toSorted());
    expect(chunks.every((chunk) => chunk.changed_files.length <= maxFiles)).toBe(true);
    expect(
      chunks
        .filter((chunk) => chunk !== sourceChunk)
        .every((chunk) => chunk.changed_files.every((file) => artifacts.includes(file))),
    ).toBe(true);
    const sourceOnly = chunkReviewInput(
      { ...mixed, changed_files: source, hunks: mixed.hunks.filter((hunk) => source.includes(hunk.file)) },
      new Map(),
      limits,
    );
    expect(sourceChunk?.chunk.id).toBe(sourceOnly[0]?.chunk.id);
    expect(chunkReviewInput({ ...mixed, changed_files: files.toReversed() }, new Map(), limits)).toEqual(
      chunks,
    );
  });

  test.each([10, 2])(
    "excludes nested test lockfiles from source/test chunks with maxFiles=%i",
    (maxFiles) => {
      const subjects = ["test/helper.test.ts", "test/helper.ts"];
      const locks = ["test/package-lock.json", "tests/pnpm-lock.yaml"];
      const files = [...subjects, ...locks];
      const chunks = chunkReviewInput(
        { ...input, changed_files: files, hunks: files.map((file) => h(file, 1)) },
        new Map(),
        { maxFiles, maxDiffLines: 100 },
      );
      expect(chunks.map((chunk) => chunk.changed_files)).toEqual([subjects, locks]);
      expect(chunks.map((chunk) => chunk.chunk.classification_mix)).toEqual([["test"], ["config"]]);
      expect(chunks[0]?.hunks.map((hunk) => hunk.file)).toEqual(subjects);
      expect(chunks[1]?.hunks.map((hunk) => hunk.file)).toEqual(locks);
    },
  );

  test("keeps colocated tests with source when they fit", () => {
    const files = ["pkg/layout.dart", "pkg/layout_test.dart", "pkg/README.md"];
    const chunks = chunkReviewInput(
      { ...input, changed_files: files, hunks: files.map((file) => h(file, 1)) },
      new Map(),
      { maxFiles: 10, maxDiffLines: 100 },
    );
    expect(chunks.map((chunk) => chunk.changed_files)).toEqual([
      ["pkg/layout.dart", "pkg/layout_test.dart"],
      ["pkg/README.md"],
    ]);
    expect(chunks[0]?.chunk.classification_mix).toEqual(["source", "test"]);
  });

  test("keeps a full file treatment above a light delta treatment", () => {
    const hunk = input.hunks[2];
    if (!hunk) throw new Error("missing fixture hunk");
    const [chunk] = chunkReviewInput(
      { ...input, changed_files: ["app/x.ts"], hunks: [hunk] },
      new Map(),
      { maxFiles: 10, maxDiffLines: 100 },
      undefined,
      new Map([["app/x.ts", "full"]]),
      new Map([[hunk, "light"]]),
    );
    expect(chunk?.chunk.gate_treatment).toBe("full");
  });

  test("groups deterministically by yaml dir, top dir, then file", () => {
    const once = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
    const twice = chunkReviewInput({ ...input, changed_files: input.changed_files.toReversed() }, rules(), {
      maxFiles: 1,
      maxDiffLines: 100,
    });
    expect(once.map((chunk) => chunk.chunk.files)).toEqual(twice.map((chunk) => chunk.chunk.files));
    expect(once.map((chunk) => chunk.chunk.files[0])).toEqual([
      "app/x.ts",
      "pkg/a.ts",
      "pkg/b.ts",
      "root.ts",
    ]);
  });

  test("uses nearest nested coderabbit source directory for grouping", () => {
    const nested = {
      ...input,
      changed_files: ["pkg/nested/a.ts", "pkg/other.ts"],
      hunks: [h("pkg/nested/a.ts", 1), h("pkg/other.ts", 2)],
    };
    const nestedRules = new Map<string, MatchedRule[]>([
      ["pkg/nested/a.ts", [rule("/repo/.coderabbit.yaml"), rule("/repo/pkg/nested/.coderabbit.yaml")]],
      ["pkg/other.ts", [rule("/repo/pkg/.coderabbit.yaml")]],
    ]);
    const chunks = chunkReviewInput(nested, nestedRules, { maxFiles: 1, maxDiffLines: 100 });
    expect(chunks.map((chunk) => chunk.chunk.files[0])).toEqual(["pkg/nested/a.ts", "pkg/other.ts"]);
  });

  test("enforces limits and keeps oversize files alone", () => {
    const chunks = chunkReviewInput(
      {
        ...input,
        changed_files: ["pkg/a.ts", "pkg/b.ts", "app/x.ts"],
        hunks: [big("pkg/a.ts"), h("pkg/b.ts", 2), h("app/x.ts", 3)],
      },
      rules(),
      { maxFiles: 2, maxDiffLines: 4 },
    );
    expect(chunks.map((chunk) => chunk.chunk.files)).toEqual([["app/x.ts"], ["pkg/a.ts"], ["pkg/b.ts"]]);
    expect(chunks[1]?.hunks.map((hunk) => hunk.file)).toEqual(["pkg/a.ts"]);
  });

  test("doubles only test-only chunk budgets without mixing source files", () => {
    const limits = { maxFiles: 3, maxDiffLines: 4 };
    const pack = (hunks: DiffHunk[], changed_files = hunks.map((hunk) => hunk.file)) =>
      chunkReviewInput({ ...input, changed_files, hunks }, new Map(), limits);
    const exact = [sized("a.test.ts", 4), sized("b.test.ts", 4)];
    const over = [sized("a.test.ts", 4), sized("b.test.ts", 5)];
    const testToSource = [sized("a.test.ts", 5), sized("z.ts", 1)];
    const sourceToTest = [sized("a.ts", 1), sized("z.test.ts", 5)];

    expect(pack(exact).map(chunkShape)).toEqual([["a.test.ts", "b.test.ts", 8]]);
    expect(pack(over).map(chunkShape)).toEqual([
      ["a.test.ts", 4],
      ["b.test.ts", 5],
    ]);
    expect(pack(testToSource).map(chunkShape)).toEqual([
      ["a.test.ts", 5],
      ["z.ts", 1],
    ]);
    expect(pack(sourceToTest).map(chunkShape)).toEqual([
      ["a.ts", 1],
      ["z.test.ts", 5],
    ]);

    const distinct = [
      sized("c.test.ts", 4),
      sized("d.test.ts", 5),
      sized("e.test.ts", 5),
      sized("f.ts", 1),
      sized("g.ts", 1),
      sized("h.test.ts", 5),
    ];
    const chunks = pack(distinct);
    expect(chunks.flatMap((chunk) => chunk.hunks.map((hunk) => hunk.text)).sort()).toEqual(
      distinct.map((hunk) => hunk.text).sort(),
    );
    expect(chunks.map((chunk) => chunk.chunk.files)).toEqual(
      pack(distinct, distinct.map((hunk) => hunk.file).toReversed()).map((chunk) => chunk.chunk.files),
    );
  });

  test("filters rules and summarizes other files", () => {
    const [chunk] = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
    expect(chunk && [...chunkRules(rules(), chunk).keys()]).toEqual(["app/x.ts"]);
    expect(chunk?.chunk.other_files).toEqual([
      { path: "pkg/a.ts", hunks: 1 },
      { path: "pkg/b.ts", hunks: 1 },
      { path: "root.ts", hunks: 1 },
    ]);
  });

  test("excludes hunkless paths from review chunks while retaining all-hunkless accounting", () => {
    const hunk = h("plain.ts", 1);
    const mixed = { ...input, changed_files: ["plain.ts", "mode-only.ts"], hunks: [hunk] };
    const limits = { maxFiles: 10, maxDiffLines: 100 };
    const plain = chunkReviewInput(mixed, new Map(), limits);
    const gated = chunkReviewInput(mixed, new Map(), limits, undefined, new Map([["plain.ts", "light"]]));

    expect(plain).toHaveLength(1);
    expect(plain[0]).toMatchObject({
      changed_files: ["plain.ts"],
      chunk: { files: ["plain.ts"], other_files: [] },
    });
    expect(gated).toHaveLength(2);
    expect(gated.map((chunk) => chunk.changed_files)).toEqual([["plain.ts"], ["mode-only.ts"]]);
    expect(gated[0]?.chunk.gate_treatment).toBe("light");
    expect(gated[1]?.chunk.gate_treatment).toBe("full");

    const accounting = chunkReviewInput({ ...mixed, hunks: [] }, new Map(), limits);
    expect(accounting).toHaveLength(1);
    expect(accounting[0]).toMatchObject({
      changed_files: ["mode-only.ts", "plain.ts"],
      chunk: { files: ["mode-only.ts", "plain.ts"] },
      work: { kind: "ordinary" },
    });
  });

  test("keeps all-hunkless changes under treatments with explicit or fail-safe full routing", () => {
    const hunkless = { ...input, changed_files: ["binary.bin", "mode-only.ts", "renamed.ts"], hunks: [] };
    const limits = { maxFiles: 10, maxDiffLines: 100 };
    const full = chunkReviewInput(hunkless, new Map(), limits, undefined, undefined, new Map());
    const skipped = chunkReviewInput(
      hunkless,
      new Map(),
      limits,
      undefined,
      new Map(hunkless.changed_files.map((file) => [file, "skip"])),
    );
    const mixed = chunkReviewInput(hunkless, new Map(), limits, undefined, new Map([["binary.bin", "skip"]]));
    for (const chunks of [full, skipped, mixed]) {
      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.changed_files).toEqual(["binary.bin", "mode-only.ts", "renamed.ts"]);
    }
    expect(full[0]?.chunk.gate_treatment).toBe("full");
    expect(skipped[0]?.chunk.gate_treatment).toBe("skip");
    expect(mixed[0]?.chunk.gate_treatment).toBe("full");
  });
});

test("round-trips exact chunk rerun input and rejects legacy manifests", () => {
  const [chunk] = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
  if (!chunk) throw new Error("missing chunk");
  const manifest = chunkRerunManifest(chunk);
  const rerun = reconstructChunk(manifest, "/fresh-worktree");
  expect(rerun).toEqual({
    available: true,
    input: { ...chunk, cwd: "/fresh-worktree", work: { kind: "ordinary", semantic_id: chunk.chunk.id } },
  });
  expect(manifest.rerun).toEqual({ profile: "deep", post: false });
  expect(reconstructChunk(undefined, "/fresh-worktree")).toEqual({
    available: false,
    reason: "rerun input unavailable",
  });
});

test("shared v3 input ref preserves legacy manifests for every chunk", () => {
  const chunks = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
  const recorded = buildRecordedRunInput(chunks);
  const input_ref = recordedRunInputRef(recorded);
  const hoisted = chunks.map(({ chunk }) => ({
    version: 3 as const,
    input_ref,
    chunk_id: chunk.id,
    digest: rerunManifestV3Digest(input_ref, chunk.id),
  }));

  expect(hoisted).toEqual(chunks.map(({ chunk }) => chunkRerunManifestV3(recorded, chunk.id)));
  expect(new Set(hoisted.map((manifest) => manifest.input_ref))).toEqual(new Set([input_ref]));
});

test("records snapshot once and resolves compact v3 chunks exactly", () => {
  const source_snapshot = {
    version: 1 as const,
    patch: "x".repeat(300_000),
    entries: [{ path: "app/x.ts", deleted: false }],
    digest: "a".repeat(64),
  };
  const prInput = { ...input, source_snapshot, target_base_sha: "target-base" };
  const chunks = chunkReviewInput(prInput, rules(), { maxFiles: 1, maxDiffLines: 100 });
  const [chunk] = chunks;
  if (!chunk) throw new Error("missing chunk");
  const recorded = buildRecordedRunInput(chunks);
  const manifest = chunkRerunManifestV3(recorded, chunk.chunk.id);

  expect(recorded.source_snapshot).toBe(source_snapshot);
  expect(
    recorded.chunks.every(
      ({ source }) => !("cwd" in source) && !("repo" in source) && !("source_snapshot" in source),
    ),
  ).toBe(true);
  expect(recordedRunInputRef(recorded)).toBe(recordedRunInputRef(recorded));
  expect(manifest.digest).toBe(rerunManifestV3Digest(manifest.input_ref, manifest.chunk_id));
  expect(JSON.stringify(manifest).length).toBeLessThan(300);
  expect(chunkRerunManifestV3(recorded, chunk.chunk.id)).toEqual(manifest);
  expect(reconstructRecordedChunk(recorded, manifest, "/fresh-worktree")).toMatchObject({
    available: true,
    input: { cwd: "/fresh-worktree", source_snapshot, target_base_sha: "target-base" },
  });
  expect(
    reconstructRecordedChunk(recorded, { ...manifest, input_ref: "f".repeat(64) }, "/fresh-worktree"),
  ).toEqual({
    available: false,
    reason: "rerun input unavailable",
  });
  expect(
    reconstructRecordedChunk(recorded, { ...manifest, digest: "0".repeat(64) }, "/fresh-worktree"),
  ).toEqual({
    available: false,
    reason: "rerun input unavailable",
  });
});

test("replays hard-coded v1 bytes without rewriting historical ids", () => {
  const chunks = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
  const [first] = chunks;
  if (!first) throw new Error("missing chunk");
  const current = buildRecordedRunInput(chunks);
  const legacy = {
    version: 1 as const,
    repo: current.repo,
    chunks: current.chunks.map(({ source, chunk }) => ({ source, chunk })),
  };
  const manifest = {
    version: 3 as const,
    input_ref: "214964dbbc8d7f166e5c12335012c48bfcc60d98493a1da7df013164ba58d031",
    chunk_id: "9f1d03c893fbebf7c10ffa9d0d0e9014043bb9c5cfd08cd1a6ca75fe37c1c054",
    digest: "9614ab560045561fa3ffb50c6769ede15ab09c0df6024da90536842e8bd54cc0",
  };
  expect(first.chunk.id).toBe(manifest.chunk_id);
  expect(recordedRunInputRef(legacy)).toBe(manifest.input_ref);
  expect(reconstructRecordedChunk(legacy, manifest, "/deleted-worktree")).toMatchObject({
    available: true,
    input: { chunk: { id: manifest.chunk_id }, work: { kind: "ordinary", semantic_id: manifest.chunk_id } },
  });
  expect(
    reconstructRecordedChunk(legacy, { ...manifest, digest: "0".repeat(64) }, "/deleted-worktree"),
  ).toEqual({
    available: false,
    reason: "rerun input unavailable",
  });
});

test("keeps v2 and recorded wire chunks classification-free then derives it on replay", () => {
  const [chunk] = chunkReviewInput(
    { ...input, changed_files: ["test/a.test.ts"], hunks: [h("test/a.test.ts", 1)] },
    rules(),
    { maxFiles: 1, maxDiffLines: 4 },
  );
  if (!chunk) throw new Error("missing chunk");
  const v2 = chunkRerunManifest(chunk);
  const recorded = buildRecordedRunInput([chunk]);
  expect(Object.keys(v2.chunk).sort()).toEqual(["files", "id", "index", "other_files", "total"]);
  expect(Object.keys(recorded.chunks[0]?.chunk ?? {}).sort()).toEqual([
    "files",
    "id",
    "index",
    "other_files",
    "total",
  ]);
  expect(reconstructChunk(v2, "/fresh")).toMatchObject({
    input: { chunk: { classification: "test", classification_mix: ["test"] } },
  });
  expect(
    reconstructRecordedChunk(recorded, chunkRerunManifestV3(recorded, chunk.chunk.id), "/fresh"),
  ).toMatchObject({ input: { chunk: { files: ["test/a.test.ts"], classification: "test" } } });
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: [{ ...recorded.chunks[0], chunk: { ...recorded.chunks[0]?.chunk, classification: "test" } }],
    }),
  ).toBe(false);
});

test("rejects malformed recorded input and duplicate chunk ids", () => {
  const chunks = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
  const recorded = buildRecordedRunInput(chunks);
  const [first] = recorded.chunks;
  if (!first) throw new Error("missing recorded chunk");
  expect(isRecordedRunInput({ ...recorded, chunks: [] })).toBe(false);
  expect(isRecordedRunInput({ ...recorded, chunks: [first, { ...first }] })).toBe(false);
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: [{ ...first, source: { ...first.source, changed_files: ["../bad.ts"] } }],
    }),
  ).toBe(false);
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: [{ ...first, source: { ...first.source, cwd: "/leak" } }],
    }),
  ).toBe(false);
});

test("records v2 work exactly and rejects malformed work", () => {
  const [ordinary] = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
  if (!ordinary) throw new Error("missing chunk");
  const body: ReviewChunk = {
    ...ordinary,
    chunk: { ...ordinary.chunk, id: "body-id", files: ["app/x.ts"] },
    changed_files: ["app/x.ts"],
    hunks: [h("app/x.ts", 3)],
    work: {
      kind: "body",
      semantic_id: "body-id",
      file: "app/x.ts",
      declarations: [
        {
          id: "decl",
          kind: "function",
          name: "x",
          exported: true,
          signature: "x",
          file: "app/x.ts",
          start: 1,
          end: 1,
          text: "x",
        },
      ],
      ranges: [{ start: 1, end: 3 }],
      file_end: 3,
      owned_added: [{ start: 3, end: 3 }],
      header: { file: "app/x.ts", start: 1, end: 1, text: "x" },
    },
  };
  const file: ReviewChunk = {
    ...body,
    chunk: { ...body.chunk, id: "file-id" },
    work: {
      kind: "file-level",
      semantic_id: "file-id",
      file: "app/x.ts",
      file_end: 3,
      exports: [
        { id: "export", name: "x", kind: "function", line: 1, signature: "x", declaration_id: "decl" },
      ],
      callers: { status: "unavailable", callers: [] },
    },
  };
  const recorded = buildRecordedRunInput([ordinary, body, file]);
  expect(recorded.version).toBe(2);
  expect(recorded.chunks.map((item) => item.work.kind)).toEqual(["ordinary", "body", "file-level"]);
  for (const recordedChunk of recorded.chunks) {
    const manifest = chunkRerunManifestV3(recorded, recordedChunk.chunk.id);
    expect(reconstructRecordedChunk(recorded, manifest, "/fresh")).toMatchObject({
      available: true,
      input: { chunk: { id: recordedChunk.chunk.id }, work: recordedChunk.work },
    });
  }
  expect(() => chunkRerunManifest(body)).toThrow(/ordinary/);
  expect(isRecordedRunInput({ ...recorded, version: 99 })).toBe(false);
  expect(isRecordedRunInput({ ...recorded, chunks: [{ ...recorded.chunks[0], work: undefined }] })).toBe(
    false,
  );
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: [{ ...recorded.chunks[0], work: { ...recorded.chunks[0]?.work, semantic_id: "bad" } }],
    }),
  ).toBe(false);
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: [
        { ...recorded.chunks[0], source: { ...recorded.chunks[0]?.source, changed_files: ["../bad"] } },
      ],
    }),
  ).toBe(false);
  expect(isRecordedRunInput({ ...recorded, chunks: [recorded.chunks[0], recorded.chunks[0]] })).toBe(false);
  const recordedBody = recorded.chunks.find(({ work }) => work.kind === "body");
  if (recordedBody?.work.kind !== "body") throw new Error("missing body");
  expect(recordedBody.work.file_end).toBe(3);
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: recorded.chunks.map((item) =>
        item === recordedBody ? { ...item, work: { ...item.work, file_end: undefined } } : item,
      ),
    }),
  ).toBe(false);
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: recorded.chunks.map((item) =>
        item === recordedBody ? { ...item, work: { ...item.work, file_end: 0 } } : item,
      ),
    }),
  ).toBe(false);
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: recorded.chunks.map((item) =>
        item === recordedBody ? { ...item, work: { ...item.work, file_end: 3.5 } } : item,
      ),
    }),
  ).toBe(false);
  expect(
    isRecordedRunInput({
      ...recorded,
      chunks: recorded.chunks.map((item) =>
        item === recordedBody ? { ...item, work: { ...item.work, ranges: [{ start: 1, end: 4 }] } } : item,
      ),
    }),
  ).toBe(false);
});

test("ordinary identities include files, normalize only headers, and carry no fallback", () => {
  const limits = { maxFiles: 10, maxDiffLines: 100 };
  const empty = (file: string): ReviewInput => ({ ...input, changed_files: [file], hunks: [] });
  expect(chunkReviewInput(empty("a.ts"), new Map(), limits)[0]?.chunk.id).not.toBe(
    chunkReviewInput(empty("b.ts"), new Map(), limits)[0]?.chunk.id,
  );
  expect(
    chunkReviewInput(empty("a.ts"), new Map(), limits, undefined, new Map())[0]?.chunk.gate_treatment,
  ).toBe("full");
  const shifted = h("a.ts", 99);
  const original = h("a.ts", 1);
  expect(
    chunkReviewInput({ ...input, changed_files: ["a.ts"], hunks: [original] }, new Map(), limits)[0]?.chunk
      .id,
  ).toBe(
    chunkReviewInput({ ...input, changed_files: ["a.ts"], hunks: [shifted] }, new Map(), limits)[0]?.chunk.id,
  );
  const payload = { ...original, text: original.text.replace("+a.ts", "+@@ -9,9 +9,9 @@") };
  expect(
    chunkReviewInput({ ...input, changed_files: ["a.ts"], hunks: [original] }, new Map(), limits)[0]?.chunk
      .id,
  ).not.toBe(
    chunkReviewInput({ ...input, changed_files: ["a.ts"], hunks: [payload] }, new Map(), limits)[0]?.chunk.id,
  );
  const work = chunkReviewInput(
    { ...input, changed_files: ["a.ts"], hunks: [original] },
    new Map(),
    limits,
  )[0]?.work;
  expect(work).toMatchObject({ kind: "ordinary" });
  expect(work).not.toHaveProperty("fallback");
});

test("uses distinct eligible additions at the declaration boundary", () => {
  const source = Array.from({ length: 401 }, (_, index) => `export const value${index} = ${index};`).join(
    "\n",
  );
  const hunk = {
    file: "large.ts",
    new_start: 1,
    new_lines: 401,
    added_lines: Array.from({ length: 400 }, (_, index) => index + 1).concat(400),
    text: `@@ -0,0 +1,401 @@\n${source
      .split("\n")
      .map((line) => `+${line}`)
      .join("\n")}`,
  };
  const ordinary = chunkReviewInput(
    { ...input, changed_files: [hunk.file], hunks: [hunk] },
    new Map(),
    { maxFiles: 1, maxDiffLines: 10 },
    new Map([[hunk.file, { status: "ok", text: source }]]),
  );
  expect(ordinary).toHaveLength(1);
  expect(ordinary[0]?.work).toMatchObject({ kind: "ordinary" });

  hunk.added_lines = Array.from({ length: 401 }, (_, index) => index + 1);
  const split = chunkReviewInput(
    { ...input, changed_files: [hunk.file], hunks: [hunk] },
    new Map(),
    { maxFiles: 1, maxDiffLines: 10 },
    new Map([[hunk.file, { status: "ok", text: source }]]),
  );
  expect(split.filter((chunk) => chunk.work?.kind === "body")).not.toHaveLength(0);
  expect(split.filter((chunk) => chunk.work?.kind === "file-level")).toHaveLength(1);
});

test("records header slices with forty trailing blank lines exactly", () => {
  const file = "blanks.ts";
  const source = `${"\n".repeat(40)}${Array.from({ length: 401 }, (_, index) => `export const value${index} = ${index};`).join("\n")}`;
  const added_lines = Array.from({ length: 401 }, (_, index) => index + 41);
  const chunks = chunkReviewInput(
    {
      ...input,
      changed_files: [file],
      hunks: [
        {
          file,
          new_start: 41,
          new_lines: 401,
          added_lines,
          text: `@@ -0,0 +41,401 @@\n${source
            .split("\n")
            .slice(40)
            .map((line) => `+${line}`)
            .join("\n")}`,
        },
      ],
    },
    new Map(),
    { maxFiles: 1, maxDiffLines: 100 },
    new Map([[file, { status: "ok", text: source }]]),
  );
  const body = chunks.find((chunk) => chunk.work?.kind === "body");
  if (body?.work?.kind !== "body") throw new Error("missing body");
  expect(body.work.header).toEqual({ file, start: 1, end: 40, text: "\n".repeat(39) });
  const recorded = buildRecordedRunInput(chunks);
  expect(
    reconstructRecordedChunk(recorded, chunkRerunManifestV3(recorded, body.chunk.id), "/fresh"),
  ).toMatchObject({
    available: true,
    input: { work: body.work },
  });
});

test("freezes legacy inline v2 manifests without work", () => {
  const [ordinary] = chunkReviewInput(input, rules(), { maxFiles: 1, maxDiffLines: 100 });
  if (!ordinary) throw new Error("missing chunk");
  const manifest = chunkRerunManifest(ordinary);
  expect(manifest.source.digest).toBe("911494c0a143bacf3d918f97567a8b7f1e0ca2f8c1c7c5e7c3991b6d48f36fd6");
  expect(Object.keys(manifest).sort()).toEqual(["chunk", "rerun", "source", "version"]);
  expect(Object.keys(manifest.source).sort()).toEqual([
    "base_sha",
    "changed_files",
    "digest",
    "head_sha",
    "hunks",
    "mode",
    "repo",
    "snapshot",
  ]);
  expect(manifest).not.toHaveProperty("work");
  expect(reconstructChunk(manifest, "/deleted")).toMatchObject({
    available: true,
    input: { work: { kind: "ordinary", semantic_id: ordinary.chunk.id } },
  });
  const body = {
    ...ordinary,
    work: {
      kind: "body" as const,
      semantic_id: ordinary.chunk.id,
      file: "app/x.ts",
      file_end: 1,
      declarations: [],
      ranges: [],
      owned_added: [],
      header: { file: "app/x.ts", start: 1, end: 1, text: "x" },
    },
  };
  expect(() => chunkRerunManifest(body)).toThrow(/ordinary/);
});

function h(file: string, line: number): DiffHunk {
  return {
    file,
    new_start: line,
    new_lines: 1,
    added_lines: [line],
    text: `@@ -0,0 +${line},1 @@\n+${file}`,
  };
}

function big(file: string): DiffHunk {
  return {
    file,
    new_start: 1,
    new_lines: 6,
    added_lines: [1, 2, 3, 4, 5, 6],
    text: "@@ -0,0 +1,6 @@\n+a\n+b\n+c\n+d\n+e\n+f",
  };
}

function rules(): Map<string, MatchedRule[]> {
  return new Map([
    ["app/x.ts", [rule("/repo/.coderabbit.yaml")]],
    ["pkg/a.ts", [rule("/repo/pkg/.coderabbit.yaml")]],
    ["pkg/b.ts", [rule("/repo/pkg/.coderabbit.yaml")]],
    ["root.ts", []],
  ]);
}

function rule(source: string): MatchedRule {
  return { rule_id: source, path: "**", instructions: "x", source, docs: [] };
}

function sized(file: string, count: number): DiffHunk {
  return {
    file,
    new_start: 1,
    new_lines: count,
    added_lines: [1],
    text: Array.from({ length: count }, () => "+x").join("\n"),
  };
}

function lines(chunk: { hunks: DiffHunk[] }) {
  return chunk.hunks.reduce((sum, hunk) => sum + hunk.text.split(/\r?\n/).length, 0);
}

function chunkShape(chunk: { chunk: { files: string[] }; hunks: DiffHunk[] }) {
  return [...chunk.chunk.files, lines(chunk)];
}
