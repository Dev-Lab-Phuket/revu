import {
  CHUNK_CACHE_FORMAT_VERSION,
  type CachedCandidate,
  type CachedDocumentation,
  type CachedGroup,
  anchorFinding,
  anchorFindingResult,
  documentationCacheBinding,
  parseCachedGroup,
  validateCachedGroupCorrespondence,
} from "../input/chunk-cache.ts";
import { gateChunkDocumentationFinding } from "../input/docs-drift.ts";
import { documentationPolicyDigest, inventoryGroupId } from "../stages/documentation.ts";
import {
  type ReviewTaskIdentity,
  type ReviewTaskObservation,
  canonicalFindingKey,
  expectedSecurityLensSource,
} from "../stages/review.ts";
import { type VerifyDisposition, assessVerdict } from "../stages/verify.ts";
import type { VerifiedChunkResultInput } from "../state/db.ts";
import type { Finding, ReviewerInstanceStats } from "../types.ts";
import type {
  BuildFreshCacheGroupsArgs,
  FreshCacheCandidate,
  FreshCacheGroups,
  FreshCacheRejection,
  LocalCacheGroup,
} from "./local-cache.ts";
import { cacheSignature } from "./local-cache.ts";
import { abort, aborted, taskIdentityKey, validRunId } from "./local-cache-common.ts";

type GroupOutput = { proposal: VerifiedChunkResultInput; candidates: FreshCacheCandidate[] };
type GroupResult =
  | { accepted: true; value: GroupOutput }
  | { accepted: false; rejection: FreshCacheRejection };
type DocumentationResult =
  | { accepted: true; documentation: CachedDocumentation }
  | { accepted: false; code: DocumentationRejectionCode };
type DocumentationRejectionCode =
  | "unexpected-docs-for-zero"
  | "candidate-kind"
  | "task-roster"
  | "raw-id"
  | "raw-group"
  | "raw-content"
  | "duplicate-occurrence"
  | "persisted-contributor"
  | "incomplete-coverage";

/** Fails closed: malformed groups return group-qualified rejections; aborts rethrow. */
export async function buildFreshCacheGroups(args: BuildFreshCacheGroupsArgs): Promise<FreshCacheGroups> {
  abort(args.signal);
  if (!args.plan.active) return emptyFresh();
  let groups: LocalCacheGroup[];
  try {
    const hits = new Set(args.plan.hits.map((hit) => hit.key));
    groups = args.plan.groups.filter((group) => !hits.has(group.key));
  } catch (error) {
    if (aborted(args.signal, error)) throw error;
    return rejectedFresh(args.plan.groups, "group build failure");
  }
  if (!groups.length) return emptyFresh();
  if (!validRunId(args.runId)) return rejectedFresh(groups, "run_id invalid");
  if (!args.review.attribution) return rejectedFresh(groups, "attribution unavailable");
  if (!args.verify.dispositions) return rejectedFresh(groups, "dispositions unavailable");
  const createdAt = args.createdAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(createdAt))) return rejectedFresh(groups, "created_at invalid");
  const outputs = await Promise.all(groups.map((group) => buildGroupSafe(args, group, createdAt)));
  abort(args.signal);
  const accepted = outputs.filter(
    (value): value is Extract<GroupResult, { accepted: true }> => value.accepted,
  );
  return {
    proposals: accepted.map((value) => value.value.proposal),
    candidates: accepted.flatMap((value) => value.value.candidates),
    rejections: outputs
      .filter((value): value is Extract<GroupResult, { accepted: false }> => !value.accepted)
      .map((value) => value.rejection),
  };
}

async function buildGroupSafe(
  args: BuildFreshCacheGroupsArgs,
  group: LocalCacheGroup,
  createdAt: string,
): Promise<GroupResult> {
  try {
    return await buildGroup(args, group, createdAt);
  } catch (error) {
    if (aborted(args.signal, error)) throw error;
    return { accepted: false, rejection: { groupId: group.groupId, reason: "group build failure" } };
  }
}

async function buildGroup(
  args: BuildFreshCacheGroupsArgs,
  group: LocalCacheGroup,
  createdAt: string,
): Promise<GroupResult> {
  const reject = (reason: FreshCacheRejection["reason"]): GroupResult => ({
    accepted: false,
    rejection: { groupId: group.groupId, reason },
  });
  abort(args.signal);
  if (args.executionSignatureFor) {
    const actual = await cacheSignature(args.executionSignatureFor, group.model, group.verifierModel);
    if (actual.digest !== group.engineDigest) return reject("backend signature invalid");
  }
  const attribution = args.review.attribution;
  if (!attribution) return reject("attribution/task membership");
  const observations = attribution.observations.filter((item) => sameTask(item.identity, group));
  if (!completeObservations(observations, group)) return reject("sample completeness");
  const raw = new Map<string, { finding: Finding; task: ReviewTaskIdentity; order: number }>();
  for (const observation of observations) {
    for (const [order, finding] of observation.findings.entries()) {
      if (
        finding.source !==
        expectedSecurityLensSource(
          observation.identity.reviewer,
          finding.kind,
          observation.identity.security_lens === true,
        )
      )
        return reject("source mismatch");
      if (raw.has(finding.id)) return reject("raw/canonical/assessed mapping");
      raw.set(finding.id, { finding, task: observation.identity, order });
    }
  }
  const mapped = new Map<string, string>();
  const candidates: FreshCacheCandidate[] = [];
  const canonicalIds = new Set(args.review.findings.map((finding) => finding.id));
  if (
    args.verify.findings.some((finding) => {
      const location = args.review.attributions.get(finding.id);
      return (
        !canonicalIds.has(finding.id) &&
        (typeof location === "string" ? location : location?.chunk_id) === group.chunk.chunk.id
      );
    })
  )
    return reject("raw/canonical/assessed mapping");
  if (
    Object.entries(attribution.contributors).some(
      ([id, contributors]) =>
        !canonicalIds.has(id) && contributors.some((contributor) => sameGroup(contributor.identity, group)),
    )
  )
    return reject("raw/canonical/assessed mapping");
  for (const canonical of args.review.findings) {
    const local = (attribution.contributors[canonical.id] ?? []).filter((contributor) =>
      sameTask(contributor.identity, group),
    );
    if (!local.length) continue;
    if (
      (attribution.contributors[canonical.id] ?? []).some(
        (contributor) => contributor.identity.kind !== "ordinary" || !sameGroup(contributor.identity, group),
      )
    )
      return reject("source mismatch");
    if (
      canonical.source !==
      expectedSecurityLensSource(
        group.reviewer,
        canonical.kind,
        group.tasks.some((task) => task.security_lens === true),
      )
    )
      return reject("source mismatch");
    for (const contributor of local) {
      const entry = raw.get(contributor.raw_id);
      if (!entry || !sameTask(contributor.identity, group) || !sameIdentity(contributor.identity, entry.task))
        return reject("raw/canonical/assessed mapping");
    }
    const taskIds = new Set(local.map((contributor) => taskIdentityKey(contributor.identity)));
    if (taskIds.size !== local.length || local.some((contributor) => mapped.has(contributor.raw_id)))
      return reject("raw/canonical/assessed mapping");
    const disposition = args.verify.dispositions?.[canonical.id];
    if (!validDisposition(disposition) && !terminalDrop(disposition))
      return reject("raw/canonical/assessed mapping");
    const canonicalResult = anchorFindingResult(canonical, group.chunk);
    if (!("anchor" in canonicalResult)) return reject(canonicalResult.failure);
    const canonicalAnchor = canonicalResult.anchor;
    const ordered = local.sort(
      (a, b) =>
        a.identity.task_index - b.identity.task_index ||
        (raw.get(a.raw_id)?.order ?? 0) - (raw.get(b.raw_id)?.order ?? 0),
    );
    for (const contributor of ordered) {
      const finding = raw.get(contributor.raw_id)?.finding;
      const result = finding && anchorFindingResult(finding, group.chunk);
      if (!finding || !result || !("anchor" in result))
        return reject(result && "failure" in result ? result.failure : "anchor:outside-hunks");
      const anchor = result.anchor;
      if (
        anchor.file !== canonicalAnchor.file ||
        end(finding) - finding.line !== end(canonical) - canonical.line
      )
        return reject("range:sample-mismatch");
    }
    for (const contributor of ordered) mapped.set(contributor.raw_id, canonical.id);
    if (terminalDrop(disposition) && args.verify.findings.some((finding) => finding.id === canonical.id))
      return reject("raw/canonical/assessed mapping");
    if (terminalDrop(disposition) && !validDisposition(disposition)) continue;
    if (!validDisposition(disposition)) return reject("raw/canonical/assessed mapping");
    abort(args.signal);
    const key = await canonicalFindingKey(args.input, canonical, args.repoKey);
    abort(args.signal);
    if (typeof key !== "string" || !/^[a-f0-9]{40}$/.test(key)) return reject("fingerprint");
    const earliest = ordered[0] && raw.get(ordered[0].raw_id);
    if (!earliest) return reject("raw/canonical/assessed mapping");
    const assessment = assessVerdict(earliest.finding, {
      id: canonical.id,
      verdict: disposition.verdict,
      line: disposition.line,
      reason: disposition.reason,
    });
    const expectedSource = expectedSecurityLensSource(
      group.reviewer,
      assessment.finding.kind,
      group.tasks.some((task) => task.security_lens === true),
    );
    if (
      assessment.finding.source !== expectedSource ||
      assessment.retained !== args.verify.findings.some((finding) => finding.id === canonical.id)
    )
      return reject(
        assessment.finding.source !== expectedSource ? "source mismatch" : "raw/canonical/assessed mapping",
      );
    const assessedResult = anchorFindingResult(assessment.finding, group.chunk);
    if (!("anchor" in assessedResult) || assessedResult.anchor.file !== canonicalAnchor.file)
      return reject("failure" in assessedResult ? assessedResult.failure : "range:sample-mismatch");
    const finding = gateDocumentation(assessment.finding, group);
    if (!finding) return reject("documentation binding");
    candidates.push({
      key,
      representativeId: canonical.id,
      groupId: group.groupId,
      chunk: group.chunk,
      tasks: group.tasks,
      finding: { ...finding, fingerprint: key },
      retained: assessment.retained,
      disposition: { source: disposition.source, verdict: disposition.verdict, reason: disposition.reason },
      samples: [...new Set(ordered.map((item) => item.identity.sample_index))].sort((a, b) => a - b),
      contributors: ordered.map((item) => item.raw_id),
    });
  }
  if (mapped.size !== raw.size) return reject("raw/canonical/assessed mapping");
  const usage = groupUsage(args.review.instances, group);
  if (!usage) return reject("usage");
  const documentation = documentationForGroup(
    args.verify.documentation?.candidates,
    group,
    [...raw.values()],
    candidates,
  );
  if (!documentation.accepted)
    return reject(`documentation coverage: ${documentation.code}` as FreshCacheRejection["reason"]);
  const binding = documentationCacheBinding(
    group.documentation?.projection,
    group.tasks.map((task) => task.task_id),
    group.reviewer,
  );
  const cached: CachedGroup = {
    version: CHUNK_CACHE_FORMAT_VERSION,
    sample_count: group.tasks.length,
    candidates: candidates.map(toCached),
    documentation: documentation.documentation,
    ...(binding ? { documentation_binding: binding } : {}),
  };
  const parsed = parseCachedGroup(cached);
  if (
    !parsed ||
    !validateCachedGroupCorrespondence(
      parsed,
      group.tasks.map((task) => task.task_id),
      group.documentation,
    )
  )
    return reject("raw/canonical/assessed mapping");
  return {
    accepted: true,
    value: {
      proposal: {
        chunk_key: group.key,
        repo: args.repoKey,
        run_id: args.runId,
        created_at: createdAt,
        group: parsed,
        usage,
        key_components: group.keyComponents,
      },
      candidates,
    },
  };
}

function emptyFresh(): FreshCacheGroups {
  return { proposals: [], candidates: [], rejections: [] };
}

function rejectedFresh(groups: LocalCacheGroup[], reason: FreshCacheRejection["reason"]): FreshCacheGroups {
  return {
    proposals: [],
    candidates: [],
    rejections: groups.map((group) => ({ groupId: group.groupId, reason })),
  };
}
function sameGroup(
  item: {
    reviewer: string;
    model: string;
    variant?: string;
    chunk_id: string;
    custom_agent_identity?: string;
  },
  group: LocalCacheGroup,
): boolean {
  return (
    item.reviewer === group.reviewer &&
    item.model === group.model &&
    (item.variant === undefined || item.variant === group.variant) &&
    item.chunk_id === group.chunk.chunk.id &&
    item.custom_agent_identity === group.tasks[0]?.custom_agent_identity
  );
}
function sameTask(task: ReviewTaskIdentity, group: LocalCacheGroup): boolean {
  return sameGroup(task, group) && group.tasks.some((expected) => sameIdentity(expected, task));
}
function sameIdentity(a: ReviewTaskIdentity, b: ReviewTaskIdentity): boolean {
  return (
    a.task_index === b.task_index &&
    a.sample_index === b.sample_index &&
    a.chunk_index === b.chunk_index &&
    a.reviewer === b.reviewer &&
    a.model === b.model &&
    (a.variant === b.variant || a.variant === undefined || b.variant === undefined) &&
    a.chunk_id === b.chunk_id &&
    a.custom_agent_identity === b.custom_agent_identity
  );
}
function completeMetadata(
  item: {
    complete: boolean;
    successful: boolean;
    expected_samples: number;
    terminal_samples: number;
    completed_samples: number;
    successful_samples: number;
  },
  group: LocalCacheGroup,
): boolean {
  return (
    item.complete &&
    item.successful &&
    item.expected_samples === group.tasks.length &&
    item.terminal_samples === group.tasks.length &&
    item.completed_samples === group.tasks.length &&
    item.successful_samples === group.tasks.length
  );
}
function completeObservations(observations: ReviewTaskObservation[], group: LocalCacheGroup): boolean {
  return (
    observations.length === group.tasks.length &&
    observations.every((item) => item.attempted && item.successful && !item.skipped) &&
    group.tasks.every((task) => observations.filter((item) => sameIdentity(item.identity, task)).length === 1)
  );
}
function end(finding: Finding): number {
  return finding.end_line ?? finding.line;
}
function validDisposition(value: VerifyDisposition | undefined): value is VerifyDisposition & {
  source: "memo" | "runner";
  verdict: "real" | "false" | "unsure";
  reason: string;
  line: number;
} {
  const line = value?.line;
  return (
    !!value &&
    (value.source === "memo" || value.source === "runner") &&
    value.successful &&
    value.cache_eligible &&
    (value.verdict === "real" || value.verdict === "false" || value.verdict === "unsure") &&
    !!value.reason &&
    line !== undefined &&
    Number.isSafeInteger(line) &&
    line > 0
  );
}
function terminalDrop(value: VerifyDisposition | undefined): boolean {
  return (
    !!value &&
    value.source === "runner" &&
    value.successful &&
    ((value.cache_eligible && value.verdict === "false") ||
      (!value.cache_eligible &&
        value.kind === "invalid" &&
        /^invalid verifier location: (missing file|line beyond EOF|end_line beyond EOF)$/.test(
          value.reason ?? "",
        )))
  );
}
function groupUsage(instances: ReviewerInstanceStats[] | undefined, group: LocalCacheGroup) {
  if (!instances) return null;
  const selected = group.tasks.map((task) =>
    instances.filter(
      (item) =>
        item.reviewer === task.reviewer &&
        item.chunk === task.chunk_index + 1 &&
        item.sample === task.sample_index + 1,
    ),
  );
  if (selected.some((items) => items.length !== 1 || !items[0]?.usage || items[0].usage_complete !== true))
    return null;
  const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
  for (const item of selected.flat()) {
    for (const key of Object.keys(usage) as (keyof typeof usage)[]) {
      const value = item.usage?.[key];
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        usage[key] > Number.MAX_SAFE_INTEGER - value
      )
        return null;
      usage[key] += value;
    }
  }
  return usage;
}
function toCached(candidate: FreshCacheCandidate): CachedCandidate {
  const { id: _id, line: _line, end_line: _end, seen_in: _seen, ...finding } = candidate.finding;
  const anchor = anchorFinding(candidate.finding, candidate.chunk);
  if (!anchor) throw new Error("anchored candidate required");
  return {
    canonical_finding_id: candidate.representativeId,
    finding,
    anchor,
    samples: candidate.samples.map((sample) =>
      candidate.tasks.findIndex((task) => task.sample_index === sample),
    ),
    disposition: candidate.disposition,
    contributors: [...candidate.contributors],
    retained: candidate.retained,
  };
}

function gateDocumentation(finding: Finding, group: LocalCacheGroup): Finding | undefined {
  return group.documentation
    ? gateChunkDocumentationFinding(finding, group.documentation, "canonical")
    : finding.rule_id?.startsWith("docs:")
      ? undefined
      : finding;
}

function documentationForGroup(
  candidates: ReadonlyArray<import("../stages/documentation.ts").DocumentationCandidateRecord> | undefined,
  group: LocalCacheGroup,
  raw: ReadonlyArray<{ finding: Finding; task: ReviewTaskIdentity }>,
  cached: readonly FreshCacheCandidate[],
): DocumentationResult {
  const reject = (code: DocumentationRejectionCode): DocumentationResult => ({ accepted: false, code });
  const tasks = new Set(group.tasks.map((task) => task.task_id));
  const expected = new Map(raw.map(({ finding, task }) => [`${finding.id}\u0000${task.task_id}`, finding]));
  if (expected.size !== raw.length) return reject("duplicate-occurrence");
  const projected = [];
  for (const candidate of candidates ?? []) {
    const occurrences = candidate.occurrences.filter((occurrence) => tasks.has(occurrence.task_id));
    if (!occurrences.length) continue;
    if (candidate.kind !== "repository_only") return reject("candidate-kind");
    if (!candidate.complete || candidate.claims.length) return reject("incomplete-coverage");
    if (
      !candidate.task_ids.length ||
      candidate.task_ids.some(
        (task) => !candidate.occurrences.some((occurrence) => occurrence.task_id === task),
      )
    )
      return reject("task-roster");
    projected.push({
      ...candidate,
      task_ids: occurrences.map((occurrence) => occurrence.task_id),
      occurrences,
    });
  }
  if (!expected.size && projected.length) return reject("unexpected-docs-for-zero");
  if (expected.size) {
    const covered = new Set<string>();
    for (const candidate of projected) {
      for (const occurrence of candidate.occurrences) {
        const key = `${occurrence.finding.id}\u0000${occurrence.task_id}`;
        if (occurrence.raw_id !== occurrence.finding.id) return reject("raw-id");
        if (!gateDocumentation(occurrence.finding, group)) return reject("raw-content");
        if (candidate.group_id !== inventoryGroupId(occurrence.finding)) return reject("raw-group");
        if (!expected.has(key)) return reject("raw-id");
        if (JSON.stringify(expected.get(key)) !== JSON.stringify(occurrence.finding))
          return reject("raw-content");
        if (covered.has(key)) return reject("duplicate-occurrence");
        covered.add(key);
      }
    }
    const persisted = new Set(cached.flatMap((candidate) => candidate.contributors ?? []));
    if (
      cached.some((candidate) => !candidate.contributors?.length) ||
      [...expected.values()].some((finding) => !persisted.has(finding.id))
    )
      return reject("persisted-contributor");
    if (covered.size !== expected.size) return reject("incomplete-coverage");
  }
  const digest = documentationPolicyDigest();
  return {
    accepted: true,
    documentation: {
      policy_digest: digest,
      inventory_prompt_digest: digest,
      task_ids: group.tasks.map((task) => task.task_id),
      zero_candidates: expected.size === 0,
      candidates: projected.map(
        ({
          candidate_id,
          group_id,
          digest,
          receipt_digest,
          canonical_finding_id,
          occurrences,
          kind,
          complete,
        }) => ({
          candidate_id,
          group_id,
          digest,
          receipt_digest,
          canonical_finding_id,
          occurrences,
          kind,
          complete,
        }),
      ),
    },
  };
}
