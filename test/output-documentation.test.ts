import { expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import type { DocumentationEvidence } from "../src/documentation.ts";
import {
  DOCUMENTATION_OUTPUT_MAX_BYTES,
  documentationOutput,
  documentationSuppressionReasonCode,
  validateDocumentationOutput,
} from "../src/output/documentation.ts";
import { validateOutputEvent } from "../src/output/protocol.ts";
import {
  type DocumentationCandidateRecord,
  type DocumentationInventoryResult,
  type DocumentationQualification,
  documentationCandidateDigest,
  documentationClaimId,
  documentationReceiptDigest,
  inventoryGroupId,
} from "../src/stages/documentation.ts";
import type { Finding } from "../src/types.ts";

test("omitted documentation config produces a valid initial output", () => {
  // loadConfig always supplies review, even when its TOML table is absent.
  const config = ConfigSchema.parse({ review: {} });
  expect(config.documentation).toEqual({ enabled: false, packages: [] });
  const output = documentationOutput({ enabled: config.documentation.enabled, findings: [] });
  expect(() => validateDocumentationOutput(output)).not.toThrow();
  expect(output.enabled).toBe(false);
  expect(() =>
    validateOutputEvent({
      type: "documentation.updated",
      run_id: "documentation-default",
      ts: "2026-10-27T00:00:00Z",
      documentation: output,
    }),
  ).not.toThrow();
});
function finding(id = "finding"): Finding {
  return {
    id,
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "x.ts",
    line: 1,
    title: "Title",
    body: `React requires this ${id}`,
    confidence: 1,
    verdict: "real",
    verifier_reason: "verified",
  };
}
function fixture(id = "finding", evidenceId = "evidence", excerpt = "exact excerpt") {
  const item = finding(id);
  const span = {
    field: "body" as const,
    start: 0,
    end: 5,
    assertion: "React",
    library: "zod",
    api: "parse",
    version: "1.0.0",
  };
  const candidate: DocumentationCandidateRecord = {
    candidate_id: `candidate-${id}`,
    group_id: inventoryGroupId(item),
    digest: documentationCandidateDigest(item),
    receipt_digest: documentationReceiptDigest(item),
    canonical_finding_id: id,
    finding: item,
    occurrences: [
      { task_id: "task", raw_id: id, canonical_finding_id: id, finding: item, canonical_finding: item },
    ],
    task_ids: ["task"],
    kind: "external",
    claims: [],
    complete: true,
  };
  const claim = {
    claim_id: documentationClaimId(candidate.group_id, span),
    candidate_id: candidate.candidate_id,
    assertion: span.assertion,
    span,
    package: undefined,
  };
  mutable(candidate).claims = [claim];
  const evidence: DocumentationEvidence = {
    evidence_id: evidenceId,
    source_id: "safe-source",
    library_id: "safe-library",
    version: "1.0.0",
    excerpt,
    content_sha256: "hash",
    retrieved_at: "2026-01-01T00:00:00.000Z",
  };
  const assessment = {
    candidate_id: candidate.candidate_id,
    digest: candidate.receipt_digest ?? "",
    claim_id: claim.claim_id,
    disposition: "affirmative" as const,
    evidence_id: evidence.evidence_id,
    excerpt: evidence.excerpt,
  };
  const inventory: DocumentationInventoryResult = {
    candidates: [candidate],
    claims: [claim],
    evidence: [evidence],
    links: [{ claim_id: claim.claim_id, evidence_id: evidence.evidence_id }],
    assessments: [assessment],
    conflicting_evidence_ids: [],
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    tokens_est: 0,
    usageComplete: true,
    task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
    http: { attempted: 1, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
    complete: true,
    suppression_reasons: [],
  };
  const qualification: DocumentationQualification = {
    findings: [item],
    sidecars: [
      {
        candidate_id: candidate.candidate_id,
        digest: candidate.digest,
        receipt_digest: candidate.receipt_digest ?? "",
        occurrences: candidate.occurrences,
        claims: [claim],
        assessments: [assessment],
        evidence: [evidence],
        links: inventory.links,
      },
    ],
    suppressed: [],
  };
  return { item, candidate, claim, evidence, assessment, inventory, qualification };
}
function project(data = fixture(), findings: readonly Finding[] = [data.item]) {
  return documentationOutput({
    enabled: true,
    inventory: data.inventory,
    qualification: data.qualification,
    findings,
  });
}
function mutable<T>(value: T): { -readonly [K in keyof T]: T[K] } {
  return value as { -readonly [K in keyof T]: T[K] };
}

function combined(entries: readonly ReturnType<typeof fixture>[]) {
  const first = entries[0];
  if (!first) throw new Error("missing fixture");
  return documentationOutput({
    enabled: true,
    inventory: {
      ...first.inventory,
      candidates: entries.map((item) => item.candidate),
      claims: entries.map((item) => item.claim),
      evidence: entries.map((item) => item.evidence),
      links: entries.flatMap((item) => item.inventory.links),
      assessments: entries.map((item) => item.assessment),
    },
    qualification: {
      findings: entries.map((item) => item.item),
      sidecars: entries.flatMap((item) => item.qualification.sidecars),
      suppressed: [],
    },
    findings: entries.map((item) => item.item),
  });
}

function setExcerpt(data: ReturnType<typeof fixture>, excerpt: string) {
  mutable(data.evidence).excerpt = excerpt;
  mutable(data.assessment).excerpt = excerpt;
}

test("repository-only diagnostics have no citation", () => {
  const data = fixture();
  mutable(data.candidate).kind = "repository_only";
  mutable(data.candidate).claims = [];
  mutable(data.inventory).claims = [];
  mutable(data.inventory).evidence = [];
  mutable(data.inventory).links = [];
  mutable(data.inventory).assessments = [];
  mutable(data.qualification).sidecars = [];
  const output = project(data);
  expect(output.diagnostics?.candidates.repository_only).toBe(1);
  expect(output.citations).toEqual([]);
});
test("qualified external output cites only admitted safe evidence", () => {
  const data = fixture();
  const output = project(data);
  expect(output.citations[0]?.claims).toEqual([{ claim_id: data.claim.claim_id, evidence_id: "evidence" }]);
  expect(output.evidence).toEqual([data.evidence]);
  expect(JSON.stringify(output)).not.toContain("raw-response");
});
test("membership and nonaffirmative, foreign, or dangling references omit bundles", () => {
  const data = fixture();
  expect(project(data, []).citations).toEqual([]);
  const sidecar = data.qualification.sidecars[0];
  if (!sidecar) throw new Error("missing sidecar");
  mutable(sidecar).assessments = [{ ...data.assessment, disposition: "unknown" }];
  expect(project(data).citations).toEqual([]);
  mutable(sidecar).assessments = [{ ...data.assessment, evidence_id: "foreign" }];
  expect(project(data).citations).toEqual([]);
  mutable(sidecar).assessments = [data.assessment];
  mutable(data.inventory).links = [];
  expect(project(data).citations).toEqual([]);
});
test("duplicate conflicts and hostile fields cannot leak", () => {
  const data = fixture();
  mutable(data.inventory).evidence = [
    data.evidence,
    { ...data.evidence, excerpt: "https://secret.example/raw-response" },
  ];
  mutable(data.inventory).suppression_reasons = ["hostile https://secret.example/raw-response"];
  const text = JSON.stringify(project(data));
  expect(text).not.toContain("secret.example");
  expect(project(data).citations).toEqual([]);
});

test("projects and validates bounded malformed inventory reason codes", () => {
  for (const [reason, code] of [
    ["inventory malformed invalid_json", "malformed_invalid_json"],
    ["inventory malformed not_array_or_length", "malformed_not_array_or_length"],
    ["inventory malformed candidate_ids", "malformed_candidate_ids"],
    ["invalid inventory candidate schema", "invalid_candidate_schema"],
    ["invalid inventory claim schema", "invalid_claim_schema"],
    ["repository-only candidate has claims", "repository_only_claims"],
    ["package not approved", "package_not_approved"],
    ["package version ambiguous", "ambiguous_version"],
    ["package version unresolved", "ambiguous_version"],
    ["missing raw contributor observation", "attribution"],
    ["missing task attribution", "attribution"],
    ["ambiguous canonical attribution", "attribution"],
    ["documentation occurrence changed", "attribution"],
  ] as const) {
    const data = fixture();
    mutable(data.inventory).suppression_reasons = [reason];
    const output = project(data);
    expect(output.diagnostics?.suppression_reasons[code]).toBe(1);
    validateDocumentationOutput(output);
  }
  const invalid = JSON.parse(JSON.stringify(project()));
  invalid.diagnostics.suppression_reasons.unexpected = 0;
  expect(() => validateDocumentationOutput(invalid)).toThrow("invalid documentation output");
});

test("unrecognised suppression reasons retain the other fallback", () => {
  expect(documentationSuppressionReasonCode("unexpected diagnostic")).toBe("other");
});

test("counts a reason represented by inventory and one candidate once", () => {
  const data = fixture();
  mutable(data.inventory).suppression_reasons = ["inventory batch failed"];
  mutable(data.qualification).suppressed = [
    {
      candidate_id: data.candidate.candidate_id,
      digest: data.candidate.digest,
      reason: "inventory batch failed",
    },
  ];
  expect(project(data).diagnostics?.suppression_reasons.failed).toBe(1);
});

test("counts a shared candidate reason once per candidate", () => {
  const first = fixture("first");
  const second = fixture("second");
  mutable(first.inventory).candidates = [first.candidate, second.candidate];
  mutable(first.inventory).suppression_reasons = ["inventory batch failed"];
  mutable(first.qualification).suppressed = [
    {
      candidate_id: first.candidate.candidate_id,
      digest: first.candidate.digest,
      reason: "inventory batch failed",
    },
    {
      candidate_id: second.candidate.candidate_id,
      digest: second.candidate.digest,
      reason: "inventory batch failed",
    },
  ];
  expect(project(first).diagnostics?.suppression_reasons.failed).toBe(2);
});

test("counts unmatched global inventory reasons once", () => {
  const data = fixture();
  mutable(data.inventory).suppression_reasons = ["inventory aborted"];
  expect(project(data).diagnostics?.suppression_reasons.aborted).toBe(1);
});

test("validates legacy and current malformed suppression counters", () => {
  const current = JSON.parse(JSON.stringify(project()));
  validateDocumentationOutput(current);
  if (!current.diagnostics) throw new Error("expected diagnostics");
  const diagnostics = current.diagnostics;

  const {
    malformed_invalid_json: _invalidJson,
    malformed_not_array_or_length: _notArrayOrLength,
    malformed_candidate_ids: _candidateIds,
    ...legacyReasons
  } = diagnostics.suppression_reasons;
  const legacy = {
    ...current,
    diagnostics: { ...diagnostics, suppression_reasons: legacyReasons },
  };
  expect(() => validateDocumentationOutput(legacy)).not.toThrow();

  const {
    malformed_not_array_or_length: _partialNotArrayOrLength,
    malformed_candidate_ids: _partialCandidateIds,
    ...partialReasons
  } = diagnostics.suppression_reasons;
  const partial = {
    ...current,
    diagnostics: { ...diagnostics, suppression_reasons: partialReasons },
  };
  expect(() => validateDocumentationOutput(partial)).not.toThrow();

  const { unknown: _unknown, ...missingLegacyReasons } = diagnostics.suppression_reasons;
  const missingLegacy = {
    ...current,
    diagnostics: { ...diagnostics, suppression_reasons: missingLegacyReasons },
  };
  expect(() => validateDocumentationOutput(missingLegacy)).toThrow("invalid documentation output");

  const unknown = JSON.parse(JSON.stringify(current));
  unknown.diagnostics.suppression_reasons.unexpected = 0;
  expect(() => validateDocumentationOutput(unknown)).toThrow("invalid documentation output");

  const invalid = JSON.parse(JSON.stringify(current));
  invalid.diagnostics.suppression_reasons.malformed_invalid_json = -1;
  expect(() => validateDocumentationOutput(invalid)).toThrow("invalid documentation output");
});
test("sorts deterministically and counts missing assessments", () => {
  const left = fixture("z", "e-z");
  const right = fixture("a", "e-a");
  const missing = fixture("missing", "e-missing");
  const inventory = {
    ...left.inventory,
    candidates: [left.candidate, right.candidate, missing.candidate],
    claims: [left.claim, right.claim, missing.claim],
    evidence: [left.evidence, right.evidence, missing.evidence],
    links: [...left.inventory.links, ...right.inventory.links, ...missing.inventory.links],
    assessments: [left.assessment, right.assessment],
  };
  const qualification = {
    findings: [left.item, right.item],
    sidecars: [...left.qualification.sidecars, ...right.qualification.sidecars],
    suppressed: [],
  };
  const output = documentationOutput({
    enabled: true,
    inventory,
    qualification,
    findings: [left.item, right.item],
  });
  expect(output.citations.map((item) => item.finding_id)).toEqual(["a", "z"]);
  expect(output.diagnostics?.assessments.missing).toBe(1);
});
test("caps UTF-8 snapshots atomically", () => {
  const entries = Array.from({ length: 20 }, (_, index) =>
    fixture(`f-${index}`, `e-${index}`, "é".repeat(6_000)),
  );
  const first = entries[0];
  if (!first) throw new Error("missing fixture");
  const inventory = {
    ...first.inventory,
    candidates: entries.map((item) => item.candidate),
    claims: entries.map((item) => item.claim),
    evidence: entries.map((item) => item.evidence),
    links: entries.flatMap((item) => item.inventory.links),
    assessments: entries.map((item) => item.assessment),
  };
  const qualification = {
    findings: entries.map((item) => item.item),
    sidecars: entries.flatMap((item) => item.qualification.sidecars),
    suppressed: [],
  };
  const output = documentationOutput({
    enabled: true,
    inventory,
    qualification,
    findings: qualification.findings,
  });
  expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(
    DOCUMENTATION_OUTPUT_MAX_BYTES,
  );
  expect(output.omitted.citations).toBeGreaterThan(0);
  expect(output.citations.length + output.omitted.citations).toBe(20);
  expect(output.evidence).toHaveLength(output.citations.length);
});

test("caps final snapshot after multi-digit omission counters", () => {
  const full = `${"é".repeat(5_999)}\"`;
  const entries = Array.from({ length: 21 }, (_, index) =>
    fixture(`f-${index}`, `e-${index}`, index === 0 ? `${"é".repeat(1_000)}\"` : full),
  );
  const initial = combined(entries);
  let remaining = DOCUMENTATION_OUTPUT_MAX_BYTES - Buffer.byteLength(JSON.stringify(initial), "utf8");
  for (const evidence of initial.evidence) {
    const entry = entries.find((item) => item.evidence.evidence_id === evidence.evidence_id);
    if (!entry) throw new Error("missing retained evidence");
    const available = 12 * 1024 - Buffer.byteLength(entry.evidence.excerpt, "utf8");
    const added = Math.min(available, remaining);
    setExcerpt(entry, entry.evidence.excerpt + "x".repeat(added));
    remaining -= added;
    if (!remaining) break;
  }
  expect(remaining).toBe(0);
  const exact = combined(entries);
  expect(Buffer.byteLength(JSON.stringify(exact), "utf8")).toBe(DOCUMENTATION_OUTPUT_MAX_BYTES);
  expect(exact.omitted.citations).toBeGreaterThan(9);
  expect(exact.omitted.evidence).toBeGreaterThan(9);
  validateDocumentationOutput(exact);

  const entry = entries.find((item) => item.evidence.evidence_id === exact.evidence[0]?.evidence_id);
  if (!entry) throw new Error("missing exact-boundary evidence");
  setExcerpt(entry, `${entry.evidence.excerpt}x`);
  const oneByteOver = combined(entries);
  expect(Buffer.byteLength(JSON.stringify(oneByteOver), "utf8")).toBeLessThanOrEqual(
    DOCUMENTATION_OUTPUT_MAX_BYTES,
  );
  expect(oneByteOver.citations.length).toBeLessThan(exact.citations.length);
  expect(oneByteOver.omitted.citations).toBe(exact.omitted.citations + 1);
  expect(oneByteOver.omitted.evidence).toBe(exact.omitted.evidence + 1);
  validateDocumentationOutput(oneByteOver);
});
test("absence preserves enabled state without fabricated diagnostics", () => {
  expect(documentationOutput({ enabled: true, findings: [] })).toEqual({
    schema_version: 1,
    enabled: true,
    citations: [],
    evidence: [],
    omitted: { citations: 0, evidence: 0 },
  });
  expect(documentationOutput({ enabled: false, findings: [] }).enabled).toBe(false);
});

test("combines independent scopes without merging candidate maps", () => {
  const review = fixture("review", "shared");
  const fix = fixture("fix", "shared");
  mutable(fix.candidate).candidate_id = "fix-documentation-fix";
  mutable(fix.claim).candidate_id = fix.candidate.candidate_id;
  mutable(fix.assessment).candidate_id = fix.candidate.candidate_id;
  const fixSidecar = fix.qualification.sidecars[0];
  if (!fixSidecar) throw new Error("missing fix sidecar");
  mutable(fixSidecar).candidate_id = fix.candidate.candidate_id;
  const output = documentationOutput({
    enabled: true,
    findings: [review.item],
    scopes: [
      { inventory: review.inventory, qualification: review.qualification, findings: [review.item] },
      { inventory: fix.inventory, qualification: fix.qualification, findings: fix.qualification.findings },
    ],
  });
  expect(output.citations.map((citation) => citation.candidate_id)).toEqual([
    "fix-documentation-fix",
    "candidate-review",
  ]);
  expect(output.evidence).toHaveLength(1);
  expect(output.diagnostics?.task_counts.planned).toBe(2);
});

test("conflicting evidence across scopes fails closed", () => {
  const review = fixture("review", "shared");
  const fix = fixture("fix", "shared", "different excerpt");
  mutable(fix.candidate).candidate_id = "fix-documentation-fix";
  mutable(fix.claim).candidate_id = fix.candidate.candidate_id;
  mutable(fix.assessment).candidate_id = fix.candidate.candidate_id;
  const fixSidecar = fix.qualification.sidecars[0];
  if (!fixSidecar) throw new Error("missing fix sidecar");
  mutable(fixSidecar).candidate_id = fix.candidate.candidate_id;
  const output = documentationOutput({
    enabled: true,
    findings: [review.item],
    scopes: [
      { inventory: review.inventory, qualification: review.qualification, findings: [review.item] },
      { inventory: fix.inventory, qualification: fix.qualification, findings: fix.qualification.findings },
    ],
  });
  expect(output.citations).toEqual([]);
  expect(output.evidence).toEqual([]);
  expect(output.diagnostics?.inventory_complete).toBe(false);
});
