import { describe, expect, test } from "bun:test";
import type { ReviewChunk } from "../src/input/chunk.ts";
import {
  CHUNK_CACHE_FORMAT_VERSION,
  type CachedCandidate,
  type CachedGroupV2,
  type ChunkCacheKeyInput,
  type DocumentationCacheBinding,
  anchorFinding,
  anchorFindingResult,
  chunkCacheKey,
  chunkCacheKeyComponents,
  documentationCacheBinding,
  hunkContentHash,
  parseCachedGroup,
  rebaseCachedGroup,
  validateCachedGroupCorrespondence,
} from "../src/input/chunk-cache.ts";
import {
  type ChunkDocumentation,
  type DocumentationProjection,
  canonicalDocumentationCitation,
} from "../src/input/docs-drift.ts";
import {
  documentationCandidateDigest,
  documentationPolicyDigest,
  documentationReceiptDigest,
  inventoryGroupId,
} from "../src/stages/documentation.ts";
import type { DiffHunk, Finding } from "../src/types.ts";

const hunk = (new_start = 10, text = "@@ -1,2 +10,2 @@ context\n line\n+added") => ({
  file: "src/a.ts",
  text,
  new_start,
  new_lines: 2,
  added_lines: [new_start + 1],
});
const finding = (line = 11, end_line?: number): Finding => ({
  id: "transient-id",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/a.ts",
  line,
  ...(end_line === undefined ? {} : { end_line }),
  title: "title",
  body: "body",
  confidence: 0.9,
  verdict: "real",
  verifier_reason: "confirmed",
  seen_in: { count: 1, total: 2 },
});
const chunk = (hunks: DiffHunk[] = [hunk()]): ReviewChunk => ({
  repo: "repo",
  cwd: "/tmp/repo",
  mode: "staged",
  base_sha: "base",
  head_sha: "head",
  changed_files: [...new Set(hunks.map((item) => item.file))],
  hunks,
  chunk: { id: "chunk-1", index: 0, total: 1, files: ["src/a.ts"], other_files: [] },
});
const keyInput = (): ChunkCacheKeyInput => ({
  repo: "owner/repo",
  profile: "deep",
  reviewer: "correctness",
  model: "openai/gpt",
  sample_count: 2,
  rules_hash: "rules",
  learnings_hash: "learnings",
  agents_hash: "agents",
  policy_hash: "policy",
  task_kind: "ordinary",
  chunk_semantic_id: "ordinary:src/a.ts",
  representation_policy: "ordinary-representation-v1",
  task_ids: ["a".repeat(64), "b".repeat(64)],
  hunks: [hunk()],
});
const taskIds = ["task-0", "task-1"];
const documentation = (entries: readonly CachedCandidate[] = []) => {
  const digest = documentationPolicyDigest();
  return {
    policy_digest: digest,
    inventory_prompt_digest: digest,
    task_ids: taskIds,
    zero_candidates: entries.length === 0,
    candidates: entries.map((entry, candidateIndex) => {
      const canonical_finding_id = required(entry.canonical_finding_id);
      const hunk_start = required(entry.anchor.hunk_start);
      const rawFinding = (id: string): Finding => ({
        id,
        ...entry.finding,
        line: hunk_start + entry.anchor.line_offset,
        ...(entry.anchor.end_line_offset === undefined
          ? {}
          : { end_line: hunk_start + entry.anchor.end_line_offset }),
        seen_in: { count: entry.samples.length, total: 2 },
      });
      const canonical = { ...rawFinding(required(entry.contributors?.[0])), id: canonical_finding_id };
      return {
        candidate_id: `documentation-${candidateIndex}`,
        group_id: inventoryGroupId(canonical),
        digest: documentationCandidateDigest(canonical),
        receipt_digest: documentationReceiptDigest(canonical),
        canonical_finding_id,
        occurrences: required(entry.contributors).map((raw_id, occurrenceIndex) => {
          const finding = rawFinding(raw_id);
          return {
            task_id: required(taskIds[entry.samples[occurrenceIndex] ?? 0]),
            raw_id,
            canonical_finding_id,
            finding,
            canonical_finding: canonical,
          };
        }),
        kind: "repository_only" as const,
        complete: true,
      };
    }),
  };
};
const documentationBinding = (ids: readonly string[] = taskIds): DocumentationCacheBinding => ({
  selector_version: "docs-drift-v1",
  base_sha: "base",
  digest: "c".repeat(64),
  claims: ids.map((task_id) => ({ task_id, claim_ids: [`docs:${"d".repeat(64)}`] })),
});
const projection = (claimIds = [`docs:${"d".repeat(64)}`]): DocumentationProjection => ({
  selector_version: "docs-drift-v1",
  base_sha: "base",
  claims: claimIds.map((id) => ({
    id,
    base_sha: "base",
    path: "README.md",
    start: 1,
    end: 1,
    text: "claim",
  })),
  omissions: { documents: 0, sections: 0, source_bytes: 0 },
  digest: "c".repeat(64),
  block: "",
});
const group = (overrides: Partial<CachedGroupV2> = {}): CachedGroupV2 => {
  const current = chunk();
  const raw = { ...finding(), verifier_reason: "reason" };
  const anchor = required(anchorFinding(raw, current));
  const { id: _id, line: _line, end_line: _end, seen_in: _seen, ...stored } = raw;
  const candidates: CachedCandidate[] = [
    {
      canonical_finding_id: "canonical",
      finding: stored,
      anchor,
      samples: [0],
      disposition: { source: "runner", verdict: "real", reason: "reason" },
      retained: true,
      contributors: [raw.id],
    },
  ];
  const cached: CachedGroupV2 = {
    version: CHUNK_CACHE_FORMAT_VERSION,
    sample_count: 2,
    candidates,
    documentation: documentation(candidates),
    ...overrides,
  };
  cached.documentation = overrides.documentation ?? documentation(cached.candidates);
  return cached;
};

test("optional suggestion bases survive strict cache parsing and coordinate rebasing", () => {
  const legacy = group();
  expect(parseCachedGroup(legacy)).not.toBeNull();
  for (const base of ["", "  old();  ", "a\n\nb "]) {
    const stored = group();
    candidate(stored).finding.suggestion_base = base;
    candidate(stored).finding.suggestion = "";
    stored.documentation = documentation(stored.candidates);
    const parsed = parseCachedGroup(stored);
    expect(parsed).not.toBeNull();
    const rebased = rebaseCachedGroup(stored, chunk([hunk(20)]));
    expect(rebased).not.toBeNull();
    expect(candidate(required(rebased)).finding).toMatchObject({
      line: 21,
      suggestion_base: base,
      suggestion: "",
    });
  }
  const invalid = group();
  Object.assign(candidate(invalid).finding, { suggestion_base: 42 });
  expect(parseCachedGroup(invalid)).toBeNull();
});
const documentationContext = (): ChunkDocumentation => ({
  ownedAddedByFile: new Map([["src/a.ts", [{ start: 11, end: 11 }]]]),
  projection: projection(),
});
const docsGroup = (): CachedGroupV2 => {
  const stored = group();
  const entry = candidate(stored);
  const claim = required(projection().claims[0]);
  entry.finding = {
    ...entry.finding,
    source: "guidelines",
    kind: "bug",
    rule_id: claim.id,
    body: [canonicalDocumentationCitation(claim, "claim"), "\n\nreason"].join(""),
  };
  entry.samples = [0, 1];
  entry.contributors = ["raw-0", "raw-1"];
  const raw = (id: string): Finding => ({
    ...entry.finding,
    id,
    line: 11,
    body: entry.finding.body,
    seen_in: { count: 1, total: 2 },
  });
  const first = raw("raw-0");
  const second = raw("raw-1");
  stored.documentation = {
    policy_digest: documentationPolicyDigest(),
    inventory_prompt_digest: documentationPolicyDigest(),
    task_ids: taskIds,
    zero_candidates: false,
    candidates: [
      {
        candidate_id: "documentation",
        group_id: inventoryGroupId(first),
        digest: documentationCandidateDigest(entry.finding as Finding),
        receipt_digest: documentationReceiptDigest(entry.finding as Finding),
        canonical_finding_id: "canonical",
        occurrences: [
          { task_id: required(taskIds[0]), raw_id: first.id, finding: first },
          { task_id: required(taskIds[1]), raw_id: second.id, finding: second },
        ],
        kind: "repository_only",
        complete: true,
      },
    ],
  };
  stored.documentation_binding = documentationBinding();
  return stored;
};
const required = <T>(value: T | undefined | null): T => {
  if (value === undefined || value === null) throw new Error("missing fixture value");
  return value;
};
const candidate = <T>(value: { candidates: T[] }): T => required(value.candidates[0]);
const stageGroup = (
  verdict: "real" | "false" | "unsure",
  severity: Finding["severity"],
  retained: boolean,
): CachedGroupV2 => {
  const cached = group();
  const entry = candidate(cached);
  entry.finding.verdict = verdict;
  entry.finding.verifier_reason = "reason";
  entry.finding.severity = severity;
  entry.disposition = { source: "runner", verdict, reason: "reason" };
  entry.retained = retained;
  cached.documentation = documentation(cached.candidates);
  return cached;
};

describe("chunk cache key", () => {
  test("hashes every semantic dimension and preserves duplicate hunk hashes", () => {
    const base = keyInput();
    const key = chunkCacheKey(base);
    const variants: ChunkCacheKeyInput[] = [
      { ...base, repo: "other/repo" },
      { ...base, profile: "fast" },
      { ...base, reviewer: "security" },
      { ...base, model: "openai/other" },
      { ...base, sample_count: 3 },
      { ...base, rules_hash: "other" },
      { ...base, learnings_hash: "other" },
      { ...base, agents_hash: "other" },
      { ...base, custom_agent_identity: "custom-agent:a" },
      { ...base, custom_agents_hash: "custom" },
      { ...base, policy_hash: "other" },
      { ...base, chunk_semantic_id: "ordinary:src/b.ts" },
      { ...base, representation_policy: "ordinary-representation-v2" },
      { ...base, task_ids: ["a".repeat(64), "c".repeat(64)] },
      { ...base, hunks: [hunk(10, "@@ -1 +10 @@\n+other")] },
    ];
    for (const variant of variants) expect(chunkCacheKey(variant)).not.toBe(key);
    expect(chunkCacheKey({ ...base, hunks: [hunk(), { ...hunk(), file: "src/b.ts" }] })).not.toBe(key);
    expect(chunkCacheKey({ ...base, hunks: [hunk(20)] })).toBe(key);
    expect(key).not.toBe("c1a8105d3f2913dd9959c1f5aed9c87ff804268cfbf25941107a3a50c74f91ab");
  });

  test("normalizes only CRLF and numeric header ranges", () => {
    const original = hunk(10, "@@ -1,2 +10,2 @@ trailing context\r\n line\r\n+added");
    const shifted = hunk(20, "@@ -99,2 +20,2 @@ trailing context\n line\n+added");
    expect(hunkContentHash(original.file, original)).toBe(hunkContentHash(shifted.file, shifted));
    expect(hunkContentHash(original.file, original)).not.toBe(
      hunkContentHash(shifted.file, { ...shifted, text: shifted.text.replace("trailing context", "other") }),
    );
    expect(hunkContentHash("a\0b", { text: "c" })).not.toBe(hunkContentHash("a", { text: "b\0c" }));
  });

  test("hashes complete large hunks while preserving normalization and cache anchors", () => {
    for (const length of [100_001, 180_000, 300_000]) {
      const body = ` line\n+${"x".repeat(length)}`;
      const original = hunk(10, `@@ -1,2 +10,2 @@ context\r\n${body.replaceAll("\n", "\r\n")}`);
      const shifted = hunk(20, `@@ -99,2 +20,2 @@ context\n${body}`);
      const changed = { ...shifted, text: `${shifted.text.slice(0, -1)}y` };
      const hash = hunkContentHash(original.file, original);
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
      expect(hunkContentHash(shifted.file, shifted)).toBe(hash);
      expect(hunkContentHash(changed.file, changed)).not.toBe(hash);
      const input = { ...keyInput(), hunks: [original] };
      expect(chunkCacheKey(input)).toBe(chunkCacheKey({ ...input, hunks: [shifted] }));
      expect(chunkCacheKey(input)).not.toBe(chunkCacheKey({ ...input, hunks: [changed] }));
      expect(chunkCacheKeyComponents(input, {}).hunk_hashes).toEqual([hash]);
      const cached = group();
      candidate(cached).anchor = required(anchorFinding(finding(), chunk([original])));
      expect(parseCachedGroup(cached)).not.toBeNull();
      expect(rebaseCachedGroup(cached, chunk([shifted]))?.candidates[0]?.finding.line).toBe(21);
    }
  });

  test("rejects invalid hunk text without relaxing metadata or path limits", () => {
    for (const text of ["", null, undefined, 42, {}, []])
      expect(() => hunkContentHash("src/a.ts", { text: text as string })).toThrow("invalid hunk text");
    expect(() => hunkContentHash("x".repeat(100_001), hunk())).toThrow("invalid repository path");
    expect(() => chunkCacheKey({ ...keyInput(), repo: "x".repeat(100_001) })).toThrow(
      "invalid chunk cache key input",
    );
  });

  test("rejects invalid key input", () => {
    expect(() => chunkCacheKey({ ...keyInput(), repo: "" })).toThrow();
    expect(() => chunkCacheKey({ ...keyInput(), sample_count: 0 })).toThrow();
    expect(() => chunkCacheKey({ ...keyInput(), hunks: [] })).toThrow();
  });

  test("binds claim-bearing guidelines keys without changing ordinary keys", () => {
    const ordinary = keyInput();
    expect(chunkCacheKey(ordinary)).toBe("829844b315681d77f0641ce56c798c0c8416f5b611bc5b1c64ddde0e6aa3269e");
    const binding = documentationBinding(required(ordinary.task_ids));
    const guidelines = { ...ordinary, reviewer: "guidelines", documentation_binding: binding };
    const key = chunkCacheKey(guidelines);
    for (const documentation_binding of [
      { ...binding, selector_version: "docs-drift-v2" },
      { ...binding, base_sha: "other-base" },
      { ...binding, digest: "e".repeat(64) },
      {
        ...binding,
        claims: binding.claims.map((claim, index) =>
          index ? claim : { ...claim, claim_ids: [`docs:${"f".repeat(64)}`] },
        ),
      },
    ])
      expect(chunkCacheKey({ ...guidelines, documentation_binding })).not.toBe(key);
    expect(() => chunkCacheKey({ ...ordinary, documentation_binding: binding })).toThrow();
  });

  test("canonicalizes paired documentation task bindings without reordering samples", () => {
    const base = keyInput();
    const task_ids = [...required(base.task_ids)].reverse();
    const binding = required(documentationCacheBinding(projection(), task_ids, "guidelines"));
    expect(binding).toEqual(documentationBinding(task_ids));
    const ordered = {
      ...base,
      reviewer: "guidelines",
      documentation_binding: documentationBinding(base.task_ids),
    };
    const reversed = { ...base, task_ids, reviewer: "guidelines", documentation_binding: binding };
    expect(chunkCacheKey(reversed)).toBe(chunkCacheKey(ordered));
    const stored = group({
      candidates: [],
      documentation: {
        ...documentation(),
        task_ids: [...taskIds].reverse(),
        candidates: [],
        zero_candidates: true,
      },
      documentation_binding: documentationBinding([...taskIds].reverse()),
    });
    expect(parseCachedGroup(stored)).not.toBeNull();
    expect(validateCachedGroupCorrespondence(group(), [...taskIds].reverse())).toBeFalse();
  });
});

describe("cached group parser", () => {
  test("accepts complete zero-finding groups", () => {
    expect(
      parseCachedGroup({
        version: CHUNK_CACHE_FORMAT_VERSION,
        sample_count: 2,
        candidates: [],
        documentation: documentation(),
      }),
    ).toEqual({
      version: CHUNK_CACHE_FORMAT_VERSION,
      sample_count: 2,
      candidates: [],
      documentation: documentation(),
    });
  });

  test("rejects legacy v1 groups and current groups without documentation", () => {
    const { documentation: _documentation, ...legacy } = group();
    expect(parseCachedGroup({ ...legacy, version: 1 })).toBeNull();
    expect(parseCachedGroup(legacy)).toBeNull();
  });

  test("enforces every stage-4 retention combination", () => {
    const severities: Finding["severity"][] = ["critical", "high", "medium", "low"];
    for (const verdict of ["real", "false", "unsure"] as const) {
      for (const severity of severities) {
        for (const retained of [false, true]) {
          const expected = verdict !== "false";
          const parsed = parseCachedGroup(stageGroup(verdict, severity, retained));
          expect(parsed === null).toBe(
            (verdict === "unsure" && severity === "medium") || retained !== expected,
          );
        }
      }
    }
    const verdictMismatch = stageGroup("real", "high", true);
    candidate(verdictMismatch).finding.verdict = "false";
    expect(parseCachedGroup(verdictMismatch)).toBeNull();
    const reasonMismatch = stageGroup("real", "high", true);
    candidate(reasonMismatch).finding.verifier_reason = "other";
    expect(parseCachedGroup(reasonMismatch)).toBeNull();
  });

  test("rejects malformed and sparse envelopes", () => {
    const sparseCandidates = group();
    sparseCandidates.candidates = new Array(1);
    const sparseSamples = group();
    candidate(sparseSamples).samples = new Array(1);
    const cases: unknown[] = [
      { ...group(), extra: true },
      { ...group(), version: CHUNK_CACHE_FORMAT_VERSION - 1 },
      { ...group(), sample_count: 0 },
      { ...group(), candidates: [{ ...candidate(group()), samples: [1, 0] }] },
      { ...group(), candidates: [{ ...candidate(group()), samples: [2] }] },
      sparseCandidates,
      sparseSamples,
      {
        ...group(),
        candidates: [{ ...candidate(group()), anchor: { ...candidate(group()).anchor, file: "src/b.ts" } }],
      },
      {
        ...group(),
        candidates: [{ ...candidate(group()), anchor: { ...candidate(group()).anchor, hunk_hash: "bad" } }],
      },
      {
        ...group(),
        candidates: [
          { ...candidate(group()), disposition: { source: "fail-open", verdict: "real", reason: "x" } },
        ],
      },
    ];
    for (const value of cases) expect(parseCachedGroup(value)).toBeNull();
    expect(() => rebaseCachedGroup(sparseCandidates, chunk())).not.toThrow();
    expect(rebaseCachedGroup(sparseCandidates, chunk())).toBeNull();
  });
});

test("requires exact sample-to-occurrence correspondence", () => {
  const cached = group();
  const entry = candidate(cached);
  cached.candidates[0] = { ...entry, samples: [0, 1], contributors: ["raw-a", "raw-b"] };
  cached.documentation = documentation(cached.candidates);
  expect(validateCachedGroupCorrespondence(cached, taskIds)).toBe(true);
  cached.candidates[0] = { ...required(cached.candidates[0]), samples: [0] };
  expect(validateCachedGroupCorrespondence(cached, taskIds)).toBe(false);
  cached.candidates[0] = { ...required(cached.candidates[0]), samples: [0, 1] };
  const record = required(cached.documentation.candidates[0]);
  cached.documentation = {
    ...cached.documentation,
    candidates: [{ ...record, occurrences: record.occurrences.slice(0, 1) }],
  };
  expect(validateCachedGroupCorrespondence(cached, taskIds)).toBe(false);
});

describe("cache anchors and rebase", () => {
  test("anchors only wholly-contained, unique, safe-integer ranges", () => {
    const current = chunk();
    expect(required(anchorFinding(finding(11), current))).toMatchObject({ file: "src/a.ts", line_offset: 1 });
    expect(anchorFinding(finding(9), current)).toBeNull();
    expect(anchorFinding(finding(10, 12), current)).toBeNull();
    expect(anchorFinding(finding(11), chunk([{ ...hunk() }, { ...hunk() }]))).toBeNull();
    expect(anchorFinding(finding(11), chunk([{ ...hunk(), new_lines: 0 }]))).toBeNull();
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(anchorFinding(finding(11), chunk([{ ...hunk(), new_start: value }]))).toBeNull();
      expect(anchorFinding(finding(value), current)).toBeNull();
    }
  });

  test("classifies exact anchor outcomes", () => {
    const cases = [
      ["outside", finding(9), chunk(), { failure: "anchor:outside-hunks" }],
      [
        "overlapping hunks",
        finding(11),
        chunk([{ ...hunk() }, { ...hunk(11, "@@ -1 +11 @@\n+different") }]),
        { failure: "anchor:ambiguous-hunk" },
      ],
      [
        "duplicate same-file content hash",
        finding(11),
        chunk([{ ...hunk() }, { ...hunk(30) }]),
        { failure: "anchor:ambiguous-hunk" },
      ],
      ["clean", finding(11), chunk(), { anchor: { file: "src/a.ts", line_offset: 1 } }],
      ["invalid line", finding(0), chunk(), { failure: "anchor:outside-hunks" }],
      ["invalid range", finding(11, 10), chunk(), { failure: "anchor:outside-hunks" }],
    ] as const;
    for (const [_name, value, current, expected] of cases)
      expect(anchorFindingResult(value, current)).toMatchObject(expected);
  });

  test("reuses zero-finding deletion chunks but rejects deletion anchors", () => {
    const deletion = { ...hunk(0, "@@ -1 +0,0 @@\n-removed"), new_lines: 0, added_lines: [] };
    const empty: CachedGroupV2 = {
      version: CHUNK_CACHE_FORMAT_VERSION,
      sample_count: 2,
      candidates: [],
      documentation: documentation(),
    };
    expect(rebaseCachedGroup(empty, chunk([deletion]))).toEqual({
      sample_count: 2,
      candidates: [],
      documentation: documentation(),
    });
    const stored = group();
    candidate(stored).anchor = {
      ...candidate(stored).anchor,
      hunk_hash: hunkContentHash(deletion.file, deletion),
    };
    expect(rebaseCachedGroup(stored, chunk([deletion]))).toBeNull();
  });

  test("rejects duplicate, missing, extra, and swapped documentation task bindings", () => {
    const stored = group();
    const entry = candidate(stored);
    entry.finding.rule_id = `docs:${"d".repeat(64)}`;
    stored.documentation = documentation(stored.candidates);
    stored.documentation_binding = documentationBinding();
    expect(parseCachedGroup(stored)).not.toBeNull();
    const missing = structuredClone(stored);
    required(required(missing.documentation_binding).claims[0]).claim_ids = [];
    expect(parseCachedGroup(missing)).toBeNull();
    const duplicate = structuredClone(stored);
    required(required(duplicate.documentation_binding).claims[1]).task_id = required(taskIds[0]);
    expect(parseCachedGroup(duplicate)).toBeNull();
    const extra = structuredClone(stored);
    required(extra.documentation_binding).claims.push({
      task_id: "extra-task",
      claim_ids: [`docs:${"d".repeat(64)}`],
    });
    expect(parseCachedGroup(extra)).toBeNull();
    const swapped = structuredClone(stored);
    required(required(swapped.documentation_binding).claims[0]).claim_ids = [`docs:${"e".repeat(64)}`];
    expect(parseCachedGroup(swapped)).toBeNull();
  });

  test("rebases a uniquely matching shifted hunk by stored offsets", () => {
    const original = { ...hunk(), new_lines: 3 };
    const stored = group();
    candidate(stored).anchor = required(anchorFinding(finding(11, 12), chunk([original])));
    stored.documentation = documentation(stored.candidates);
    expect(
      candidate(required(rebaseCachedGroup(stored, chunk([{ ...hunk(20), new_lines: 3 }])))).finding,
    ).toMatchObject({ line: 21, end_line: 22 });
  });

  test("rejects duplicate normalized current hunk hashes", () => {
    expect(rebaseCachedGroup(group(), chunk([hunk(20), hunk(30)]))).toBeNull();
  });

  test("rebases consistent candidates above the sample ceiling", () => {
    const stored = stageGroup("real", "high", true);
    const original = hunk(100_001);
    candidate(stored).anchor = required(anchorFinding(finding(100_002), chunk([original])));
    stored.documentation = documentation(stored.candidates);
    const rebased = required(rebaseCachedGroup(stored, chunk([original])));
    expect(candidate(rebased).finding).toMatchObject({ line: 100_002, seen_in: { count: 1, total: 2 } });
    expect(candidate(rebased).finding.id).not.toBe("transient-id");
  });

  test("rejects current anchors when chunks move alongside deletions", () => {
    const deletion = { ...hunk(0, "@@ -1 +0,0 @@\n-removed"), new_lines: 0, added_lines: [] };
    expect(rebaseCachedGroup(group(), chunk([deletion, hunk(20)]))).toBeNull();
  });

  test("rejects endpoint overflow and accepts maximum safe one-line anchors", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(anchorFinding(finding(max), chunk([{ ...hunk(max), new_lines: 2 }]))).toBeNull();
    expect(anchorFinding(finding(max), chunk([{ ...hunk(max), new_lines: 1 }]))).toMatchObject({
      line_offset: 0,
    });
  });
});

describe("cached documentation contributors", () => {
  test("validates every contributor against the current projection", () => {
    expect(validateCachedGroupCorrespondence(docsGroup(), taskIds, documentationContext())).toBeTrue();
  });
  test("rejects an invalid contributor", () => {
    const stored = docsGroup();
    const occurrence = required(required(required(stored.documentation).candidates[0]).occurrences[1]);
    occurrence.finding.body = occurrence.finding.body.replace('"claim"', '"other"');
    expect(validateCachedGroupCorrespondence(stored, taskIds, documentationContext())).toBeFalse();
  });
});
