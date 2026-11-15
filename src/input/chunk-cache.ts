import { randomUUID } from "node:crypto";
import type { DocumentationCandidateRecord } from "../stages/documentation.ts";
import {
  documentationCandidateDigest,
  documentationReceiptDigest,
  inventoryGroupId,
} from "../stages/documentation.ts";
import type { DiffHunk, Finding, FindingKind, FindingSource, Severity, Verdict } from "../types.ts";
import type { ReviewChunk } from "./chunk.ts";
import {
  type ChunkDocumentation,
  type DocumentationProjection,
  canonicalDocumentationCitation,
} from "./docs-drift.ts";
import { framedDigest } from "./pack.ts";

export const CHUNK_CACHE_FORMAT_VERSION = 2;
const MAX_STRING = 100_000;
const MAX_SAMPLES = 10_000;
const HASH = /^[a-f0-9]{64}$/;
const SOURCES: readonly FindingSource[] = [
  "static",
  "risk",
  "correctness",
  "guidelines",
  "security",
  "maintainability",
];
const KINDS: readonly FindingKind[] = ["bug", "rule-violation", "test-gap", "security", "lint"];
const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];
const VERDICTS: readonly Verdict[] = ["real", "false", "unsure", "n/a"];

export type CachedFinding = Omit<Finding, "id" | "line" | "end_line" | "seen_in">;
export interface CachedAnchor {
  file: string;
  hunk_hash: string;
  hunk_start?: number;
  line_offset: number;
  end_line_offset?: number;
}
export interface CachedDisposition {
  source: "memo" | "runner";
  verdict: "real" | "false" | "unsure";
  reason: string;
}
export interface CachedCandidate {
  canonical_finding_id?: string;
  finding: CachedFinding;
  anchor: CachedAnchor;
  samples: number[];
  disposition: CachedDisposition;
  retained: boolean;
  contributors?: string[];
}
export type CachedDocumentationCandidate = Pick<
  DocumentationCandidateRecord,
  | "candidate_id"
  | "group_id"
  | "digest"
  | "receipt_digest"
  | "canonical_finding_id"
  | "occurrences"
  | "kind"
  | "complete"
>;
export interface CachedDocumentation {
  policy_digest: string;
  inventory_prompt_digest: string;
  candidates: CachedDocumentationCandidate[];
  task_ids?: string[];
  zero_candidates: boolean;
}
export interface DocumentationClaimBinding {
  task_id: string;
  claim_ids: string[];
}
export interface DocumentationCacheBinding {
  selector_version: string;
  base_sha: string;
  digest: string;
  claims: DocumentationClaimBinding[];
}
export interface CachedGroupV2 {
  version: typeof CHUNK_CACHE_FORMAT_VERSION;
  sample_count: number;
  candidates: CachedCandidate[];
  documentation: CachedDocumentation;
  documentation_binding?: DocumentationCacheBinding;
}
export interface CachedGroupV1 {
  version: 1;
  sample_count: number;
  candidates: CachedCandidate[];
  documentation?: CachedDocumentation;
  documentation_binding?: DocumentationCacheBinding;
}
export type CachedGroup = CachedGroupV2 | CachedGroupV1;
export interface ChunkCacheKeyComponents {
  repo: string;
  profile: string;
  reviewer: string;
  model: string;
  variant?: string;
  rules_hash: string;
  learnings_hash: string;
  agents_hash: string;
  task_kind: "ordinary";
  chunk_semantic_id: string;
  representation_policy: string;
  sample_count: number;
  task_ids: string[];
  hunk_hashes: string[];
  chunk_files: string[];
  policy_parts: Record<string, string>;
  policy_extras: Record<string, string>;
}
export interface ChunkCacheKeyInput {
  repo: string;
  profile: string;
  reviewer: string;
  model: string;
  variant?: string;
  sample_count: number;
  rules_hash: string;
  learnings_hash: string;
  agents_hash: string;
  policy_hash: string;
  custom_agent_identity?: string;
  custom_agents_hash?: string;
  task_kind?: "ordinary";
  chunk_semantic_id?: string;
  representation_policy?: string;
  task_ids?: readonly string[];
  hunks: readonly DiffHunk[];
  files?: readonly string[];
  documentation_binding?: DocumentationCacheBinding;
  policy_extras?: Record<string, string>;
}
export function chunkCacheKeyComponents(
  input: ChunkCacheKeyInput,
  policy_parts: Record<string, string>,
): ChunkCacheKeyComponents {
  return {
    repo: input.repo,
    profile: input.profile,
    reviewer: input.reviewer,
    model: input.model,
    ...(input.variant ? { variant: input.variant } : {}),
    rules_hash: input.rules_hash,
    learnings_hash: input.learnings_hash,
    agents_hash: input.agents_hash,
    task_kind: input.task_kind ?? "ordinary",
    chunk_semantic_id: input.chunk_semantic_id ?? "legacy",
    representation_policy: input.representation_policy ?? "legacy",
    sample_count: input.sample_count,
    task_ids: [...(input.task_ids ?? [])].sort(bytewiseTaskId),
    hunk_hashes: input.hunks.map((hunk) => hunkContentHash(hunk.file, hunk)).sort(),
    chunk_files: [...new Set(input.files ?? input.hunks.map((hunk) => hunk.file))].sort(),
    policy_parts,
    policy_extras: input.policy_extras ?? {},
  };
}

export function keyComponentsBucket(value: ChunkCacheKeyComponents): string {
  return JSON.stringify([value.profile, value.reviewer, value.model, value.variant ?? "", value.chunk_files]);
}
export interface RebasedCachedCandidate extends Omit<CachedCandidate, "finding" | "anchor"> {
  finding: Finding;
  anchor: CachedAnchor;
}
export interface RebasedCachedGroup {
  sample_count: number;
  candidates: RebasedCachedCandidate[];
  documentation: CachedDocumentation;
  documentation_binding?: DocumentationCacheBinding;
}

export function hunkContentHash(file: string, hunk: Pick<DiffHunk, "text">): string {
  return framedDigest("chunk-hunk", [bytes(repoPath(file)), bytes(normalizeHunk(hunk.text))]);
}

export function documentationCacheBinding(
  documentation: DocumentationProjection | undefined,
  taskIds: readonly string[],
  reviewer: string,
): DocumentationCacheBinding | undefined {
  if (reviewer !== "guidelines" || !documentation?.claims.length) return;
  return {
    selector_version: documentation.selector_version,
    base_sha: documentation.base_sha,
    digest: documentation.digest,
    claims: taskIds.map((task_id) => ({
      task_id,
      claim_ids: documentation.claims.map((claim) => claim.id),
    })),
  };
}

export function chunkCacheKey(input: ChunkCacheKeyInput): string {
  const strings = [
    input.repo,
    input.profile,
    input.reviewer,
    input.model,
    input.variant ?? "legacy",
    input.rules_hash,
    input.learnings_hash,
    input.agents_hash,
    input.policy_hash,
    input.task_kind ?? "legacy",
    input.chunk_semantic_id ?? "legacy",
    input.representation_policy ?? "legacy",
    ...(input.custom_agent_identity === undefined ? [] : [input.custom_agent_identity]),
    ...(input.custom_agents_hash === undefined ? [] : [input.custom_agents_hash]),
  ];
  const taskIds = [
    ...(input.task_ids ??
      Array.from({ length: input.sample_count }, (_item, index) =>
        framedDigest("legacy-cache-task", [bytes(String(index))]),
      )),
  ].sort(bytewiseTaskId);
  if (
    !strings.every(validString) ||
    !sampleCountValid(input.sample_count) ||
    input.hunks.length === 0 ||
    taskIds.some((id, index) => !/^[a-f0-9]{64}$/.test(id) || taskIds.indexOf(id) !== index)
  )
    throw new Error("invalid chunk cache key input");
  const documentation = input.documentation_binding;
  const bindings = documentation ? parseDocumentationBinding(documentation, taskIds) : undefined;
  if (documentation && (!bindings || input.reviewer !== "guidelines"))
    throw new Error("invalid chunk cache key input");
  const hashes = input.hunks.map((hunk) => hunkContentHash(hunk.file, hunk)).sort();
  return framedDigest("chunk-cache-key", [
    bytes(String(CHUNK_CACHE_FORMAT_VERSION)),
    ...strings.map(bytes),
    bytes(String(input.sample_count)),
    ...taskIds.map(bytes),
    ...hashes.map(bytes),
    ...(bindings
      ? [
          bytes(bindings.selector_version),
          bytes(bindings.base_sha),
          bytes(bindings.digest),
          ...bindings.claims.flatMap((claim) => [bytes(claim.task_id), ...claim.claim_ids.map(bytes)]),
        ]
      : []),
  ]);
}

export function parseCachedGroup(value: unknown): CachedGroupV2 | null {
  if (
    !record(value, ["version", "sample_count", "candidates", "documentation", "documentation_binding"]) ||
    value.version !== CHUNK_CACHE_FORMAT_VERSION
  )
    return null;
  const sampleCount = value.sample_count;
  if (!sampleCountValid(sampleCount) || !denseArray(value.candidates)) return null;
  const candidates: CachedCandidate[] = [];
  for (let index = 0; index < value.candidates.length; index += 1) {
    const candidate = parseCandidate(value.candidates[index], sampleCount);
    if (!candidate) return null;
    candidates.push(candidate);
  }
  const documentation = parseDocumentation(value.documentation);
  if (!documentation) return null;
  const documentation_binding = parseDocumentationBinding(
    value.documentation_binding,
    documentation.task_ids ?? [],
  );
  if (value.documentation_binding !== undefined && !documentation_binding) return null;
  const parsed: CachedGroupV2 = {
    version: CHUNK_CACHE_FORMAT_VERSION,
    sample_count: sampleCount,
    candidates,
    documentation,
    ...(documentation_binding ? { documentation_binding } : {}),
  };
  return validateCachedGroupCorrespondence(parsed, documentation.task_ids ?? []) ? parsed : null;
}

export type AnchorFindingResult =
  | { anchor: CachedAnchor }
  | { failure: "anchor:outside-hunks" | "anchor:ambiguous-hunk" };

export function anchorFindingResult(finding: Finding, chunk: ReviewChunk): AnchorFindingResult {
  if (!validFinding(finding) || !positiveCoordinate(finding.line) || !validHunks(chunk.hunks))
    return { failure: "anchor:outside-hunks" };
  const end = finding.end_line ?? finding.line;
  if (!positiveCoordinate(end) || end < finding.line) return { failure: "anchor:outside-hunks" };
  const matches = chunk.hunks.filter(
    (hunk) =>
      hunkEnd(hunk) !== undefined &&
      repoPath(hunk.file) === repoPath(finding.file) &&
      inside(hunk, finding.line, end),
  );
  if (matches.length !== 1)
    return { failure: matches.length > 1 ? "anchor:ambiguous-hunk" : "anchor:outside-hunks" };
  const hunk = matches[0];
  if (!hunk) return { failure: "anchor:outside-hunks" };
  const hash = hunkContentHash(hunk.file, hunk);
  if (
    chunk.hunks.filter(
      (item) =>
        hunkEnd(item) !== undefined &&
        repoPath(item.file) === repoPath(hunk.file) &&
        hunkContentHash(item.file, item) === hash,
    ).length !== 1
  )
    return { failure: "anchor:ambiguous-hunk" };
  const line_offset = finding.line - hunk.new_start;
  const end_line_offset = end - hunk.new_start;
  if (!coordinate(line_offset) || !coordinate(end_line_offset)) return { failure: "anchor:outside-hunks" };
  return {
    anchor: {
      file: repoPath(finding.file),
      hunk_hash: hash,
      hunk_start: hunk.new_start,
      line_offset,
      ...(finding.end_line === undefined ? {} : { end_line_offset }),
    },
  };
}

export function anchorFinding(finding: Finding, chunk: ReviewChunk): CachedAnchor | null {
  const result = anchorFindingResult(finding, chunk);
  return "anchor" in result ? result.anchor : null;
}

export function rebaseCachedGroup(group: CachedGroup, chunk: ReviewChunk): RebasedCachedGroup | null {
  const parsed = parseCachedGroup(group);
  if (!parsed || !validHunks(chunk.hunks)) return null;
  const candidates: RebasedCachedCandidate[] = [];
  for (const candidate of parsed.candidates) {
    if (chunk.hunks.some((hunk) => hunk.new_lines === 0 && repoPath(hunk.file) === candidate.anchor.file))
      return null;
    const matches = chunk.hunks.filter(
      (hunk) =>
        hunkEnd(hunk) !== undefined &&
        repoPath(hunk.file) === candidate.anchor.file &&
        hunkContentHash(hunk.file, hunk) === candidate.anchor.hunk_hash,
    );
    const hunk = matches.length === 1 ? matches[0] : undefined;
    const hunkEndLine = hunk ? hunkEnd(hunk) : undefined;
    const endOffset = candidate.anchor.end_line_offset ?? candidate.anchor.line_offset;
    if (!hunk || hunkEndLine === undefined) return null;
    const line = hunk.new_start + candidate.anchor.line_offset;
    const end_line = hunk.new_start + endOffset;
    if (
      !positiveCoordinate(line) ||
      !positiveCoordinate(end_line) ||
      end_line < line ||
      line > hunkEndLine ||
      end_line > hunkEndLine
    )
      return null;
    const id = randomUUID();
    candidates.push({
      ...candidate,
      canonical_finding_id: id,
      anchor: { ...candidate.anchor },
      finding: {
        ...candidate.finding,
        id,
        file: hunk.file,
        line,
        ...(candidate.anchor.end_line_offset === undefined ? {} : { end_line }),
        seen_in: { count: candidate.samples.length, total: parsed.sample_count },
      },
    });
  }
  const storedDocumentation = parsed.documentation;
  if (!storedDocumentation) return null;
  const byCanonical = new Map(
    parsed.candidates.map((candidate, index) => [candidate.canonical_finding_id, candidates[index]?.finding]),
  );
  const documentation = storedDocumentation.candidates.map((candidate) => {
    const finding = byCanonical.get(candidate.canonical_finding_id);
    if (!finding) return null;
    return {
      ...candidate,
      candidate_id: randomUUID(),
      canonical_finding_id: finding.id,
      occurrences: candidate.occurrences.map((occurrence) => ({
        ...occurrence,
        finding: { ...occurrence.finding },
      })),
    };
  });
  const rebasedDocumentation = documentation.filter(
    (candidate): candidate is NonNullable<typeof candidate> => candidate !== null,
  );
  if (rebasedDocumentation.length !== documentation.length) return null;
  return {
    sample_count: parsed.sample_count,
    candidates,
    documentation: { ...storedDocumentation, candidates: rebasedDocumentation },
    ...(parsed.documentation_binding ? { documentation_binding: parsed.documentation_binding } : {}),
  };
}

function parseCandidate(value: unknown, sampleCount: number): CachedCandidate | null {
  if (
    !record(value, [
      "canonical_finding_id",
      "finding",
      "anchor",
      "samples",
      "disposition",
      "retained",
      "contributors",
    ])
  )
    return null;
  const finding = parseFinding(value.finding);
  const anchor = parseAnchor(value.anchor, finding?.file);
  const disposition = parseDisposition(value.disposition);
  if (
    !validString(value.canonical_finding_id) ||
    !finding ||
    !anchor ||
    !disposition ||
    typeof value.retained !== "boolean" ||
    !denseStrings(value.contributors) ||
    !samples(value.samples, sampleCount) ||
    !consistentCandidate(finding, disposition, value.retained)
  )
    return null;
  return {
    canonical_finding_id: value.canonical_finding_id,
    finding,
    anchor,
    samples: value.samples,
    disposition,
    retained: value.retained,
    contributors: value.contributors,
  };
}

function parseDocumentation(value: unknown): CachedDocumentation | null {
  if (
    !record(value, ["policy_digest", "inventory_prompt_digest", "task_ids", "candidates", "zero_candidates"])
  )
    return null;
  if (
    !validDigest(value.policy_digest) ||
    !validDigest(value.inventory_prompt_digest) ||
    !denseStrings(value.task_ids) ||
    !denseArray(value.candidates) ||
    typeof value.zero_candidates !== "boolean" ||
    value.zero_candidates !== (value.candidates.length === 0)
  )
    return null;
  const candidates: CachedDocumentationCandidate[] = [];
  const groups = new Set<string>();
  for (const candidate of value.candidates) {
    if (
      !record(candidate, [
        "candidate_id",
        "group_id",
        "digest",
        "receipt_digest",
        "canonical_finding_id",
        "occurrences",
        "kind",
        "complete",
      ]) ||
      !validString(candidate.candidate_id) ||
      !validString(candidate.group_id) ||
      !validDigest(candidate.digest) ||
      !optionalDigest(candidate.receipt_digest) ||
      !validString(candidate.canonical_finding_id) ||
      candidate.kind !== "repository_only" ||
      candidate.complete !== true ||
      !denseArray(candidate.occurrences) ||
      groups.has(candidate.group_id)
    )
      return null;
    const occurrences = candidate.occurrences as DocumentationCandidateRecord["occurrences"];
    if (
      !occurrences.length ||
      !occurrences.every(
        (occurrence) =>
          validString(occurrence?.task_id) &&
          validDocumentFinding(occurrence.finding) &&
          occurrence.raw_id === occurrence.finding.id &&
          inventoryGroupId(occurrence.finding) === candidate.group_id,
      )
    )
      return null;
    groups.add(candidate.group_id);
    candidates.push(candidate as CachedDocumentationCandidate);
  }
  return {
    policy_digest: value.policy_digest,
    inventory_prompt_digest: value.inventory_prompt_digest,
    task_ids: value.task_ids,
    candidates,
    zero_candidates: value.zero_candidates,
  };
}
function parseDocumentationBinding(
  value: unknown,
  taskIds: readonly string[],
): DocumentationCacheBinding | undefined {
  if (value === undefined) return;
  if (
    !record(value, ["selector_version", "base_sha", "digest", "claims"]) ||
    !validString(value.selector_version) ||
    !validString(value.base_sha) ||
    !validDigest(value.digest) ||
    !denseArray(value.claims) ||
    value.claims.length !== taskIds.length ||
    new Set(taskIds).size !== taskIds.length
  )
    return;
  const expected = [...taskIds].sort(bytewiseTaskId);
  const claims: DocumentationClaimBinding[] = [];
  for (const valueClaim of value.claims) {
    if (
      !record(valueClaim, ["task_id", "claim_ids"]) ||
      !validString(valueClaim.task_id) ||
      !denseStrings(valueClaim.claim_ids) ||
      !valueClaim.claim_ids.length ||
      !valueClaim.claim_ids.every((id) => /^docs:[a-f0-9]{64}$/.test(id))
    )
      return;
    claims.push({ task_id: valueClaim.task_id, claim_ids: valueClaim.claim_ids });
  }
  claims.sort((left, right) => bytewiseTaskId(left.task_id, right.task_id));
  if (claims.some((claim, index) => claim.task_id !== expected[index])) return;
  return {
    selector_version: value.selector_version,
    base_sha: value.base_sha,
    digest: value.digest,
    claims,
  };
}

export function validateCachedGroupCorrespondence(
  group: CachedGroupV2,
  taskIds: readonly string[],
  currentDocumentation?: ChunkDocumentation,
): boolean {
  const documentation = group.documentation;
  if (
    !documentation?.task_ids ||
    group.sample_count !== taskIds.length ||
    new Set(taskIds).size !== taskIds.length ||
    documentation.task_ids.length !== taskIds.length ||
    documentation.task_ids.some((id, index) => id !== taskIds[index])
  )
    return false;
  if (documentation.zero_candidates)
    return group.candidates.length === 0 && documentation.candidates.length === 0;
  const cached = new Map(group.candidates.map((candidate) => [candidate.canonical_finding_id, candidate]));
  if (
    !cached.size ||
    cached.size !== group.candidates.length ||
    documentation.candidates.length !== cached.size
  )
    return false;
  const claimsByTask = new Map(
    group.documentation_binding?.claims.map((claim) => [claim.task_id, new Set(claim.claim_ids)]),
  );
  const matched = new Set<string>();
  const contributors = new Set<string>();
  for (const record of documentation.candidates) {
    const candidate = cached.get(record.canonical_finding_id);
    if (
      !candidate?.canonical_finding_id ||
      !candidate.contributors ||
      candidate.contributors.length !== candidate.samples.length ||
      matched.has(candidate.canonical_finding_id) ||
      record.digest !== documentationCandidateDigest(candidate.finding as Finding) ||
      record.receipt_digest !== documentationReceiptDigest(candidate.finding as Finding) ||
      record.occurrences.length !== candidate.contributors.length ||
      !validCanonicalDocumentationFinding(candidate.finding as Finding, currentDocumentation)
    )
      return false;
    const expected = new Set<string>();
    for (let index = 0; index < candidate.contributors.length; index += 1) {
      const key = [taskIds[candidate.samples[index] ?? -1] ?? "", candidate.contributors[index] ?? ""].join(
        "\u0000",
      );
      if (contributors.has(key)) return false;
      contributors.add(key);
      expected.add(key);
    }
    for (const occurrence of record.occurrences) {
      const key = [occurrence.task_id, occurrence.finding.id].join("\u0000");
      const ruleId = occurrence.finding.rule_id;
      const docs = ruleId?.startsWith("docs:") === true;
      if (
        !expected.delete(key) ||
        (docs &&
          (!candidate.finding.rule_id?.startsWith("docs:") ||
            ruleId !== candidate.finding.rule_id ||
            !validCanonicalDocumentationFinding(occurrence.finding, currentDocumentation))) ||
        (docs && (!ruleId || !claimsByTask.get(occurrence.task_id)?.has(ruleId)))
      )
        return false;
    }
    if (
      new Set(candidate.samples).size !== candidate.samples.length ||
      candidate.samples.length !==
        new Set(record.occurrences.map((occurrence) => taskIds.indexOf(occurrence.task_id))).size ||
      candidate.samples.some(
        (sample) => !record.occurrences.some((occurrence) => taskIds.indexOf(occurrence.task_id) === sample),
      ) ||
      expected.size
    )
      return false;
    matched.add(candidate.canonical_finding_id);
  }
  return matched.size === cached.size;
}

function validCanonicalDocumentationFinding(finding: Finding, documentation?: ChunkDocumentation): boolean {
  if (!finding.rule_id?.startsWith("docs:")) return true;
  if (!documentation) return true;
  const claim = documentation.projection.claims.find((item) => item.id === finding.rule_id);
  const prefix = "Documentation claim:\n";
  const firstBreak = finding.body.indexOf("\n", prefix.length);
  const fence = firstBreak < 0 ? "" : finding.body.slice(prefix.length, firstBreak);
  const marker = fence.slice(0, -4);
  const closing = ["\n", marker, "\n\n"].join("");
  const closingAt = firstBreak < 0 ? -1 : finding.body.indexOf(closing, firstBreak + 1);
  if (
    !claim ||
    !fence.endsWith("json") ||
    !marker ||
    !Array.from(marker).every((char) => char.codePointAt(0) === 96) ||
    closingAt < 0
  )
    return false;
  try {
    const citation = JSON.parse(finding.body.slice(firstBreak + 1, closingAt));
    const body = finding.body.slice(closingAt + closing.length);
    return (
      typeof citation.quote === "string" &&
      !!citation.quote &&
      citation.path === claim.path &&
      citation.start === claim.start &&
      citation.end === claim.end &&
      claim.text.includes(citation.quote) &&
      finding.body === [canonicalDocumentationCitation(claim, citation.quote), "\n\n", body].join("")
    );
  } catch {
    return false;
  }
}

function validDocumentFinding(value: unknown): value is Finding {
  return (
    !!value &&
    typeof value === "object" &&
    validString((value as Finding).id) &&
    validFinding(value as Finding) &&
    positiveCoordinate((value as Finding).line)
  );
}

function parseFinding(value: unknown): CachedFinding | null {
  if (
    !record(value, [
      "source",
      "kind",
      "severity",
      "file",
      "rule_id",
      "title",
      "body",
      "suggestion",
      "suggestion_base",
      "confidence",
      "fingerprint",
      "verdict",
      "verifier_reason",
      "custom_agent_name",
    ])
  )
    return null;
  const file = value.file;
  if (
    !SOURCES.includes(value.source as FindingSource) ||
    !KINDS.includes(value.kind as FindingKind) ||
    !SEVERITIES.includes(value.severity as Severity) ||
    !VERDICTS.includes(value.verdict as Verdict) ||
    !validString(file) ||
    !validString(value.title) ||
    !validString(value.body) ||
    typeof value.confidence !== "number" ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1 ||
    !optionalString(value.rule_id) ||
    (value.suggestion !== undefined &&
      (typeof value.suggestion !== "string" || value.suggestion.length > MAX_STRING)) ||
    (value.suggestion_base !== undefined &&
      (typeof value.suggestion_base !== "string" || value.suggestion_base.length > MAX_STRING)) ||
    !optionalString(value.fingerprint) ||
    !optionalString(value.verifier_reason) ||
    !optionalString(value.custom_agent_name)
  )
    return null;
  try {
    return { ...value, file: repoPath(file) } as CachedFinding;
  } catch {
    return null;
  }
}

function parseAnchor(value: unknown, file: string | undefined): CachedAnchor | null {
  if (!record(value, ["file", "hunk_hash", "hunk_start", "line_offset", "end_line_offset"]) || !file)
    return null;
  const anchorFile = value.file;
  if (!validString(anchorFile)) return null;
  try {
    if (
      repoPath(anchorFile) !== file ||
      typeof value.hunk_hash !== "string" ||
      !HASH.test(value.hunk_hash) ||
      !coordinate(value.line_offset) ||
      (value.hunk_start !== undefined && !positiveCoordinate(value.hunk_start)) ||
      (value.end_line_offset !== undefined &&
        (!coordinate(value.end_line_offset) || value.end_line_offset < value.line_offset))
    )
      return null;
    return {
      file: repoPath(anchorFile),
      hunk_hash: value.hunk_hash,
      line_offset: value.line_offset,
      ...(value.hunk_start === undefined ? {} : { hunk_start: value.hunk_start }),
      ...(value.end_line_offset === undefined ? {} : { end_line_offset: value.end_line_offset }),
    };
  } catch {
    return null;
  }
}

function parseDisposition(value: unknown): CachedDisposition | null {
  if (!record(value, ["source", "verdict", "reason"])) return null;
  return (value.source === "memo" || value.source === "runner") &&
    (value.verdict === "real" || value.verdict === "false" || value.verdict === "unsure") &&
    validString(value.reason)
    ? { source: value.source, verdict: value.verdict, reason: value.reason }
    : null;
}

function consistentCandidate(
  finding: CachedFinding,
  disposition: CachedDisposition,
  retained: boolean,
): boolean {
  if (finding.verdict !== disposition.verdict || finding.verifier_reason !== disposition.reason) return false;
  if (disposition.verdict === "false") return !retained;
  if (disposition.verdict === "real") return retained;
  return retained && finding.severity !== "medium";
}

function validFinding(finding: Finding): boolean {
  return parseFinding(withoutLocation(finding)) !== null;
}
function withoutLocation(finding: Finding): CachedFinding {
  const { id: _id, line: _line, end_line: _end, seen_in: _seen, ...stored } = finding;
  return stored;
}
function samples(value: unknown, count: number): value is number[] {
  if (!denseArray(value) || value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const sample = value[index];
    const previous = index === 0 ? undefined : value[index - 1];
    if (
      typeof sample !== "number" ||
      !Number.isInteger(sample) ||
      sample < 0 ||
      sample >= count ||
      (index > 0 && (typeof previous !== "number" || sample <= previous))
    )
      return false;
  }
  return true;
}
function validHunks(value: readonly DiffHunk[]): boolean {
  try {
    return (
      denseArray(value) &&
      value.every((hunk) => {
        repoPath(hunk.file);
        return hunk.new_lines === 0 ? coordinate(hunk.new_start) : hunkEnd(hunk) !== undefined;
      })
    );
  } catch {
    return false;
  }
}

function denseStrings(value: unknown): value is string[] {
  return denseArray(value) && value.every(validString) && new Set(value).size === value.length;
}
function denseArray(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) &&
    Array.from({ length: value.length }, (_, index) => Object.hasOwn(value, index)).every(Boolean)
  );
}
function hunkEnd(hunk: DiffHunk): number | undefined {
  if (!positiveCoordinate(hunk.new_start) || !coordinate(hunk.new_lines) || hunk.new_lines === 0)
    return undefined;
  const span = hunk.new_lines - 1;
  if (hunk.new_start > Number.MAX_SAFE_INTEGER - span) return undefined;
  return hunk.new_start + span;
}
function inside(hunk: DiffHunk, start: number, end: number): boolean {
  const hunkEndLine = hunkEnd(hunk);
  return hunkEndLine !== undefined && start >= hunk.new_start && end <= hunkEndLine;
}
function repoPath(value: string): string {
  if (!validString(value) || value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value))
    throw new Error("invalid repository path");
  const normalized = value
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== ".");
  if (normalized.length === 0 || normalized.some((part) => !part || part === ".."))
    throw new Error("invalid repository path");
  return normalized.join("/");
}
function normalizeHunk(value: string): string {
  // Raw diff content is not small metadata; hash the complete hunk without MAX_STRING's cap.
  if (typeof value !== "string" || value.length === 0) throw new Error("invalid hunk text");
  return value.replace(/\r\n/g, "\n").replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m, "@@ - + @@");
}
function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}
function validString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_STRING;
}
function validDigest(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}
function optionalDigest(value: unknown): boolean {
  return value === undefined || validDigest(value);
}
function optionalString(value: unknown): boolean {
  return value === undefined || validString(value);
}
function sampleCountValid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_SAMPLES;
}
function coordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function positiveCoordinate(value: unknown): value is number {
  return coordinate(value) && value > 0;
}
function bytewiseTaskId(left: string, right: string): number {
  return Buffer.compare(bytes(left), bytes(right));
}
function bytes(value: string): Uint8Array {
  return Buffer.from(value);
}
