import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { finalGateDocumentationFinding, gateDocumentationFinding } from "../src/input/docs-drift.ts";
import { compareFinding, filterFindings } from "../src/stages/filter.ts";
import { parseFindings } from "../src/stages/review.ts";
import type { Finding } from "../src/types.ts";

test("suggestion base is an optional string in the public finding contract", async () => {
  const legacy: Finding = {
    id: "legacy",
    source: "correctness",
    kind: "bug",
    severity: "medium",
    file: "src/example.ts",
    line: 1,
    title: "Handle the missing value",
    body: "The missing value throws.",
    confidence: 0.9,
    verdict: "real",
  };
  const edit: Finding = { ...legacy, suggestion_base: "  old();  ", suggestion: "" };
  expect(legacy.suggestion_base).toBeUndefined();
  expect(JSON.parse(JSON.stringify(edit)).suggestion_base).toBe("  old();  ");
  expect(edit.suggestion).toBe("");

  const schema = JSON.parse(
    await readFile(new URL("../docs/output-protocol.schema.json", import.meta.url), "utf8"),
  );
  expect(schema.definitions.finding.properties.suggestion_base).toEqual({ type: "string" });
  expect(schema.definitions.finding.required).not.toContain("suggestion_base");
});

test("shared schema prompt requests exact original and complete replacement without patch approval", async () => {
  const prompt = await readFile(new URL("../prompts/finding-schema.md", import.meta.url), "utf8");
  const example = JSON.parse(prompt.split("```json\n")[1]?.split("\n```")[0] ?? "null");
  expect(Array.isArray(example)).toBe(true);
  expect(example).toHaveLength(1);
  expect(example[0].suggestion_base).toBe("original");
  expect(example[0].suggestion).toBe("replacement");
  expect(example[0].file).toBe("repo-relative");
  expect(example[0].body).toContain("cite code");
  const concrete = [
    {
      ...example[0],
      id: "12345678-1234-4123-8123-123456789012",
      source: "guidelines",
      kind: "rule-violation",
      severity: "medium",
    },
  ];
  expect(parseFindings(JSON.stringify(concrete), "guidelines")).toHaveLength(1);
  expect(() => parseFindings(JSON.stringify(concrete[0]), "guidelines")).toThrow();
  for (const rule of [
    "New-side inclusive line..end_line (default line)",
    "exact base + complete replacement",
    "preserve whitespace",
    "Strip <=1 final LF; split LF; base >=1 line",
    'Replacement "" deletes; "\\n"=one blank line',
    "Equal arrays=no-op",
    "Insertion retains anchor",
    "Max40 lines/8192 UTF8 bytes per side",
    "Missing edits valid",
    "host checks source, not semantic fix approval",
    "critical=data loss/security/outage",
    "high=wrong behavior users hit",
    "medium=edge-case bug/clear rule violation",
    "low=minor",
    "Omit uncertain/unsafe/docs:* edits",
  ])
    expect(prompt).toContain(rule);
  expect(Buffer.byteLength(prompt)).toBeLessThan(1000);
});

test("malformed optional bases do not invalidate any finding in the array", () => {
  const raw = {
    id: "12345678-1234-4123-8123-123456789012",
    source: "guidelines",
    kind: "bug",
    severity: "medium",
    file: "src/a.ts",
    line: 1,
    title: "title",
    body: "body",
    confidence: 0.9,
    verdict: "n/a",
    suggestion: "new",
  };
  for (const base of [undefined, null, 12, {}, [], true]) {
    const parsed = parseFindings(JSON.stringify([{ ...raw, suggestion_base: base }, raw]), "guidelines");
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.suggestion_base).toBeUndefined();
    expect(parsed[0]).not.toHaveProperty("suggestion_base");
    expect(Object.keys(parsed[0] ?? {})).toEqual(Object.keys(JSON.parse(JSON.stringify(parsed[0]))));
    expect(parsed[0]?.suggestion).toBe("new");
  }
  for (const base of ["", "  old  ", "a\n\nb "]) {
    expect(
      parseFindings(JSON.stringify([{ ...raw, suggestion_base: base }]), "guidelines")[0]?.suggestion_base,
    ).toBe(base);
  }
});

test("both docs gates remove replacement and original assertions", () => {
  const claim = { id: "docs:claim", base_sha: "base", path: "README.md", start: 1, end: 1, text: "claim" };
  const finding: Finding = {
    id: "docs",
    source: "guidelines",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    rule_id: claim.id,
    title: "title",
    body: 'Claim: "claim"\nreason',
    confidence: 0.9,
    verdict: "real",
    suggestion: "new",
    suggestion_base: "old",
  };
  const context = { taskFile: finding.file, ownedAdded: [{ start: 1, end: 1 }], claims: [claim] };
  const raw = gateDocumentationFinding(finding, context);
  expect(raw).toBeDefined();
  expect(raw).not.toHaveProperty("suggestion");
  expect(raw).not.toHaveProperty("suggestion_base");
  if (!raw) throw new Error("raw gate rejected fixture");
  const final = finalGateDocumentationFinding({ ...raw, suggestion: "new", suggestion_base: "old" }, context);
  expect(final).toBeDefined();
  expect(final).not.toHaveProperty("suggestion");
  expect(final).not.toHaveProperty("suggestion_base");
});

test("base is only a final deterministic representative tie-break", () => {
  const finding: Finding = {
    id: "first",
    source: "correctness",
    kind: "bug",
    severity: "medium",
    file: "a.ts",
    line: 1,
    title: "title",
    body: "body",
    confidence: 0.9,
    verdict: "real",
    suggestion: "new",
  };
  const a = { ...finding, suggestion_base: "a" };
  const b = { ...finding, id: "second", suggestion_base: "b" };
  const compare = (left: Finding, right: Finding) => compareFinding(left, right, new Map());
  expect([a, b].sort(compare)).toEqual([b, a].sort(compare));
  expect(compare(a, b)).toBeLessThan(0);
  expect(compare({ ...a, severity: "high" }, b)).toBeLessThan(0);
  expect(compare(finding, { ...finding, suggestion_base: "" })).toBeGreaterThan(0);
  const { suggestion: _suggestion, ...withoutSuggestion } = finding;
  expect(compare(withoutSuggestion, { ...finding, suggestion: "" })).toBeGreaterThan(0);
  expect(compare({ ...a, suggestion_base: "a" }, { ...a, suggestion_base: "a\u200b" })).not.toBe(0);
});

test("unreadable-source dedup ignores differing or malformed base assertions", async () => {
  const raw = {
    id: "12345678-1234-4123-8123-123456789012",
    source: "guidelines",
    kind: "bug",
    severity: "medium",
    file: "missing-file.ts",
    line: 1,
    title: "title",
    body: "body",
    confidence: 0.9,
    verdict: "real",
    suggestion: "new",
  };
  const findings = parseFindings(
    JSON.stringify([
      { ...raw, suggestion_base: null },
      { ...raw, suggestion_base: "old" },
      { ...raw, suggestion_base: "other" },
    ]),
    "guidelines",
  );
  const result = await filterFindings({
    repoKey: "test/repo",
    cwd: process.env.HOME ?? "",
    findings,
    posted: new Set(),
  });
  expect(result.outsideDiff).toHaveLength(1);
});
