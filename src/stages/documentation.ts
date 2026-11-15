import { createHash } from "node:crypto";
import inventoryPrompt from "../../prompts/documentation-inventory.md" with { type: "text" };
import inventoryRetryPrompt from "../../prompts/documentation-inventory-retry.md" with { type: "text" };
import {
  type StageAttemptCost,
  captureStageCosts,
  reportedCostAccumulator,
  stageAttemptCost,
} from "../cost.ts";
import {
  type DocumentationAssessment,
  type DocumentationEvidence,
  type DocumentationProvider,
  type DocumentationSpan,
  type PublicPackageReference,
  collectPublicPackageInventory,
} from "../documentation.ts";
import {
  type DocumentationValidationCode,
  RunFailure,
  type RunFailureDiagnostic,
  type RunOptions,
  type RunResult,
  type Runner,
  fatalRunCode,
  partialRun,
  taskRunFailure,
} from "../runner/runner.ts";
import type { Finding, TaskCounts } from "../types.ts";
import { extractFencedJson } from "./json-fence.ts";

export const DOCUMENTATION_BATCH_SIZE = 5;
const MAX_CANDIDATE_CHARS = 12_000;
const MAX_CLAIMS = 3;
type Kind = "repository_only" | "external" | "unknown";
type EvidenceLink = Readonly<{ claim_id: string; evidence_id: string }>;

export type DocumentationContributor = Readonly<{
  task_id: string;
  raw_id?: string;
  canonical_finding_id?: string;
  finding: Finding;
  canonical_finding?: Finding;
  ineligible?: true;
}>;
export type DocumentationClaimRecord = Readonly<{
  claim_id: string;
  candidate_id: string;
  assertion: string;
  span: DocumentationSpan;
  package: PublicPackageReference | undefined;
  retrieval?: Readonly<{
    outcome: "ok" | "disabled" | "unresolved" | "capped" | "failed" | "aborted";
    reason: string;
  }>;
  resolved_version?: string;
}>;
export type DocumentationCandidateRecord = Readonly<{
  candidate_id: string;
  group_id: string;
  digest: string;
  receipt_digest: string | undefined;
  canonical_finding_id: string;
  finding: Finding;
  occurrences: readonly DocumentationContributor[];
  task_ids: readonly string[];
  kind: Kind;
  claims: readonly DocumentationClaimRecord[];
  complete: boolean;
  suppression_reason?: string;
  /** Diagnostics only; excluded from prompt projections and cache correspondence. */
  suppression_diagnostic_reason?: "package not approved";
}>;
export type DocumentationInventoryResult = Readonly<{
  attempt_costs?: StageAttemptCost[];
  candidates: readonly DocumentationCandidateRecord[];
  claims: readonly DocumentationClaimRecord[];
  evidence: readonly DocumentationEvidence[];
  links: readonly EvidenceLink[];
  assessments: readonly DocumentationAssessment[];
  conflicting_evidence_ids: readonly string[];
  usage: RunResult["usage"];
  tokens_est: number;
  usageComplete: boolean;
  cost_reported?: number;
  task_counts: TaskCounts;
  http: { attempted: number; deduped: number; failures: number; omitted: number; unusable: number };
  complete: boolean;
  suppression_reasons: readonly string[];
}>;
class DocumentationInventoryFailure extends RunFailure {
  constructor(
    readonly result: DocumentationInventoryResult,
    cause: unknown,
  ) {
    super(
      "documentation inventory stopped",
      {
        usage: result.usage,
        steps: result.usage.turns,
        usageComplete: false,
        ...(result.cost_reported === undefined ? {} : { cost_reported: result.cost_reported }),
      },
      cause instanceof Error ? cause : undefined,
      fatalRunCode(cause),
    );
  }
}
export function partialDocumentationInventory(error: unknown): DocumentationInventoryResult | undefined {
  return error instanceof DocumentationInventoryFailure ? error.result : undefined;
}

export type DocumentationInventoryProgress = Readonly<{
  index: number;
  total: number;
  event: "started" | "completed";
  result?: Pick<RunResult, "usage"> &
    StageAttemptCost &
    Partial<Pick<RunResult, "tokens_est" | "usageComplete">> & { attempt_costs: StageAttemptCost[] };
  failed?: boolean;
  task_id?: string;
  failure?: RunFailureDiagnostic & { stage: "documentation"; task_id: string; model: string };
}>;
export type DocumentationInventoryArgs = Readonly<{
  contributors: readonly DocumentationContributor[];
  cwd: string;
  approvedPackages: ReadonlySet<string>;
  provider?: DocumentationProvider;
  runner: Runner;
  model: string;
  signal?: AbortSignal;
  runOptions?: Omit<RunOptions, "agent" | "prompt" | "cwd" | "model" | "signal">;
  /** Host-owned authority scope for inventory candidate identities. */
  candidatePrefix?: string;
  onProgress?: (progress: DocumentationInventoryProgress) => void;
}>;
export type DocumentationPublicationSidecar = Readonly<{
  candidate_id: string;
  digest: string;
  receipt_digest: string;
  occurrences: readonly DocumentationContributor[];
  claims: readonly DocumentationClaimRecord[];
  assessments: readonly DocumentationAssessment[];
  evidence: readonly DocumentationEvidence[];
  links: readonly EvidenceLink[];
}>;
export type DocumentationQualification = Readonly<{
  findings: Finding[];
  sidecars: readonly DocumentationPublicationSidecar[];
  suppressed: readonly { candidate_id: string; digest: string; reason: string }[];
}>;

export function documentationPromptProjection(
  input: DocumentationInventoryResult | undefined,
  findingIds: ReadonlySet<string>,
) {
  return (input?.candidates ?? [])
    .filter((record) => findingIds.has(record.canonical_finding_id))
    .map((record) => {
      const claimIds = new Set(record.claims.map((claim) => claim.claim_id));
      const links = (input?.links ?? []).filter((link) => claimIds.has(link.claim_id));
      const evidenceIds = new Set(links.map((link) => link.evidence_id));
      return {
        id: record.canonical_finding_id,
        canonical_finding_id: record.canonical_finding_id,
        candidate_id: record.candidate_id,
        group_id: record.group_id,
        classification: record.kind,
        ...(record.kind === "unknown" ? { assessment: "host-owned" } : {}),
        complete: record.complete,
        suppression_reason: record.suppression_reason,
        claims: record.claims.map((claim) => ({
          claim_id: claim.claim_id,
          assertion: claim.assertion,
          resolved_version: claim.resolved_version,
          retrieval: claim.retrieval,
        })),
        evidence: (input?.evidence ?? [])
          .filter((item) => evidenceIds.has(item.evidence_id))
          .map(({ evidence_id, excerpt, version }) => ({ evidence_id, excerpt, version })),
        links,
      };
    });
}
type ModelCandidate = { candidate_id?: unknown; classification?: unknown; claims?: unknown };
// Parser-only execution metadata; never part of records, output, cache, or identity.
const invalidInventoryOutput = new WeakSet<DocumentationCandidateRecord>();

/** Classify only fixed host parser results, never free-form model or exception text. */
function inventoryValidationCode(parsed: ReturnType<typeof parse>): DocumentationValidationCode | undefined {
  if (typeof parsed === "string") {
    switch (parsed) {
      case "inventory malformed invalid_json":
        return "invalid_json";
      case "inventory malformed not_array_or_length":
        return "invalid_shape_or_count";
      case "inventory malformed candidate_ids":
        return "invalid_candidate_ids";
    }
  }
  const reason = parsed.find((record) => invalidInventoryOutput.has(record))?.suppression_reason;
  switch (reason) {
    case "invalid inventory candidate schema":
      return "invalid_candidate_schema";
    case "unknown candidate has claims":
    case "repository-only candidate has claims":
      return "unexpected_claims";
    case "invalid inventory claim schema":
      return "invalid_claim_schema";
    case "duplicate inventory claim":
      return "duplicate_claim";
    default:
      return undefined;
  }
}

export function documentationCandidateDigest(finding: Finding): string {
  return hash({
    source: finding.source,
    kind: finding.kind,
    severity: finding.severity,
    file: finding.file,
    rule_id: finding.rule_id ?? "",
    confidence: finding.confidence,
    title: finding.title,
    body: finding.body,
    suggestion: finding.suggestion ?? "",
  });
}

/** Receipt identity binds publishable text to verifier output. */
export function documentationReceiptDigest(finding: Finding): string | undefined {
  return finding.verifier_reason
    ? hash({
        candidate: documentationCandidateDigest(finding),
        verdict: finding.verdict,
        verifier_reason: finding.verifier_reason,
      })
    : undefined;
}

export function documentationClaimId(groupId: string, span: DocumentationSpan): string {
  return hash({ group: groupId, ...span });
}

export function documentationPolicyDigest(): string {
  return hash({
    policy: "documentation-inventory-v1",
    prompt: inventoryPrompt,
    retryPrompt: inventoryRetryPrompt,
  });
}

export function documentationInventoryTaskCount(contributors: readonly DocumentationContributor[]): number {
  return Math.ceil(
    merge(contributors).filter((item) => !candidate(item, "count").suppression_reason).length /
      DOCUMENTATION_BATCH_SIZE,
  );
}

export async function runDocumentationInventory(
  ...input: Parameters<typeof runDocumentationInventoryInner>
): Promise<DocumentationInventoryResult> {
  const [args] = input;
  return captureStageCosts(
    args.runner,
    (runner) => runDocumentationInventoryInner({ ...args, runner }),
    partialDocumentationInventory,
  );
}

async function runDocumentationInventoryInner(
  args: DocumentationInventoryArgs,
): Promise<DocumentationInventoryResult> {
  const records = merge(args.contributors).map((item, index) =>
    candidate(item, `${args.candidatePrefix ?? "documentation"}-${index + 1}`),
  );
  const batches = chunks(
    records.filter((record) => !record.suppression_reason),
    DOCUMENTATION_BATCH_SIZE,
  );
  const packages = collectPublicPackageInventory(args.cwd, args.approvedPackages);
  const usage = zeroUsage();
  const cost = reportedCostAccumulator();
  const reasons: string[] = [];
  const evidenceById = new Map<string, DocumentationEvidence>();
  const links: EvidenceLink[] = [];
  const conflictingEvidenceIds = new Set<string>();
  const lookupCounts = new Map<string, number>();
  let completed = 0;
  let successful = 0;
  let failed = 0;
  let tokens_est = 0;
  let usageComplete = true;
  let attempted = 0;
  let deduped = 0;
  let failures = 0;
  let omitted = 0;
  let unusable = 0;

  const snapshot = (): DocumentationInventoryResult => ({
    candidates: records,
    claims: records.flatMap((record) => record.claims),
    evidence: [...evidenceById.values()],
    links,
    assessments: [],
    conflicting_evidence_ids: [...conflictingEvidenceIds].sort(),
    usage,
    tokens_est,
    usageComplete,
    ...(cost.cost_reported === undefined ? {} : { cost_reported: cost.cost_reported }),
    task_counts: { planned: batches.length, completed, successful, failed },
    http: { attempted, deduped, failures, omitted, unusable },
    complete:
      completed === batches.length &&
      failed === 0 &&
      !args.signal?.aborted &&
      records.every((record) => record.complete),
    suppression_reasons: [...new Set([...reasons, ...records.flatMap(suppressionReason)])],
  });

  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index] ?? [];
    if (args.signal?.aborted) {
      for (const pending of batches.slice(index)) {
        for (const record of pending) replace(records, unknown(record, "inventory aborted"));
      }
      reasons.push("inventory aborted");
      break;
    }
    args.onProgress?.({ index: index + 1, total: batches.length, event: "started" });
    const task_id = createHash("sha256")
      .update(
        JSON.stringify([
          "documentation-batch-v1",
          args.model,
          batch.map((record) => [record.candidate_id, record.digest]),
        ]),
      )
      .digest("hex");
    const batchUsage = zeroUsage();
    const batchCost = reportedCostAccumulator();
    const batchAttempts: StageAttemptCost[] = [];
    let batchTokens = 0;
    let batchUsageComplete = true;
    let parsed: ReturnType<typeof parse> | undefined;
    let validationPhase: "initial" | "repair" = "initial";
    let validationCode: DocumentationValidationCode | undefined;
    let progress: DocumentationInventoryProgress | undefined;
    let fatalError: unknown;
    try {
      const options = {
        agent: "verifier",
        cwd: args.cwd,
        model: args.model,
        signal: args.signal,
        prompt: render(batch),
        ...args.runOptions,
        finalizeOnLimit: false,
      };
      let result = await args.runner.run(options);
      const account = (attempt: RunResult) => {
        batchAttempts.push(stageAttemptCost(attempt));
        batchCost.add(attempt.cost_reported);
        addUsage(batchUsage, attempt.usage);
        batchTokens += attempt.tokens_est;
        batchUsageComplete &&= attempt.usageComplete ?? true;
        cost.add(attempt.cost_reported);
        addUsage(usage, attempt.usage);
        tokens_est += attempt.tokens_est;
        usageComplete &&= attempt.usageComplete ?? true;
      };
      account(result);
      parsed = parse(result.text, batch, packages, args.approvedPackages);
      validationCode = inventoryValidationCode(parsed);
      const validationError =
        typeof parsed === "string"
          ? parsed
          : parsed
              .filter((record) => invalidInventoryOutput.has(record))
              .map((record) => `${record.candidate_id}: ${record.suppression_reason}`)
              .join("; ");
      if (validationError && !args.signal?.aborted) {
        result = await args.runner.run({
          ...options,
          prompt: inventoryRetryPrompt
            .replace("{{validation_error}}", () => validationError)
            .replace("{{candidate_ids}}", () => JSON.stringify(batch.map((record) => record.candidate_id)))
            .replace("{{inventory_prompt}}", () => render(batch)),
        });
        account(result);
        const repaired = parse(result.text, batch, packages, args.approvedPackages);
        // Diagnostics describe the latest response, independently of retained valid siblings.
        validationCode = inventoryValidationCode(repaired);
        validationPhase = "repair";
        if (typeof repaired !== "string") {
          const originalById = new Map(
            Array.isArray(parsed) ? parsed.map((record) => [record.candidate_id, record]) : [],
          );
          parsed = repaired.map((record) => {
            const original = originalById.get(record.candidate_id);
            return invalidInventoryOutput.has(record) && original && !invalidInventoryOutput.has(original)
              ? original
              : record;
          });
        }
      }
      completed++;
      if (typeof parsed === "string") {
        failed++;
        for (const record of batch) replace(records, unknown(record, parsed));
        reasons.push(parsed);
      } else {
        for (const record of parsed) replace(records, record);
        if (parsed.some((record) => invalidInventoryOutput.has(record))) failed++;
        else successful++;
      }
      const { cost_reported: _lastAttemptCost, ...lastAttempt } = result;
      progress = {
        index: index + 1,
        total: batches.length,
        event: "completed",
        result: {
          ...lastAttempt,
          attempt_costs: batchAttempts,
          usage: batchUsage,
          tokens_est: batchTokens,
          usageComplete: batchUsageComplete,
          ...(batchCost.cost_reported === undefined ? {} : { cost_reported: batchCost.cost_reported }),
        },
        failed: typeof parsed === "string" || parsed.some((record) => invalidInventoryOutput.has(record)),
        task_id,
        ...(typeof parsed === "string" || parsed.some((record) => invalidInventoryOutput.has(record))
          ? {
              failure: {
                stage: "documentation",
                task_id,
                model: args.model,
                reason_code: "invalid_response",
                ...(validationCode
                  ? { validation_code: validationCode, validation_phase: validationPhase }
                  : {}),
              } as const,
            }
          : {}),
      };
    } catch (error) {
      const partial = partialRun(error);
      batchAttempts.push(stageAttemptCost(partial, true));
      cost.add(partial?.cost_reported);
      batchCost.add(partial?.cost_reported);
      if (partial) {
        addUsage(batchUsage, partial.usage);
        addUsage(usage, partial.usage);
        const partialTokens =
          partial.usage.input +
          partial.usage.cache_read +
          partial.usage.cache_write +
          partial.usage.output +
          partial.usage.reasoning;
        batchTokens += partialTokens;
        tokens_est += partialTokens;
      }
      batchUsageComplete &&= partial?.usageComplete ?? false;
      usageComplete &&= partial?.usageComplete ?? false;
      completed++;
      failed++;
      const reason = args.signal?.aborted ? "inventory aborted" : "inventory batch failed";
      if (Array.isArray(parsed) && !args.signal?.aborted && !fatalRunCode(error)) {
        for (const record of parsed) replace(records, record);
      } else {
        for (const record of batch) replace(records, unknown(record, reason));
      }
      reasons.push(reason);
      const { cost_reported: _partialAttemptCost, ...partialAttempt } = partial ?? {};
      progress = {
        index: index + 1,
        total: batches.length,
        event: "completed",
        result: {
          ...partialAttempt,
          attempt_costs: batchAttempts,
          usage: batchUsage,
          tokens_est: batchTokens,
          usageComplete: batchUsageComplete,
          ...(batchCost.cost_reported === undefined ? {} : { cost_reported: batchCost.cost_reported }),
        },
        failed: true,
        task_id,
        failure: {
          stage: "documentation",
          task_id,
          model: args.model,
          ...taskRunFailure(error, args.signal?.aborted),
        },
      };
      if (fatalRunCode(error)) {
        usageComplete = false;
        fatalError = error;
      }
    }
    try {
      if (progress) args.onProgress?.(progress);
    } catch (error) {
      const failure = new DocumentationInventoryFailure(snapshot(), error);
      if (error instanceof Error) failure.message = error.message;
      throw failure;
    }
    if (fatalError) throw new DocumentationInventoryFailure(snapshot(), fatalError);
  }

  for (const claim of records.flatMap((record) => record.claims)) {
    const tasks = records.find((record) => record.candidate_id === claim.candidate_id)?.task_ids ?? [];
    if (args.signal?.aborted) {
      updateClaim(records, claim.candidate_id, claim.claim_id, "aborted", "lookup aborted");
      continue;
    }
    if (!args.provider) {
      updateClaim(records, claim.candidate_id, claim.claim_id, "disabled", "provider omitted");
      continue;
    }
    if (!claim.package) {
      updateClaim(records, claim.candidate_id, claim.claim_id, "unresolved", "package unresolved");
      continue;
    }
    if (tasks.some((task) => (lookupCounts.get(task) ?? 0) >= MAX_CLAIMS)) {
      updateClaim(records, claim.candidate_id, claim.claim_id, "capped", "task lookup cap reached");
      reasons.push("documentation lookup cap reached");
      continue;
    }
    for (const task of tasks) lookupCounts.set(task, (lookupCounts.get(task) ?? 0) + 1);
    try {
      const result = await args.provider.lookup({
        claim_id: claim.claim_id,
        package: claim.package,
        api: claim.span.api,
      });
      attempted += result.requests.attempted;
      deduped += result.requests.deduped;
      if (result.status !== "ok") {
        failures++;
        updateClaim(records, claim.candidate_id, claim.claim_id, "failed", result.status);
        continue;
      }
      omitted += result.omitted;
      unusable += result.unusable;
      for (const item of result.evidence) {
        const prior = evidenceById.get(item.evidence_id);
        if (!prior) evidenceById.set(item.evidence_id, item);
        else if (JSON.stringify(prior) !== JSON.stringify(item)) conflictingEvidenceIds.add(item.evidence_id);
      }
      links.push(...result.links);
      updateClaim(records, claim.candidate_id, claim.claim_id, "ok", "retrieved", result.version);
    } catch {
      failures++;
      updateClaim(records, claim.candidate_id, claim.claim_id, "failed", "provider failed");
    }
  }

  return snapshot();
}

export function qualifyDocumentation(input: DocumentationInventoryResult): DocumentationQualification {
  const invalid = qualificationError(input);
  const findings: Finding[] = [];
  const sidecars: DocumentationPublicationSidecar[] = [];
  const suppressed: { candidate_id: string; digest: string; reason: string }[] = [];
  const groups = new Map<string, DocumentationCandidateRecord[]>();
  for (const candidate of input.candidates)
    groups.set(candidate.canonical_finding_id, [
      ...(groups.get(candidate.canonical_finding_id) ?? []),
      candidate,
    ]);
  for (const candidates of groups.values()) {
    const reason = invalid ?? candidates.map((candidate) => candidateReason(candidate, input)).find(Boolean);
    if (reason)
      suppressed.push(
        ...candidates.map((candidate) => ({
          candidate_id: candidate.candidate_id,
          digest: candidate.digest,
          reason,
        })),
      );
    else {
      const winner = candidates[0];
      if (!winner) continue;
      findings.push(winner.finding);
      sidecars.push(...candidates.map((candidate) => publicationSidecar(candidate, input)));
    }
  }
  return { findings, sidecars, suppressed };
}
function qualificationError(input: DocumentationInventoryResult): string | undefined {
  const claims = new Map(input.claims.map((claim) => [claim.claim_id, claim]));
  const candidates = new Map(input.candidates.map((candidate) => [candidate.candidate_id, candidate]));
  if (claims.size !== input.claims.length || candidates.size !== input.candidates.length)
    return "duplicate documentation identity";
  if ([...claims.values()].some((claim) => !candidates.has(claim.candidate_id)))
    return "orphan documentation claim";
  for (const candidate of input.candidates) {
    const owned = input.claims.filter((claim) => claim.candidate_id === candidate.candidate_id);
    if (
      !candidate.group_id ||
      candidate.digest !== documentationCandidateDigest(candidate.finding) ||
      candidate.receipt_digest !== documentationReceiptDigest(candidate.finding) ||
      candidate.claims.some(
        (claim) =>
          claim.candidate_id !== candidate.candidate_id ||
          claim.claim_id !== documentationClaimId(candidate.group_id, claim.span) ||
          !spanMatches(claim.span, candidate.finding),
      ) ||
      !sameClaims(candidate.claims, owned)
    )
      return "forged documentation candidate";
  }
  const assessmentIds = new Set<string>();
  for (const assessment of input.assessments) {
    const claim = claims.get(assessment.claim_id);
    const candidate = claim && candidates.get(claim.candidate_id);
    if (!claim || !candidate || assessmentIds.has(assessment.claim_id))
      return "extra or duplicate documentation assessment";
    if (assessment.candidate_id !== candidate.candidate_id || assessment.digest !== candidate.receipt_digest)
      return "forged documentation assessment";
    assessmentIds.add(assessment.claim_id);
  }
  const evidence = new Map(input.evidence.map((item) => [item.evidence_id, item]));
  const links = new Set<string>();
  for (const link of input.links) {
    const key = `${link.claim_id}\u0000${link.evidence_id}`;
    if (!claims.has(link.claim_id) || !evidence.has(link.evidence_id) || links.has(key))
      return "foreign or duplicate documentation evidence";
    links.add(key);
  }
  if (
    evidence.size !== input.evidence.length ||
    [...evidence].some(([id]) => ![...links].some((link) => link.endsWith(`\u0000${id}`)))
  )
    return "extra or duplicate documentation evidence";
}
function candidateReason(
  candidate: DocumentationCandidateRecord,
  input: DocumentationInventoryResult,
): string | undefined {
  if (
    candidate.occurrences.some(
      (occurrence) =>
        !occurrence.raw_id ||
        occurrence.raw_id !== occurrence.finding.id ||
        inventoryGroupId(occurrence.finding) !== candidate.group_id,
    )
  )
    return "documentation occurrence changed";
  if (!candidate.complete)
    return (
      candidate.suppression_diagnostic_reason ??
      candidate.suppression_reason ??
      "documentation assessment incomplete"
    );
  if (candidate.kind === "repository_only")
    return candidate.claims.length ? "repository-only claim overflow" : undefined;
  if (
    candidate.kind !== "external" ||
    !candidate.claims.length ||
    !candidate.receipt_digest ||
    candidate.claims.some((claim) => !claim.package)
  )
    return "documentation assessment incomplete";
  const assessments = new Map(input.assessments.map((assessment) => [assessment.claim_id, assessment]));
  const evidence = new Map(input.evidence.map((item) => [item.evidence_id, item]));
  const links = new Set(input.links.map((link) => `${link.claim_id}\u0000${link.evidence_id}`));
  const conflicts = new Set(input.conflicting_evidence_ids);
  for (const claim of candidate.claims) {
    const assessment = assessments.get(claim.claim_id);
    if (assessment?.disposition !== "affirmative") return "missing documentation assessment";
    const item = evidence.get(assessment.evidence_id);
    if (
      conflicts.has(assessment.evidence_id) ||
      !item ||
      item.excerpt !== assessment.excerpt ||
      item.version !== (claim.resolved_version ?? claim.span.version) ||
      !links.has(`${claim.claim_id}\u0000${item.evidence_id}`)
    )
      return "missing or forged documentation evidence";
  }
}
function publicationSidecar(
  candidate: DocumentationCandidateRecord,
  input: DocumentationInventoryResult,
): DocumentationPublicationSidecar {
  const claimIds = new Set(candidate.claims.map((claim) => claim.claim_id));
  const assessments = input.assessments.filter((assessment) => claimIds.has(assessment.claim_id));
  const evidenceIds = new Set(
    assessments.flatMap((assessment) =>
      assessment.disposition === "affirmative" ? [assessment.evidence_id] : [],
    ),
  );
  return {
    candidate_id: candidate.candidate_id,
    digest: candidate.digest,
    receipt_digest: candidate.receipt_digest ?? "",
    occurrences: candidate.occurrences,
    claims: candidate.claims,
    assessments,
    evidence: input.evidence.filter((item) => evidenceIds.has(item.evidence_id)),
    links: input.links.filter((link) => claimIds.has(link.claim_id) && evidenceIds.has(link.evidence_id)),
  };
}
function sameClaims(left: readonly DocumentationClaimRecord[], right: readonly DocumentationClaimRecord[]) {
  if (left.length !== right.length) return false;
  const expected = new Map(left.map((claim) => [claim.claim_id, claim]));
  return right.every((claim) => JSON.stringify(expected.get(claim.claim_id)) === JSON.stringify(claim));
}
function spanMatches(span: DocumentationSpan, finding: Finding) {
  const source =
    span.field === "suggestion"
      ? (finding.suggestion ?? "")
      : span.field === "reason"
        ? (finding.verifier_reason ?? "")
        : finding[span.field];
  return (
    span.start >= 0 &&
    span.end > span.start &&
    span.end <= source.length &&
    source.slice(span.start, span.end) === span.assertion
  );
}

function merge(items: readonly DocumentationContributor[]) {
  const found = new Map<
    string,
    { finding: Finding; digest: string; group_id: string; occurrences: DocumentationContributor[] }
  >();
  for (const item of items) {
    const finding = item.canonical_finding ?? item.finding;
    const group_id = inventoryGroupId(item.finding);
    const old = found.get(group_id);
    if (old) old.occurrences.push(item);
    else
      found.set(group_id, {
        finding,
        digest: documentationCandidateDigest(finding),
        group_id,
        occurrences: [item],
      });
  }
  return [...found.values()]
    .map((item) => ({
      ...item,
      occurrences: item.occurrences.sort((left, right) =>
        `${left.canonical_finding_id ?? left.canonical_finding?.id ?? left.finding.id}\u0000${left.raw_id ?? left.finding.id}\u0000${left.task_id}`.localeCompare(
          `${right.canonical_finding_id ?? right.canonical_finding?.id ?? right.finding.id}\u0000${right.raw_id ?? right.finding.id}\u0000${right.task_id}`,
        ),
      ),
    }))
    .sort(
      (left, right) => left.digest.localeCompare(right.digest) || left.group_id.localeCompare(right.group_id),
    );
}
function candidate(
  item: {
    finding: Finding;
    digest: string;
    group_id: string;
    occurrences: readonly DocumentationContributor[];
  },
  candidate_id: string,
): DocumentationCandidateRecord {
  const finding = item.finding;
  const task_ids = [...new Set(item.occurrences.map((occurrence) => occurrence.task_id))].sort();
  const canonical_ids = new Set(
    item.occurrences.map(
      (occurrence) => occurrence.canonical_finding_id ?? occurrence.canonical_finding?.id ?? finding.id,
    ),
  );
  const reason = item.occurrences.some(
    (occurrence) => occurrence.ineligible || occurrence.raw_id !== occurrence.finding.id,
  )
    ? "missing raw contributor observation"
    : task_ids.some((task) => !task)
      ? "missing task attribution"
      : canonical_ids.size !== 1
        ? "ambiguous canonical attribution"
        : textSize(finding) > MAX_CANDIDATE_CHARS
          ? "candidate oversized"
          : undefined;
  return {
    candidate_id,
    group_id: item.group_id,
    digest: item.digest,
    receipt_digest: documentationReceiptDigest(finding),
    canonical_finding_id:
      item.occurrences[0]?.canonical_finding_id ?? item.occurrences[0]?.canonical_finding?.id ?? finding.id,
    finding,
    occurrences: item.occurrences,
    task_ids,
    kind: "unknown",
    claims: [],
    complete: false,
    ...(reason ? { suppression_reason: reason } : {}),
  };
}

type InventoryMalformedReason =
  | "inventory malformed invalid_json"
  | "inventory malformed not_array_or_length"
  | "inventory malformed candidate_ids";

function parse(
  text: string,
  batch: readonly DocumentationCandidateRecord[],
  packages: ReturnType<typeof collectPublicPackageInventory>,
  approvedPackages: ReadonlySet<string>,
): DocumentationCandidateRecord[] | InventoryMalformedReason {
  let output: unknown;
  try {
    output = JSON.parse(unfence(text));
  } catch {
    return "inventory malformed invalid_json";
  }
  if (!Array.isArray(output) || output.length !== batch.length)
    return "inventory malformed not_array_or_length";
  const seen = new Map<string, ModelCandidate>();
  for (const raw of output) {
    if (
      !isRecord(raw) ||
      typeof raw.candidate_id !== "string" ||
      seen.has(raw.candidate_id) ||
      !batch.some((record) => record.candidate_id === raw.candidate_id)
    )
      return "inventory malformed candidate_ids";
    seen.set(raw.candidate_id, raw);
  }
  const parsed: DocumentationCandidateRecord[] = [];
  for (const record of batch) {
    const model = seen.get(record.candidate_id);
    if (!model || !Array.isArray(model.claims)) {
      parsed.push(invalidOutput(record, "invalid inventory candidate schema"));
      continue;
    }
    if (model.classification === "unknown") {
      parsed.push(
        model.claims.length
          ? invalidOutput(record, "unknown candidate has claims")
          : unknown(record, "model classified candidate unknown"),
      );
      continue;
    }
    if (model.classification === "repository_only") {
      parsed.push(
        model.claims.length
          ? invalidOutput(record, "repository-only candidate has claims")
          : { ...record, kind: "repository_only", claims: [], complete: true },
      );
      continue;
    }
    if (model.classification !== "external" || model.claims.length < 1 || model.claims.length > MAX_CLAIMS) {
      parsed.push(invalidOutput(record, "invalid inventory candidate schema"));
      continue;
    }
    const spans = model.claims
      .map((rawClaim) => spanOf(rawClaim, record.finding))
      .filter((span) => span !== undefined);
    if (spans.length !== model.claims.length) {
      parsed.push(invalidOutput(record, "invalid inventory claim schema"));
      continue;
    }
    if (new Set(spans.map((span) => documentationClaimId(record.group_id, span))).size !== spans.length) {
      parsed.push(invalidOutput(record, "duplicate inventory claim"));
      continue;
    }
    const claims: DocumentationClaimRecord[] = [];
    let unresolved: string | undefined;
    let unapproved = false;
    for (const span of spans) {
      const packageRef = packages.resolve(span.library, span.version || undefined);
      if (!packageRef) {
        unresolved ??= span.version ? "package version unresolved" : "package version ambiguous";
        unapproved ||= !approvedPackages.has(span.library);
        continue;
      }
      claims.push({
        claim_id: documentationClaimId(record.group_id, span),
        candidate_id: record.candidate_id,
        assertion: span.assertion,
        span,
        package: packageRef,
        retrieval: { outcome: "unresolved", reason: "pending retrieval" },
      });
    }
    if (unresolved) {
      parsed.push({
        ...unknown(record, unresolved),
        ...(unapproved ? { suppression_diagnostic_reason: "package not approved" as const } : {}),
      });
      continue;
    }
    parsed.push({ ...record, kind: "external", claims, complete: true });
  }
  return parsed;
}

function spanOf(raw: unknown, finding: Finding): DocumentationSpan | undefined {
  if (!isRecord(raw) || !["title", "body", "suggestion", "reason"].includes(String(raw.field)))
    return undefined;
  const field = raw.field;
  if (field !== "title" && field !== "body" && field !== "suggestion" && field !== "reason") return undefined;
  const source =
    field === "suggestion"
      ? (finding.suggestion ?? "")
      : field === "reason"
        ? (finding.verifier_reason ?? "")
        : finding[field];
  if (
    typeof raw.start !== "number" ||
    typeof raw.end !== "number" ||
    !Number.isInteger(raw.start) ||
    !Number.isInteger(raw.end) ||
    raw.start < 0 ||
    raw.end <= raw.start ||
    raw.end > source.length
  )
    return undefined;
  if (
    typeof raw.assertion !== "string" ||
    raw.assertion !== source.slice(raw.start, raw.end) ||
    raw.assertion.length > 500
  )
    return undefined;
  if (
    typeof raw.library !== "string" ||
    typeof raw.api !== "string" ||
    (raw.version !== undefined && typeof raw.version !== "string") ||
    !raw.library ||
    !raw.api ||
    !raw.api ||
    raw.library.length > 100 ||
    raw.api.length > 160 ||
    (typeof raw.version === "string" && raw.version.length > 64)
  )
    return undefined;
  return {
    field,
    start: raw.start,
    end: raw.end,
    assertion: raw.assertion,
    library: raw.library,
    api: raw.api,
    version: typeof raw.version === "string" ? raw.version : "",
  };
}

function invalidOutput(record: DocumentationCandidateRecord, reason: string): DocumentationCandidateRecord {
  const result = unknown(record, reason);
  invalidInventoryOutput.add(result);
  return result;
}

function unknown(record: DocumentationCandidateRecord, reason: string): DocumentationCandidateRecord {
  return { ...record, kind: "unknown", claims: [], complete: false, suppression_reason: reason };
}

function replace(records: DocumentationCandidateRecord[], next: DocumentationCandidateRecord) {
  const index = records.findIndex((record) => record.candidate_id === next.candidate_id);
  if (index >= 0) records[index] = next;
}

function updateClaim(
  records: DocumentationCandidateRecord[],
  candidate_id: string,
  claim_id: string,
  outcome: NonNullable<DocumentationClaimRecord["retrieval"]>["outcome"],
  reason: string,
  resolved_version?: string,
) {
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    if (record.candidate_id !== candidate_id || !record.claims.some((claim) => claim.claim_id === claim_id))
      continue;
    records[index] = {
      ...record,
      claims: record.claims.map((claim) =>
        claim.claim_id === claim_id
          ? {
              ...claim,
              retrieval: { outcome, reason },
              ...(resolved_version ? { resolved_version } : {}),
            }
          : claim,
      ),
    };
    return;
  }
}

function render(batch: readonly DocumentationCandidateRecord[]) {
  const candidates = batch.map((record) => ({
    candidate_id: record.candidate_id,
    digest: record.digest,
    task_ids: record.task_ids,
    title: record.finding.title,
    body: record.finding.body,
    suggestion: record.finding.suggestion ?? "",
    reason: record.finding.verifier_reason ?? "",
  }));
  return inventoryPrompt.replace("{{candidates_json}}", () => JSON.stringify(candidates));
}

function unfence(text: string) {
  return extractFencedJson(text, false, true) ?? text;
}

function chunks<T>(items: readonly T[], size: number) {
  const output: T[][] = [];
  for (let index = 0; index < items.length; index += size) output.push([...items.slice(index, index + size)]);
  return output;
}

function suppressionReason(record: DocumentationCandidateRecord) {
  const reason = record.suppression_diagnostic_reason ?? record.suppression_reason;
  return reason ? [reason] : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function textSize(finding: Finding) {
  return (
    finding.title.length +
    finding.body.length +
    (finding.suggestion?.length ?? 0) +
    (finding.verifier_reason?.length ?? 0)
  );
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function inventoryGroupId(finding: Finding) {
  return hash({
    candidate: documentationCandidateDigest(finding),
    receipt: documentationReceiptDigest(finding) ?? "",
  });
}

function zeroUsage(): RunResult["usage"] {
  return { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
}

function addUsage(total: RunResult["usage"], next: RunResult["usage"]) {
  total.input += next.input;
  total.cache_read += next.cache_read;
  total.cache_write += next.cache_write;
  total.output += next.output;
  total.reasoning += next.reasoning;
  total.turns += next.turns;
}
