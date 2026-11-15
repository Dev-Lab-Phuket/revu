import type { DocumentationAssessment, DocumentationEvidence } from "../documentation.ts";
import { isSafeNonNegativeInteger } from "../provenance.ts";
import {
  type DocumentationCandidateRecord,
  type DocumentationInventoryResult,
  type DocumentationPublicationSidecar,
  type DocumentationQualification,
  documentationCandidateDigest,
  documentationReceiptDigest,
} from "../stages/documentation.ts";
import type { Finding, TaskCounts } from "../types.ts";

export const DOCUMENTATION_OUTPUT_MAX_BYTES = 128 * 1024;
const MAX_ID_CHARS = 512;
const MAX_EXCERPT_BYTES = 12 * 1024;
const SEP = String.fromCharCode(0);
const LEGACY_REASONS = [
  "incomplete",
  "unknown",
  "missing_assessment",
  "missing_evidence",
  "duplicate",
  "overflow",
  "disabled",
  "unresolved",
  "capped",
  "failed",
  "aborted",
  "other",
] as const;
const MALFORMED_REASONS = [
  "malformed_invalid_json",
  "malformed_not_array_or_length",
  "malformed_candidate_ids",
  "invalid_candidate_schema",
  "invalid_claim_schema",
  "repository_only_claims",
] as const;
const DIAGNOSTIC_REASONS = ["package_not_approved", "ambiguous_version", "attribution"] as const;
const REASONS = [...LEGACY_REASONS, ...MALFORMED_REASONS, ...DIAGNOSTIC_REASONS] as const;
type LegacySuppressionReason = (typeof LEGACY_REASONS)[number];
type MalformedSuppressionReason = (typeof MALFORMED_REASONS)[number];
type SuppressionReason = (typeof REASONS)[number];
type SuppressionReasons = Readonly<
  Record<LegacySuppressionReason, number> &
    Partial<Record<MalformedSuppressionReason | (typeof DIAGNOSTIC_REASONS)[number], number>>
>;
type Citation = Readonly<{
  finding_id: string;
  candidate_id: string;
  group_id: string;
  digest: string;
  receipt_digest: string;
  claims: readonly Readonly<{ claim_id: string; evidence_id: string }>[];
}>;

export type DocumentationOutput = Readonly<{
  schema_version: 1;
  enabled: boolean;
  diagnostics?: Readonly<{
    inventory_complete: boolean;
    task_counts: TaskCounts;
    candidates: Readonly<{ repository_only: number; external: number; unknown: number }>;
    claims: number;
    assessments: Readonly<{ affirmative: number; negative: number; unknown: number; missing: number }>;
    /** HTTP counters are request counts: attempted/deduped/failures/omitted/unusable. */
    http: DocumentationInventoryResult["http"];
    qualified_findings: number;
    suppressed_candidates: number;
    suppression_reasons: SuppressionReasons;
  }>;
  citations: readonly Citation[];
  evidence: readonly DocumentationEvidence[];
  omitted: Readonly<{ citations: number; evidence: number }>;
}>;

export type DocumentationOutputScope = Readonly<{
  inventory: DocumentationInventoryResult;
  qualification: DocumentationQualification;
  findings: readonly Finding[];
}>;

export type DocumentationOutputInput = Readonly<{
  enabled: boolean;
  inventory?: DocumentationInventoryResult;
  qualification?: DocumentationQualification;
  findings: readonly Finding[];
  scopes?: readonly DocumentationOutputScope[];
}>;
type Bundle = Readonly<{ citation: Citation; evidence: readonly DocumentationEvidence[] }>;

/** Validates the bounded public DTO before it crosses the output/state boundary. */
export function validateDocumentationOutput(value: unknown): asserts value is DocumentationOutput {
  const fail = (): never => {
    throw new Error("invalid documentation output");
  };
  const record = (item: unknown): Record<string, unknown> | undefined =>
    item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
  const exact = (item: unknown, keys: readonly string[]): Record<string, unknown> => {
    const output = record(item);
    if (!output || Object.keys(output).length !== keys.length || keys.some((key) => !(key in output))) fail();
    if (!output) fail();
    return output as Record<string, unknown>;
  };
  const count = (item: unknown) => isSafeNonNegativeInteger(item) || fail();
  const text = (item: unknown) =>
    (typeof item === "string" && item.length > 0 && item.length <= MAX_ID_CHARS) || fail();
  const taskCounts = (item: unknown) => {
    const counts = exact(item, ["planned", "completed", "successful", "failed"]);
    for (const key of Object.keys(counts)) count(counts[key]);
    if (
      (counts.successful as number) + (counts.failed as number) > (counts.completed as number) ||
      (counts.completed as number) > (counts.planned as number)
    )
      fail();
  };
  const output = exact(
    value,
    ["schema_version", "enabled", "diagnostics", "citations", "evidence", "omitted"].filter((key) =>
      record(value)?.diagnostics === undefined ? key !== "diagnostics" : true,
    ),
  );
  if (
    output.schema_version !== 1 ||
    typeof output.enabled !== "boolean" ||
    !Array.isArray(output.citations) ||
    !Array.isArray(output.evidence)
  )
    fail();
  const omitted = exact(output.omitted, ["citations", "evidence"]);
  count(omitted.citations);
  count(omitted.evidence);
  if (output.diagnostics !== undefined) {
    const diagnostics = exact(output.diagnostics, [
      "inventory_complete",
      "task_counts",
      "candidates",
      "claims",
      "assessments",
      "http",
      "qualified_findings",
      "suppressed_candidates",
      "suppression_reasons",
    ]);
    if (typeof diagnostics.inventory_complete !== "boolean") fail();
    taskCounts(diagnostics.task_counts);
    for (const [item, keys] of [
      [diagnostics.candidates, ["repository_only", "external", "unknown"]],
      [diagnostics.assessments, ["affirmative", "negative", "unknown", "missing"]],
      [diagnostics.http, ["attempted", "deduped", "failures", "omitted", "unusable"]],
    ] as const)
      for (const key of Object.keys(exact(item, keys))) count(exact(item, keys)[key]);
    const reasons = record(diagnostics.suppression_reasons) ?? {};
    if (
      LEGACY_REASONS.some((key) => !Object.hasOwn(reasons, key)) ||
      Object.keys(reasons).some((key) => !(REASONS as readonly string[]).includes(key))
    )
      fail();
    for (const key of Object.keys(reasons)) count(reasons[key]);
    count(diagnostics.claims);
    count(diagnostics.qualified_findings);
    count(diagnostics.suppressed_candidates);
  }
  const evidence = new Set<string>();
  for (const item of output.evidence as unknown[]) {
    const entry = exact(item, [
      "evidence_id",
      "source_id",
      "library_id",
      "version",
      "excerpt",
      "content_sha256",
      "retrieved_at",
    ]);
    for (const key of ["evidence_id", "source_id", "library_id", "version", "content_sha256", "retrieved_at"])
      text(entry[key]);
    if (
      typeof entry.excerpt !== "string" ||
      Buffer.byteLength(entry.excerpt, "utf8") > MAX_EXCERPT_BYTES ||
      !Number.isFinite(Date.parse(entry.retrieved_at as string)) ||
      evidence.has(entry.evidence_id as string)
    )
      fail();
    evidence.add(entry.evidence_id as string);
  }
  const referenced = new Set<string>();
  const citations = new Set<string>();
  for (const item of output.citations as unknown[]) {
    const citation = exact(item, [
      "finding_id",
      "candidate_id",
      "group_id",
      "digest",
      "receipt_digest",
      "claims",
    ]);
    for (const key of ["finding_id", "candidate_id", "group_id", "digest", "receipt_digest"])
      text(citation[key]);
    if (!Array.isArray(citation.claims) || citations.has(citation.candidate_id as string)) fail();
    citations.add(citation.candidate_id as string);
    const claims = new Set<string>();
    for (const item of citation.claims as unknown[]) {
      const claim = exact(item, ["claim_id", "evidence_id"]);
      text(claim.claim_id);
      text(claim.evidence_id);
      if (!evidence.has(claim.evidence_id as string) || claims.has(claim.claim_id as string)) fail();
      claims.add(claim.claim_id as string);
      referenced.add(claim.evidence_id as string);
    }
    if (!claims.size) fail();
  }
  if (
    referenced.size !== evidence.size ||
    [...evidence].some((id) => !referenced.has(id)) ||
    Buffer.byteLength(JSON.stringify(value), "utf8") > DOCUMENTATION_OUTPUT_MAX_BYTES
  )
    fail();
}

export function isDocumentationOutput(value: unknown): value is DocumentationOutput {
  try {
    validateDocumentationOutput(value);
    return true;
  } catch {
    return false;
  }
}

/** Projects safe sidecars; content_sha256 hashes framed retained excerpt bytes. */
export function documentationOutput(input: DocumentationOutputInput): DocumentationOutput {
  const empty = (): DocumentationOutput => ({
    schema_version: 1,
    enabled: input.enabled,
    citations: [],
    evidence: [],
    omitted: { citations: 0, evidence: 0 },
  });
  const scopes =
    input.scopes ??
    (input.inventory && input.qualification
      ? [{ inventory: input.inventory, qualification: input.qualification, findings: input.findings }]
      : []);
  if (!scopes.length) return empty();
  const projected = scopes.map((scope) => projectScope(scope));
  const diagnostics = combineDiagnostics(projected.map((scope) => scope.diagnostics));
  const evidence = new Map<string, DocumentationEvidence>();
  let omittedCitations = 0;
  let omittedEvidence = 0;
  for (const scope of projected) {
    for (const item of scope.evidence) {
      const prior = evidence.get(item.evidence_id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(item))
        return { ...empty(), diagnostics: failedDiagnostics(diagnostics) };
      evidence.set(item.evidence_id, item);
    }
    omittedCitations += scope.omitted.citations;
    omittedEvidence += scope.omitted.evidence;
  }
  const bundles = projected
    .flatMap((scope) => scope.bundles)
    .sort((left, right) => citationKey(left.citation).localeCompare(citationKey(right.citation)));
  const citations = bundles.map((bundle) => bundle.citation);
  const output = (): DocumentationOutput => {
    const retainedEvidence = evidenceFor(citations, evidence).sort(byEvidence);
    return {
      ...empty(),
      diagnostics,
      citations,
      evidence: retainedEvidence,
      omitted: {
        citations: omittedCitations + bundles.length - citations.length,
        evidence: omittedEvidence + evidence.size - retainedEvidence.length,
      },
    };
  };
  let result = output();
  while (
    Buffer.byteLength(JSON.stringify(result), "utf8") > DOCUMENTATION_OUTPUT_MAX_BYTES &&
    citations.length
  ) {
    citations.pop();
    result = output();
  }
  return result;
}

function projectScope(scope: DocumentationOutputScope) {
  const bundles = bundlesFor(scope.inventory, scope.qualification, scope.findings);
  const evidence = new Map<string, DocumentationEvidence>();
  for (const bundle of bundles)
    for (const item of bundle.evidence) {
      const prior = evidence.get(item.evidence_id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(item)) {
        return {
          diagnostics: failedDiagnostics(diagnostic(scope.inventory, scope.qualification)),
          evidence: [],
          bundles: [],
          omitted: { citations: 0, evidence: 0 },
        };
      }
      evidence.set(item.evidence_id, item);
    }
  return {
    diagnostics: diagnostic(scope.inventory, scope.qualification),
    evidence: [...evidence.values()],
    bundles,
    omitted: { citations: 0, evidence: 0 },
  };
}

function evidenceFor(citations: readonly Citation[], evidence: ReadonlyMap<string, DocumentationEvidence>) {
  const ids = new Set(citations.flatMap((citation) => citation.claims.map((claim) => claim.evidence_id)));
  return [...ids].flatMap((id) => {
    const item = evidence.get(id);
    return item ? [item] : [];
  });
}

function combineDiagnostics(items: readonly ReturnType<typeof diagnostic>[]) {
  const zero = { repository_only: 0, external: 0, unknown: 0 };
  const assessments = { affirmative: 0, negative: 0, unknown: 0, missing: 0 };
  const http = { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 };
  const task_counts = { planned: 0, completed: 0, successful: 0, failed: 0 };
  const suppression_reasons = Object.fromEntries(REASONS.map((reason) => [reason, 0])) as Record<
    SuppressionReason,
    number
  >;
  let inventory_complete = true;
  let claims = 0;
  let qualified_findings = 0;
  let suppressed_candidates = 0;
  for (const item of items) {
    inventory_complete &&= item.inventory_complete;
    for (const key of Object.keys(zero) as Array<keyof typeof zero>) zero[key] += item.candidates[key];
    for (const key of Object.keys(assessments) as Array<keyof typeof assessments>)
      assessments[key] += item.assessments[key];
    for (const key of Object.keys(http) as Array<keyof typeof http>) http[key] += item.http[key];
    for (const key of Object.keys(task_counts) as Array<keyof typeof task_counts>)
      task_counts[key] += item.task_counts[key];
    for (const reason of REASONS) suppression_reasons[reason] += item.suppression_reasons[reason];
    claims += item.claims;
    qualified_findings += item.qualified_findings;
    suppressed_candidates += item.suppressed_candidates;
  }
  return {
    inventory_complete,
    task_counts,
    candidates: zero,
    claims,
    assessments,
    http,
    qualified_findings,
    suppressed_candidates,
    suppression_reasons,
  };
}

function failedDiagnostics(diagnostics: ReturnType<typeof combineDiagnostics>) {
  return {
    ...diagnostics,
    inventory_complete: false,
    suppressed_candidates: diagnostics.suppressed_candidates + 1,
    suppression_reasons: {
      ...diagnostics.suppression_reasons,
      failed: diagnostics.suppression_reasons.failed + 1,
    },
  };
}

function diagnostic(inventory: DocumentationInventoryResult, qualification: DocumentationQualification) {
  const candidates = { repository_only: 0, external: 0, unknown: 0 };
  for (const candidate of inventory.candidates) candidates[candidate.kind]++;
  const known = new Map<string, DocumentationAssessment>();
  const assessments = { affirmative: 0, negative: 0, unknown: 0, missing: 0 };
  for (const item of inventory.assessments)
    if (!known.has(item.claim_id)) {
      known.set(item.claim_id, item);
      assessments[item.disposition]++;
    }
  assessments.missing = inventory.claims.filter((claim) => !known.has(claim.claim_id)).length;
  const suppression_reasons = Object.fromEntries(REASONS.map((reason) => [reason, 0])) as Record<
    SuppressionReason,
    number
  >;
  const candidateReasons = new Set<SuppressionReason>();
  for (const { reason } of qualification.suppressed) {
    const code = documentationSuppressionReasonCode(reason);
    candidateReasons.add(code);
    suppression_reasons[code]++;
  }
  for (const reason of inventory.suppression_reasons) {
    const code = documentationSuppressionReasonCode(reason);
    if (!candidateReasons.has(code)) suppression_reasons[code]++;
  }
  return {
    inventory_complete: inventory.complete,
    task_counts: { ...inventory.task_counts },
    candidates,
    claims: inventory.claims.length,
    assessments,
    http: { ...inventory.http },
    qualified_findings: qualification.findings.length,
    suppressed_candidates: qualification.suppressed.length,
    suppression_reasons,
  };
}

function bundlesFor(
  inventory: DocumentationInventoryResult,
  qualification: DocumentationQualification,
  findings: readonly Finding[],
): Bundle[] {
  const selected = unique(findings.map((finding) => finding.id));
  const qualified = unique(qualification.findings.map((finding) => finding.id));
  const candidates = uniqueRecords(inventory.candidates, (item) => item.candidate_id);
  const claims = uniqueRecords(inventory.claims, (item) => item.claim_id);
  const evidence = uniqueRecords(inventory.evidence, (item) => item.evidence_id);
  const assessments = uniqueRecords(inventory.assessments, (item) => item.claim_id);
  const links = new Set(inventory.links.map((item) => item.claim_id + SEP + item.evidence_id));
  if (
    !candidates ||
    !claims ||
    !evidence ||
    !assessments ||
    inventory.links.some((item) => !claims.has(item.claim_id) || !evidence.has(item.evidence_id))
  )
    return [];
  const conflicts = new Set(inventory.conflicting_evidence_ids);
  const bundles: Bundle[] = [];
  for (const sidecar of qualification.sidecars) {
    const candidate = candidates.get(sidecar.candidate_id);
    if (
      candidate?.kind !== "external" ||
      !selected.has(candidate.finding.id) ||
      !qualified.has(candidate.finding.id)
    )
      continue;
    const bundle = validBundle(candidate, sidecar, claims, assessments, evidence, links, conflicts);
    if (bundle) bundles.push(bundle);
  }
  return bundles.sort((left, right) => citationKey(left.citation).localeCompare(citationKey(right.citation)));
}

function validBundle(
  candidate: DocumentationCandidateRecord,
  sidecar: DocumentationPublicationSidecar,
  claims: Map<string, DocumentationInventoryResult["claims"][number]>,
  assessments: Map<string, DocumentationAssessment>,
  evidence: Map<string, DocumentationEvidence>,
  links: Set<string>,
  conflicts: Set<string>,
): Bundle | undefined {
  if (
    !safe(candidate.candidate_id) ||
    !safe(candidate.group_id) ||
    !safe(candidate.digest) ||
    !candidate.receipt_digest ||
    !safe(candidate.receipt_digest) ||
    candidate.digest !== documentationCandidateDigest(candidate.finding) ||
    candidate.receipt_digest !== documentationReceiptDigest(candidate.finding) ||
    sidecar.digest !== candidate.digest ||
    sidecar.receipt_digest !== candidate.receipt_digest ||
    sidecar.claims.length !== candidate.claims.length
  )
    return undefined;
  const pairs: Array<{ claim_id: string; evidence_id: string }> = [];
  const referenced: DocumentationEvidence[] = [];
  const sidecarAssessments = uniqueRecords(sidecar.assessments, (item) => item.claim_id);
  if (!sidecarAssessments) return undefined;
  for (const claim of candidate.claims) {
    const stored = claims.get(claim.claim_id);
    const assessment = sidecarAssessments.get(claim.claim_id);
    if (
      !stored ||
      stored.candidate_id !== candidate.candidate_id ||
      assessment?.disposition !== "affirmative" ||
      assessments.get(claim.claim_id) !== assessment ||
      assessment.candidate_id !== candidate.candidate_id ||
      assessment.digest !== candidate.receipt_digest ||
      !safe(claim.claim_id) ||
      !safe(assessment.evidence_id) ||
      conflicts.has(assessment.evidence_id)
    )
      return undefined;
    const item = evidence.get(assessment.evidence_id);
    if (
      !item ||
      item.excerpt !== assessment.excerpt ||
      !links.has(claim.claim_id + SEP + item.evidence_id) ||
      !safeEvidence(item)
    )
      return undefined;
    pairs.push({ claim_id: claim.claim_id, evidence_id: item.evidence_id });
    referenced.push(item);
  }
  if (!pairs.length) return undefined;
  return {
    citation: {
      finding_id: candidate.finding.id,
      candidate_id: candidate.candidate_id,
      group_id: candidate.group_id,
      digest: candidate.digest,
      receipt_digest: candidate.receipt_digest,
      claims: pairs.sort(byClaim),
    },
    evidence: referenced.sort(byEvidence),
  };
}

function unique(ids: readonly string[]) {
  const seen = new Set<string>();
  for (const id of ids) {
    if (!safe(id) || seen.has(id)) return new Set<string>();
    seen.add(id);
  }
  return seen;
}
function uniqueRecords<T>(items: readonly T[], key: (item: T) => string): Map<string, T> | undefined {
  const output = new Map<string, T>();
  for (const item of items) {
    const id = key(item);
    if (!safe(id) || output.has(id)) return undefined;
    output.set(id, item);
  }
  return output;
}
function safe(value: unknown) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS;
}
function safeEvidence(item: DocumentationEvidence) {
  return (
    safe(item.evidence_id) &&
    safe(item.source_id) &&
    safe(item.library_id) &&
    safe(item.version) &&
    typeof item.excerpt === "string" &&
    Buffer.byteLength(item.excerpt, "utf8") <= MAX_EXCERPT_BYTES &&
    safe(item.content_sha256) &&
    typeof item.retrieved_at === "string" &&
    item.retrieved_at.length <= 64 &&
    Number.isFinite(Date.parse(item.retrieved_at))
  );
}
function byEvidence(left: DocumentationEvidence, right: DocumentationEvidence) {
  return left.evidence_id.localeCompare(right.evidence_id);
}
function byClaim(left: { claim_id: string }, right: { claim_id: string }) {
  return left.claim_id.localeCompare(right.claim_id);
}
function citationKey(citation: Citation) {
  return citation.finding_id + SEP + citation.candidate_id;
}
export function documentationSuppressionReasonCode(reason: string): SuppressionReason {
  const value = reason.toLowerCase();
  if (value === "package not approved") return "package_not_approved";
  if (value === "package version ambiguous" || value === "package version unresolved")
    return "ambiguous_version";
  if (
    [
      "missing raw contributor observation",
      "missing task attribution",
      "ambiguous canonical attribution",
      "documentation occurrence changed",
    ].includes(value)
  )
    return "attribution";
  if (value === "invalid inventory candidate schema") return "invalid_candidate_schema";
  if (value === "invalid inventory claim schema") return "invalid_claim_schema";
  if (value === "repository-only candidate has claims") return "repository_only_claims";
  if (value.includes("inventory malformed invalid_json")) return "malformed_invalid_json";
  if (value.includes("inventory malformed not_array_or_length")) return "malformed_not_array_or_length";
  if (value.includes("inventory malformed candidate_ids")) return "malformed_candidate_ids";
  if (value.includes("duplicate") || value.includes("conflict")) return "duplicate";
  if (value.includes("overflow") || value.includes("oversized")) return "overflow";
  if (value.includes("missing") && value.includes("assessment")) return "missing_assessment";
  if (value.includes("evidence")) return "missing_evidence";
  if (value.includes("incomplete")) return "incomplete";
  if (value.includes("unknown")) return "unknown";
  if (value.includes("disabled")) return "disabled";
  if (value.includes("unresolved")) return "unresolved";
  if (value.includes("capped")) return "capped";
  if (value.includes("failed")) return "failed";
  if (value.includes("aborted")) return "aborted";
  return "other";
}
