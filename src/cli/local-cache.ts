import type { ReviewChunk } from "../input/chunk.ts";
import {
  type CachedCandidate,
  type DocumentationCacheBinding,
  type RebasedCachedGroup,
  chunkCacheKey,
  chunkCacheKeyComponents,
  documentationCacheBinding,
  keyComponentsBucket,
  parseCachedGroup,
  rebaseCachedGroup,
  validateCachedGroupCorrespondence,
} from "../input/chunk-cache.ts";
import {
  type ChunkDocumentation,
  type DocumentationByChunk,
  gateChunkDocumentationFinding,
} from "../input/docs-drift.ts";
import {
  type InputPackContext,
  effectiveToolReadBudget,
  framedDigest,
  inputPackCacheParts,
  promptDigest,
} from "../input/pack.ts";
import type { FindingCacheRuns } from "../output/report.ts";
import type { ResolvedCustomAgent } from "../rules/custom-agents.ts";
import {
  type DocumentationContributor,
  type DocumentationInventoryResult,
  documentationCandidateDigest,
  documentationPolicyDigest,
  documentationReceiptDigest,
} from "../stages/documentation.ts";
import { canonicalFindingKey as equivalenceKey } from "../stages/finding-equivalence.ts";
import {
  type ReviewConfig,
  type ReviewFanoutOptions,
  type ReviewStageResult,
  type ReviewTaskIdentity,
  type ReviewTaskRoutingPlan,
  canonicalFindingKey,
  expectedSecurityLensSource,
  maintainabilityPromptDigest,
  normalizeSecurityLensFindings,
  relevantFindingTotal,
  reviewPromptDigest,
  securityLensPromptDigest,
} from "../stages/review.ts";
import { type VerifyStageResult, verifierPromptDigest } from "../stages/verify.ts";
import type { ChunkResult, StateDb, VerifiedChunkResultInput } from "../state/db.ts";
import type { CacheAccounting, CacheFailure, Finding, MatchedRule, ReviewInput } from "../types.ts";
import { freshEquivalenceEligibility } from "./finding-equivalence.ts";
import { abort, aborted, taskIdentityKey, validRunId } from "./local-cache-common.ts";
import { buildFreshCacheGroups } from "./local-cache-fresh.ts";

export { buildFreshCacheGroups } from "./local-cache-fresh.ts";

export type CacheState = Pick<
  StateDb,
  "getChunkResult" | "putVerifiedChunkResult" | "latestKeyComponentsByBucket"
>;

const validatedEquivalenceGroups = new WeakSet<RebasedCachedGroup>();

export interface CacheHit {
  key: string;
  row: ChunkResult;
  group: RebasedCachedGroup;
  tasks: ReviewTaskIdentity[];
}

export interface LocalCacheGroup {
  groupId: string;
  key: string;
  chunk: ReviewChunk;
  reviewer: ReviewTaskIdentity["reviewer"];
  model: string;
  verifierModel: string;
  variant: ReviewTaskIdentity["variant"];
  tasks: ReviewTaskIdentity[];
  engineDigest: string;
  keyComponents: import("../input/chunk-cache.ts").ChunkCacheKeyComponents;
  documentation?: ChunkDocumentation;
}

export interface LocalCachePlan {
  active: boolean;
  groups: LocalCacheGroup[];
  hits: CacheHit[];
  reusedTasks: ReviewTaskIdentity[];
  accounting: CacheAccounting;
}

export type BackendSignature = { backend: "direct"; digest: string | null; reason?: string };

export interface PrepareLocalCacheArgs {
  input: ReviewInput;
  repoKey: string;
  chunks: ReviewChunk[];
  reviewers: ReviewConfig[];
  rules: Map<string, MatchedRule[]>;
  context?: InputPackContext;
  customAgents?: readonly ResolvedCustomAgent[];
  documentationByChunk?: DocumentationByChunk;
  profile: NonNullable<ReviewFanoutOptions["profile"]> & { review_tests?: "full" | "cheap" | "skip" };
  profileName: string;
  routingPlan: ReviewTaskRoutingPlan;
  state?: CacheState;
  noCache?: boolean;
  fresh?: boolean;
  verifierModel: string;
  verifierEffort?: string;
  verifierEnabled?: boolean;
  /** PR graph availability/provenance; absent preserves existing local cache identities. */
  graphContextIdentity?: string;
  signatureFor?: (model: string, agent: string) => Promise<BackendSignature>;
  warn?: (message: string) => void;
  signal?: AbortSignal;
}

type Group = Omit<LocalCacheGroup, "key" | "engineDigest"> & { chunkKey: string };
const ORDINARY_CACHE_POLICY = "ordinary-representation-v1";

/** Classify codes only: exception text and names are never diagnostic data. */
export function cacheFailureCause(error: unknown): CacheFailure["cause"] {
  const codes: Record<string, CacheFailure["cause"]> = {
    SQLITE_BUSY: "busy",
    SQLITE_LOCKED: "locked",
    SQLITE_CONSTRAINT: "constraint",
    SQLITE_CORRUPT: "corrupt",
    SQLITE_NOTADB: "corrupt",
    SQLITE_READONLY: "readonly",
    SQLITE_IOERR: "io",
    EIO: "io",
    EACCES: "permission",
    EPERM: "permission",
    SQLITE_CANTOPEN: "unavailable",
    ENOENT: "unavailable",
  };
  try {
    const descriptor =
      error && typeof error === "object" ? Object.getOwnPropertyDescriptor(error, "code") : undefined;
    const code = descriptor && "value" in descriptor ? descriptor.value : undefined;
    if (typeof code !== "string") return "unknown";
    const sqlite = /^(SQLITE_[A-Z]+)(?:_[A-Z0-9]+)*$/.exec(code);
    const primary = sqlite?.[1] ?? code;
    return Object.hasOwn(codes, primary) ? (codes[primary] ?? "unknown") : "unknown";
  } catch {
    return "unknown";
  }
}

class CachePreparationFailure {
  constructor(
    readonly phase: CacheFailure["phase"],
    readonly error: unknown,
  ) {}
}
export async function prepareLocalCache(args: PrepareLocalCacheArgs): Promise<LocalCachePlan> {
  abort(args.signal);
  const taskPlan = {
    runnable: args.routingPlan.runnable.map(
      ({ runnable: _runnable, skip_reason: _skipReason, ...task }) => task,
    ),
  };
  if (args.noCache) return inactive("--no-cache", taskPlan.runnable);
  if (args.verifierEnabled === false) return inactive("verifier disabled", taskPlan.runnable);
  if (!args.state) return inactive("state unavailable", taskPlan.runnable);
  let warned = false;
  const unavailable = (reason: string) => {
    if (!warned) args.warn?.(`local cache: off (${reason})`);
    warned = true;
    return inactive(reason, taskPlan.runnable);
  };
  let phase: CacheFailure["phase"] = "group";
  try {
    const plan = taskPlan;
    abort(args.signal);
    const chunks = new Map(args.chunks.map((chunk) => [chunk.chunk.id, chunk]));
    const documentationByChunk = args.documentationByChunk;
    // Hunkless changes still run, but have no supported cache anchor/key representation.
    const groups = groupTasks(
      plan.runnable.filter(
        (task) =>
          !task.docs_contract && task.kind === "ordinary" && chunks.get(task.chunk_id)?.hunks.length !== 0,
      ),
    );
    if (groups.length === 0) return inactive("no cacheable reviewer tasks", plan.runnable);
    const signatureFor = args.signatureFor;
    if (!signatureFor) return unavailable("direct signature unavailable");
    phase = "signature";
    const backendSignatures = signatureFor
      ? new Map(
          await Promise.all(
            groups.map(async ({ groupId, tasks }) => {
              const task = tasks[0];
              if (!task) throw new Error("invalid cache group");
              return [groupId, await cacheSignature(signatureFor, task.model, args.verifierModel)] as const;
            }),
          ),
        )
      : null;
    const backendUnavailable = [...(backendSignatures?.values() ?? [])].find(
      (value) => !validDigest(value.digest),
    );
    if (backendUnavailable) return unavailable(backendUnavailable.reason ?? "backend signature unavailable");
    const active = await Promise.all(
      groups.map(async ({ groupId, tasks }) => {
        let groupPhase: CacheFailure["phase"] = "group";
        try {
          const task = tasks[0];
          const chunk = chunks.get(task?.chunk_id ?? "");
          const reviewer = task?.reviewer;
          if (!task || !chunk || !reviewer || task.kind !== "ordinary" || !complete(tasks))
            throw new Error("invalid cache group");
          const engine = backendSignatures?.get(groupId)?.digest;
          if (!engine) throw new Error("backend signature unavailable");
          const documentation = task.custom_agent_identity
            ? undefined
            : documentationByChunk?.get(chunk.chunk.id);
          const binding = documentation
            ? documentationCacheBinding(
                documentation.projection,
                tasks.map((item) => item.task_id),
                reviewer,
              )
            : undefined;
          const { customAgent: _sharedCustomAgent, ...sharedContext } = args.context ?? {};
          const matchedAgents = task.custom_agent_identity
            ? (args.customAgents ?? []).filter((agent) => agent.identity === task.custom_agent_identity)
            : [];
          if (
            task.custom_agent_identity &&
            (matchedAgents.length !== 1 ||
              (task.custom_agent_name !== undefined && task.custom_agent_name !== matchedAgents[0]?.name))
          )
            throw new Error("invalid cache group");
          const customAgent = matchedAgents[0];
          const context = {
            ...sharedContext,
            chunk,
            reviewer,
            ...(documentation ? { documentation: documentation.projection } : {}),
            ...(customAgent
              ? {
                  customAgent: {
                    identity: customAgent.identity,
                    name: customAgent.name,
                    instructions: customAgent.instructions,
                    custom_agents_hash: customAgent.custom_agents_hash,
                  },
                }
              : {}),
          };
          groupPhase = "pack";
          const parts = inputPackCacheParts(args.input, args.rules, {
            ...context,
            toolReadBudget: effectiveToolReadBudget(args.input, context, args.profile),
          });
          groupPhase = "key";
          const keyInput = {
            repo: args.repoKey,
            profile: args.profileName,
            reviewer,
            model: task.model,
            variant: task.variant,
            sample_count: tasks.length,
            rules_hash: promptDigest(parts.rules),
            learnings_hash: promptDigest(parts.learnings),
            agents_hash: promptDigest(parts.agents),
            policy_hash: promptDigest(
              parts.policy,
              reviewPromptDigest(),
              verifierPromptDigest(),
              engine,
              args.verifierModel,
              args.verifierEffort ?? "",
              roster(args),
              task.classification ?? "unknown",
              args.profile.review_tests ?? "cheap",
              ORDINARY_CACHE_POLICY,
              documentationPolicyDigest(),
              chunk.chunk.gate_treatment ?? "none",
              String(effectiveToolReadBudget(args.input, context, args.profile)),
              ...(task.security_lens ? [securityLensPromptDigest()] : []),
              ...(reviewer === "maintainability" ? [maintainabilityPromptDigest()] : []),
              ...(args.graphContextIdentity === undefined ? [] : [args.graphContextIdentity]),
            ),
            hunks: chunk.hunks,
            files: chunk.chunk.files,
            task_kind: task.kind,
            chunk_semantic_id: chunk.work?.semantic_id ?? chunk.chunk.id,
            representation_policy: ORDINARY_CACHE_POLICY,
            task_ids: tasks.map((item) => item.task_id),
            ...(binding ? { documentation_binding: binding } : {}),
            ...(customAgent
              ? {
                  custom_agent_identity: customAgent.identity,
                  custom_agents_hash: customAgent.custom_agents_hash,
                }
              : {}),
            policy_extras: {
              review_prompt: promptDigest(reviewPromptDigest()),
              verifier_prompt: promptDigest(verifierPromptDigest()),
              engine: promptDigest(engine),
              verifier_model: promptDigest(args.verifierModel),
              verifier_effort: promptDigest(args.verifierEffort ?? ""),
              roster: promptDigest(roster(args)),
              classification: promptDigest(task.classification ?? "unknown"),
              review_tests: promptDigest(args.profile.review_tests ?? "cheap"),
              representation: promptDigest(ORDINARY_CACHE_POLICY),
              documentation_policy: promptDigest(documentationPolicyDigest()),
              gate_treatment: promptDigest(chunk.chunk.gate_treatment ?? "none"),
              tool_budget: promptDigest(String(effectiveToolReadBudget(args.input, context, args.profile))),
              security_lens: promptDigest(task.security_lens ? securityLensPromptDigest() : ""),
              ...(reviewer === "maintainability"
                ? { maintainability_prompt: promptDigest(maintainabilityPromptDigest()) }
                : {}),
              custom_agent: promptDigest(customAgent?.identity ?? "", customAgent?.custom_agents_hash ?? ""),
              documentation_binding: promptDigest(binding?.digest ?? ""),
              ...(args.graphContextIdentity === undefined
                ? {}
                : { graph_context: promptDigest(args.graphContextIdentity) }),
            },
          } as const;
          return {
            groupId,
            chunk,
            reviewer,
            model: task.model,
            verifierModel: args.verifierModel,
            variant: task.variant,
            tasks,
            keyComponents: chunkCacheKeyComponents(keyInput, parts.policy_parts),
            ...(documentation ? { documentation } : {}),
            chunkKey: chunkCacheKey(keyInput),
            engineDigest: engine,
          } satisfies Group & { engineDigest: string };
        } catch (error) {
          throw new CachePreparationFailure(groupPhase, error);
        }
      }),
    );
    abort(args.signal);
    const out: LocalCachePlan = {
      active: true,
      groups: active.map((group) => ({
        groupId: group.groupId,
        key: group.chunkKey,
        chunk: group.chunk,
        reviewer: group.reviewer,
        model: group.model,
        verifierModel: group.verifierModel,
        variant: group.variant,
        tasks: group.tasks,
        engineDigest: group.engineDigest,
        keyComponents: group.keyComponents,
        ...(group.documentation ? { documentation: group.documentation } : {}),
      })),
      hits: [],
      reusedTasks: [],
      accounting: {
        cache: {
          status: "active",
          reason: null,
          reused: 0,
          total: new Set(active.map((group) => group.chunk.chunk.id)).size,
        },
        tasks_reused: 0,
        tasks_total: plan.runnable.length,
      },
    };
    if (args.fresh) return out;
    const misses: Array<{ group: Group; row: ChunkResult | null; unusable: boolean }> = [];
    for (const group of active) {
      abort(args.signal);
      phase = "lookup";
      const row = args.state.getChunkResult(args.repoKey, group.chunkKey);
      abort(args.signal);
      phase = "rebase";
      const cached = boundGroup(row, group, args.repoKey);
      const rebased = cached && rebaseCachedGroup(cached, group.chunk);
      const gated = rebased && gateCachedDocumentation(rebased, group);
      if (!row || !gated || duplicateFingerprints(gated)) misses.push({ group, row, unusable: !!row });
      else {
        validatedEquivalenceGroups.add(gated);
        out.hits.push({ key: group.chunkKey, row, group: gated, tasks: group.tasks });
      }
    }
    const missComponents: string[] = [];
    if (misses.length) {
      try {
        const baselines = args.state.latestKeyComponentsByBucket(args.repoKey);
        for (const miss of misses)
          if (miss.unusable) missComponents.push("row unusable");
          else {
            const previous = baselines.get(keyComponentsBucket(miss.group.keyComponents));
            missComponents.push(
              ...(previous ? diffKeyComponents(previous, miss.group.keyComponents) : ["no prior row"]),
            );
          }
      } catch {
        missComponents.push(...misses.map(() => "diagnostics unavailable"));
      }
    }
    abort(args.signal);
    out.reusedTasks = out.hits.flatMap((hit) => hit.tasks).sort((a, b) => a.task_index - b.task_index);
    const hitIds = new Set(
      out.hits.map((hit) => active.find((group) => group.chunkKey === hit.key)?.groupId),
    );
    const reused = new Set(
      active
        .filter((group) =>
          active
            .filter((other) => other.chunk.chunk.id === group.chunk.chunk.id)
            .every((other) => hitIds.has(other.groupId)),
        )
        .map((group) => group.chunk.chunk.id),
    ).size;
    out.accounting = {
      cache: {
        status: "active",
        reason: out.hits.length ? null : "no prior results for this profile/model",
        reused,
        total: new Set(active.map((group) => group.chunk.chunk.id)).size,
        miss_components: count(missComponents),
      },
      tasks_reused: out.reusedTasks.length,
      tasks_total: plan.runnable.length,
    };
    return out;
  } catch (error) {
    const original = error instanceof CachePreparationFailure ? error.error : error;
    if (aborted(args.signal, original)) throw original;
    const failure: CacheFailure = {
      phase: error instanceof CachePreparationFailure ? error.phase : phase,
      cause: cacheFailureCause(original),
    };
    const out = unavailable("backend failure");
    out.accounting.cache.failure = failure;
    return out;
  }
}

export interface FreshCacheCandidate {
  key: string;
  groupId: string;
  representativeId: string;
  chunk: ReviewChunk;
  tasks: ReviewTaskIdentity[];
  finding: Finding;
  retained: boolean;
  disposition: CachedCandidate["disposition"];
  samples: number[];
  contributors: string[];
}

export interface BuildFreshCacheGroupsArgs {
  plan: LocalCachePlan;
  input: ReviewInput;
  repoKey: string;
  runId: string;
  review: ReviewStageResult;
  verify: VerifyStageResult;
  executionSignatureFor?: PrepareLocalCacheArgs["signatureFor"];
  createdAt?: string;
  documentationByChunk?: DocumentationByChunk;
  signal?: AbortSignal;
}

export interface FreshCacheRejection {
  groupId: string;
  reason:
    | "attribution unavailable"
    | "dispositions unavailable"
    | "created_at invalid"
    | "run_id invalid"
    | "group build failure"
    | "attribution/task membership"
    | "sample completeness"
    | "source mismatch"
    | "backend signature invalid"
    | "usage"
    | "fingerprint"
    | "anchor:outside-hunks"
    | "anchor:ambiguous-hunk"
    | "range:sample-mismatch"
    | "rebase"
    | "backend failure"
    | "raw/canonical/assessed mapping"
    | "documentation binding";
}

export interface FreshCacheGroups {
  proposals: VerifiedChunkResultInput[];
  candidates: FreshCacheCandidate[];
  rejections: FreshCacheRejection[];
}

export interface CompleteLocalCacheArgs extends BuildFreshCacheGroupsArgs {
  profile: NonNullable<ReviewFanoutOptions["profile"]>;
}

export interface LocalCacheCompletion {
  equivalenceEligibility?: Map<string, import("../stages/finding-equivalence.ts").EquivalenceEligibility>;
  findings: Finding[];
  cacheRuns: FindingCacheRuns;
  attributions: Map<string, string>;
  proposals: VerifiedChunkResultInput[];
  rejections: FreshCacheRejection[];
  documentation?: DocumentationInventoryResult;
}

function laneOf(task?: Pick<ReviewTaskIdentity, "custom_agent_identity">): string {
  return task?.custom_agent_identity ?? "built-in";
}

type CompletionRecord = {
  key: string;
  finding: Finding;
  retained: boolean;
  fresh: boolean;
  reviewer: ReviewTaskIdentity["reviewer"];
  lane: string;
  taskIds: Set<string>;
  taskIndex: number;
  candidateOrder: number;
  createdAt: number;
  runId?: string;
  chunkId: string;
  equivalence?: import("../stages/finding-equivalence.ts").EquivalenceEligibility | undefined;
};

export async function completeLocalCache(args: CompleteLocalCacheArgs): Promise<LocalCacheCompletion> {
  abort(args.signal);
  const attributions = new Map(
    args.verify.findings.flatMap((finding) => {
      const chunk = args.review.attributions.get(finding.id)?.chunk_id;
      return chunk ? [[finding.id, chunk] as const] : [];
    }),
  );
  const current = args.verify.findings;
  const equivalenceEligibility = freshEquivalenceEligibility(args.verify, args.review);
  const rejectedKeys = new Set<string>();
  for (const representative of args.review.findings) {
    const disposition = args.verify.dispositions?.[representative.id];
    const rejected =
      disposition?.source === "runner" &&
      disposition.successful &&
      ((disposition.cache_eligible && disposition.verdict === "false") ||
        (!disposition.cache_eligible &&
          disposition.kind === "invalid" &&
          /^invalid verifier location: (missing file|line beyond EOF|end_line beyond EOF)$/.test(
            disposition.reason ?? "",
          )));
    if (!rejected) continue;
    try {
      const key = await canonicalFindingKey(args.input, representative, args.repoKey);
      abort(args.signal);
      if (typeof key === "string" && /^[a-f0-9]{40}$/.test(key)) rejectedKeys.add(key);
    } catch (error) {
      if (aborted(args.signal, error)) throw error;
    }
  }
  if (!args.plan.active)
    return {
      findings: current,
      equivalenceEligibility,
      cacheRuns: new Map(),
      attributions,
      proposals: [],
      rejections: [],
    };
  const fresh = await buildFreshCacheGroups(args);
  abort(args.signal);
  const records: CompletionRecord[] = [];
  for (const hit of args.plan.hits) {
    const createdAt = Date.parse(hit.row.created_at);
    if (Number.isNaN(createdAt)) continue;
    for (const [candidateOrder, candidate] of hit.group.candidates.entries()) {
      const candidateTasks = /^[a-f0-9]{40}$/.test(candidate.finding.fingerprint ?? "")
        ? tasksForSamples(hit.tasks, candidate.samples)
        : null;
      if (!candidateTasks || rejectedKeys.has(candidate.finding.fingerprint ?? "")) continue;
      const finding = normalizeSecurityLensFindings(
        [candidate.finding],
        candidateTasks.some((task) => task.security_lens === true),
      )[0] as Finding;
      const key = finding.fingerprint;
      const tasks = candidateTasks;
      if (!key || !tasks || rejectedKeys.has(key)) continue;
      records.push({
        key,
        finding,
        retained: candidate.retained,
        fresh: false,
        reviewer: hit.tasks[0]?.reviewer ?? (candidate.finding.source as ReviewTaskIdentity["reviewer"]),
        lane: laneOf(hit.tasks[0]),
        taskIds: new Set(tasks.map(taskIdentityKey)),
        taskIndex: tasks[0]?.task_index ?? Number.MAX_SAFE_INTEGER,
        candidateOrder,
        createdAt,
        runId: hit.row.run_id,
        chunkId: hit.tasks[0]?.chunk_id ?? "",
        ...(validatedEquivalenceGroups.has(hit.group) &&
        candidate.retained &&
        candidate.disposition?.verdict === "real" &&
        finding.verdict === "real" &&
        candidate.disposition.reason === finding.verifier_reason
          ? {
              equivalence: {
                source: candidate.disposition.source,
                verdict: "real" as const,
                cacheValidated: true,
                retained: true,
                contributors: tasks.map((task) => ({
                  identity: task.task_id,
                  ...(task.custom_agent_name ? { customAgentName: task.custom_agent_name } : {}),
                })),
                contributorsComplete:
                  !!candidate.contributors?.length && candidate.contributors.length === tasks.length,
              },
            }
          : {}),
      });
    }
  }
  for (const candidate of fresh.candidates) {
    records.push({
      key: candidate.key,
      finding: {
        ...(normalizeSecurityLensFindings(
          [candidate.finding],
          candidate.tasks.some((task) => task.security_lens === true),
        )[0] ?? candidate.finding),
        id: candidate.representativeId,
      },
      retained: candidate.retained,
      fresh: true,
      reviewer: candidate.tasks[0]?.reviewer ?? (candidate.finding.source as ReviewTaskIdentity["reviewer"]),
      lane: laneOf(candidate.tasks[0]),
      taskIds: new Set(candidate.tasks.map(taskIdentityKey)),
      taskIndex: candidate.tasks[0]?.task_index ?? Number.MAX_SAFE_INTEGER,
      candidateOrder: 0,
      createdAt: Number.MAX_SAFE_INTEGER,
      chunkId: candidate.tasks[0]?.chunk_id ?? "",
      equivalence: (() => {
        const assessed = args.verify.findings.find(
          (f) =>
            f.id === candidate.representativeId &&
            equivalenceKey({ ...f, fingerprint: candidate.key }) === equivalenceKey(candidate.finding),
        );
        return assessed ? equivalenceEligibility.get(equivalenceKey(assessed)) : undefined;
      })(),
    });
  }
  const best = new Map<string, CompletionRecord>();
  for (const record of records.sort(compareRecords)) {
    const key = [record.key, record.lane].join("\0");
    if (!best.has(key)) best.set(key, record);
  }
  const winners = [...best.values()]
    .filter((record) => record.retained)
    .sort((a, b) => a.taskIndex - b.taskIndex || a.candidateOrder - b.candidateOrder);
  const allTasks = args.plan.groups.flatMap((group) =>
    group.tasks.map((task) => ({
      reviewer: { source: task.reviewer, model: task.model, variant: task.variant },
      ...(task.security_lens ? { security_lens: true } : {}),
      chunk: group.chunk,
      ...(task.custom_agent_identity ? { customAgent: { identity: task.custom_agent_identity } } : {}),
    })),
  );
  const cacheRuns: Map<string, string> = new Map();
  const cachedFindings = winners.map((winner) => {
    const observations = new Set(
      records
        .filter(
          (record) =>
            record.key === winner.key &&
            record.lane === winner.lane &&
            record.finding.source === winner.finding.source,
        )
        .flatMap((record) => [...record.taskIds]),
    );
    const total = relevantFindingTotal(allTasks, args.profile, winner.finding, winner.lane);
    if (observations.size < 1 || total < 1 || observations.size > total)
      throw new Error("invalid cache observation count");
    if (!winner.fresh) attributions.set(winner.finding.id, winner.chunkId);
    if (winner.runId) cacheRuns.set(winner.finding.id, winner.runId);
    // Evidence belongs only to this exact winning record, never another record with the same fingerprint.
    const key = equivalenceKey(winner.finding);
    equivalenceEligibility.delete(key);
    if (winner.equivalence) equivalenceEligibility.set(key, winner.equivalence);
    return { ...winner.finding, seen_in: { count: observations.size, total } };
  });
  const freshRepresentativeIds = new Set(
    winners.filter((winner) => winner.fresh).map((winner) => winner.finding.id),
  );
  const documentationCandidates = args.plan.hits.flatMap((hit) =>
    (hit.group.documentation?.candidates ?? []).flatMap((candidate) => {
      const fingerprint = hit.group.candidates.find(
        (item) => item.canonical_finding_id === candidate.canonical_finding_id,
      )?.finding.fingerprint;
      const finding = winners.find(
        (winner) => winner.key === fingerprint && winner.lane === laneOf(hit.tasks[0]),
      )?.finding;
      return finding
        ? [
            {
              ...candidate,
              canonical_finding_id: finding.id,
              finding,
              digest: documentationCandidateDigest(finding),
              receipt_digest: documentationReceiptDigest(finding),
              task_ids: uniqueSorted(candidate.occurrences.map((occurrence) => occurrence.task_id)),
              claims: [],
            },
          ]
        : [];
    }),
  );
  const reconstructed = [...current.filter((f) => !freshRepresentativeIds.has(f.id)), ...cachedFindings];
  const reconstructedKeys = new Set(reconstructed.map(equivalenceKey));
  const documentation = documentationCandidates.length
    ? documentationInventory(documentationCandidates)
    : undefined;
  return {
    findings: reconstructed,
    cacheRuns,
    attributions,
    proposals: fresh.proposals,
    rejections: fresh.rejections,
    equivalenceEligibility: new Map(
      [...equivalenceEligibility].filter(([key]) => reconstructedKeys.has(key)),
    ),
    ...(documentation ? { documentation } : {}),
  };
}

export interface PersistLocalCacheArgs {
  plan: LocalCachePlan;
  completion: Pick<LocalCacheCompletion, "proposals"> & Partial<Pick<LocalCacheCompletion, "rejections">>;
  executionSignatureFor?: PrepareLocalCacheArgs["signatureFor"];
  state: CacheState;
  repoKey: string;
  runId: string;
  createdAt: string;
  signatureFor?: (model: string, agent: string) => Promise<BackendSignature>;
  warn?: (message: string) => void;
  signal?: AbortSignal;
}

/** Fails closed per malformed group while retaining independent valid writes; aborts rethrow. */
export async function persistLocalCache(args: PersistLocalCacheArgs): Promise<CacheAccounting> {
  if (!args.plan.active) return cacheAccounting(args.plan);
  abort(args.signal);
  const hits = new Set(args.plan.hits.map((hit) => hit.key));
  const groups = args.plan.groups.filter((group) => !hits.has(group.key));
  if (!groups.length) return cacheAccounting(args.plan);
  const proposals = new Map<string, VerifiedChunkResultInput>();
  const inputRejections = new Map<string, string>(
    (args.completion.rejections ?? []).map((rejection) => [rejection.groupId, rejection.reason]),
  );
  const allowedKeys = new Set(groups.map((group) => group.key));
  let unknownProposals = 0;
  const duplicateKeys = new Set(
    groups
      .filter((group, index) => groups.findIndex((other) => other.key === group.key) !== index)
      .map((group) => group.key),
  );
  for (const proposal of args.completion.proposals) {
    if (!allowedKeys.has(proposal.chunk_key)) {
      unknownProposals++;
      continue;
    }
    if (proposals.has(proposal.chunk_key)) duplicateKeys.add(proposal.chunk_key);
    else proposals.set(proposal.chunk_key, proposal);
  }
  if (unknownProposals)
    args.warn?.(
      `local cache: rejected ${unknownProposals} unplanned proposal${unknownProposals === 1 ? "" : "s"}`,
    );
  const rejections = new Map<string, string>();
  let failure: CacheFailure | undefined;
  const accepted: Array<[LocalCacheGroup, VerifiedChunkResultInput]> = [];
  for (const group of groups) {
    const proposal = proposals.get(group.key);
    const mismatch =
      inputRejections.get(group.groupId) ??
      (duplicateKeys.has(group.key) ? "proposal mismatch: duplicate chunk_key" : null) ??
      (!proposal
        ? "proposal mismatch: missing"
        : proposal.repo !== args.repoKey
          ? "proposal mismatch: repository"
          : proposal.run_id !== args.runId
            ? "proposal mismatch: run_id"
            : proposal.created_at !== args.createdAt
              ? "proposal mismatch: created_at"
              : proposal.group.sample_count !== group.tasks.length
                ? "proposal mismatch: sample_count"
                : !sameDocumentationBinding(
                      proposal.group.documentation_binding,
                      documentationCacheBinding(
                        group.documentation?.projection,
                        group.tasks.map((task) => task.task_id),
                        group.reviewer,
                      ),
                    )
                  ? "proposal mismatch: documentation"
                  : !rebaseCachedGroup(proposal.group, group.chunk)
                    ? "rebase"
                    : null);
    if (mismatch || !proposal) rejections.set(group.groupId, mismatch ?? "proposal mismatch: missing");
    else accepted.push([group, proposal]);
  }
  if (accepted.length && !args.signatureFor) {
    for (const [group] of accepted) rejections.set(group.groupId, "direct signature unavailable");
  } else if (accepted.length && args.signatureFor) {
    const signatureFor = args.signatureFor;
    for (const [group, proposal] of accepted) {
      let phase: CacheFailure["phase"] = "signature";
      try {
        const signature = await cacheSignature(signatureFor, group.model, group.verifierModel);
        const execution = args.executionSignatureFor
          ? await cacheSignature(args.executionSignatureFor, group.model, group.verifierModel)
          : signature;
        const reason = !validDigest(signature.digest)
          ? (signature.reason ?? "backend signature unavailable")
          : group.engineDigest !== signature.digest || group.engineDigest !== execution.digest
            ? "backend signature invalid"
            : null;
        if (reason) rejections.set(group.groupId, reason);
        else {
          phase = "write";
          args.state.putVerifiedChunkResult(proposal);
        }
        abort(args.signal);
      } catch (error) {
        if (aborted(args.signal, error)) throw error;
        failure ??= { phase, cause: cacheFailureCause(error) };
        rejections.set(group.groupId, "backend failure");
      }
    }
  }
  const rejected = rejections.size;
  const written = groups.length - rejected;
  const accounting = cacheAccounting(args.plan);
  const status = written ? (rejected ? "partial" : "written") : "skipped";
  return {
    ...accounting,
    cache: {
      ...accounting.cache,
      status,
      reason: status === "skipped" && rejections.size === 1 ? ([...rejections.values()][0] ?? null) : null,
      written,
      rejected,
      rejections: count([...rejections.values()]),
      ...(failure ? { failure } : {}),
    },
  };
}

function count(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}
export function diffKeyComponents(
  previous: import("../input/chunk-cache.ts").ChunkCacheKeyComponents,
  current: import("../input/chunk-cache.ts").ChunkCacheKeyComponents,
): string[] {
  const names = [
    "rules_hash",
    "learnings_hash",
    "agents_hash",
    "task_kind",
    "chunk_semantic_id",
    "representation_policy",
    "sample_count",
    "task_ids",
    "hunk_hashes",
  ] as const;
  const changes = [
    ...names.filter((name) => JSON.stringify(previous[name]) !== JSON.stringify(current[name])),
    ...Object.keys(current.policy_parts)
      .filter((name) => previous.policy_parts[name] !== current.policy_parts[name])
      .map((name) => `policy_parts.${name}`),
    ...Object.keys(current.policy_extras)
      .filter((name) => previous.policy_extras?.[name] !== current.policy_extras[name])
      .map((name) => `policy_extras.${name}`),
  ].sort();
  return changes.length ? changes : ["unexplained"];
}

function cacheAccounting(plan: LocalCachePlan): CacheAccounting {
  return plan.accounting;
}

export async function cacheSignature(
  signatureFor: NonNullable<PrepareLocalCacheArgs["signatureFor"]>,
  reviewerModel: string,
  verifierModel: string,
): Promise<{ digest: string | null; reason: string | null }> {
  const [reviewer, verifier] = await Promise.all([
    signatureFor(reviewerModel, "reviewer"),
    signatureFor(verifierModel, "verifier"),
  ]);
  if (!validDigest(reviewer.digest) || !validDigest(verifier.digest))
    return {
      digest: null,
      reason:
        safeSignatureReason(reviewer.reason) ??
        safeSignatureReason(verifier.reason) ??
        "backend signature unavailable",
    };
  return {
    digest: framedDigest("backend-pair", [
      Buffer.from(reviewer.backend),
      Buffer.from(reviewer.digest),
      Buffer.from(verifier.backend),
      Buffer.from(verifier.digest),
    ]),
    reason: null,
  };
}

function safeSignatureReason(reason: string | undefined): string | null {
  if (!reason || reason.length > 120 || hasControlCharacter(reason)) return null;
  if (/\b(?:api[_-]?key|bearer|token|secret|password)\b|\b[A-Z_][A-Z0-9_]*=/.test(reason)) return null;
  return reason === "direct signature unavailable" ? reason : null;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0);
    return code !== undefined && (code <= 0x1f || (code >= 0x7f && code <= 0x9f));
  });
}

function tasksForSamples(tasks: ReviewTaskIdentity[], samples: number[]): ReviewTaskIdentity[] | null {
  const mapped = samples.map((sample) => tasks[sample]);
  return mapped.every((task): task is ReviewTaskIdentity => !!task) ? mapped : null;
}

function compareRecords(a: CompletionRecord, b: CompletionRecord): number {
  return (
    a.key.localeCompare(b.key) ||
    a.lane.localeCompare(b.lane) ||
    Number(b.fresh) - Number(a.fresh) ||
    b.createdAt - a.createdAt ||
    a.taskIndex - b.taskIndex ||
    a.candidateOrder - b.candidateOrder
  );
}

function inactive(reason: string, tasks: ReviewTaskIdentity[] = []): LocalCachePlan {
  return {
    active: false,
    groups: [],
    hits: [],
    reusedTasks: [],
    accounting: {
      cache: {
        status: "off",
        reason,
        reused: 0,
        total: new Set(tasks.filter((task) => task.kind === "ordinary").map((task) => task.chunk_id)).size,
      },
      tasks_reused: 0,
      tasks_total: tasks.length,
    },
  };
}

function groupTasks(tasks: ReviewTaskIdentity[]): { groupId: string; tasks: ReviewTaskIdentity[] }[] {
  return tasks.map((task) => ({ groupId: taskIdentityKey(task), tasks: [task] }));
}

function complete(tasks: ReviewTaskIdentity[]): boolean {
  return tasks.length === 1;
}

function validDigest(value: string | null): value is string {
  return /^[a-f0-9]{64}$/.test(value ?? "");
}

function boundGroup(row: ChunkResult | null, group: Group, repoKey: string) {
  if (
    !row ||
    row.chunk_key !== group.chunkKey ||
    row.repo !== repoKey ||
    !validRunId(row.run_id) ||
    row.group.sample_count !== group.tasks.length
  )
    return null;
  const cached = parseCachedGroup(row.group);
  const binding = documentationCacheBinding(
    group.documentation?.projection,
    group.tasks.map((task) => task.task_id),
    group.reviewer,
  );
  if (
    !cached ||
    cached.sample_count !== group.tasks.length ||
    cached.documentation?.policy_digest !== documentationPolicyDigest() ||
    cached.documentation.inventory_prompt_digest !== documentationPolicyDigest() ||
    !sameDocumentationBinding(cached.documentation_binding, binding)
  )
    return null;
  return cached.candidates.every(
    (candidate) =>
      expectedSecurityLensSource(
        group.reviewer,
        candidate.finding.kind,
        group.tasks.some((task) => task.security_lens === true),
      ) === candidate.finding.source,
  ) &&
    validateCachedGroupCorrespondence(
      cached,
      group.tasks.map((task) => task.task_id),
      group.documentation,
    )
    ? cached
    : null;
}

function sameDocumentationBinding(
  left: DocumentationCacheBinding | undefined,
  right: DocumentationCacheBinding | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function gateCachedDocumentation(group: RebasedCachedGroup, cache: Group): RebasedCachedGroup | null {
  const candidates = group.candidates.map((candidate) => {
    const finding = gateDocumentation(candidate.finding, cache);
    return finding ? { ...candidate, finding } : null;
  });
  return candidates.every((candidate) => candidate)
    ? { ...group, candidates: candidates as typeof group.candidates }
    : null;
}

function gateDocumentation(finding: Finding, group: Pick<LocalCacheGroup, "documentation">) {
  return group.documentation
    ? gateChunkDocumentationFinding(finding, group.documentation, "canonical")
    : finding.rule_id?.startsWith("docs:")
      ? undefined
      : finding;
}

function duplicateFingerprints(group: RebasedCachedGroup): boolean {
  const fingerprints = group.candidates.map((candidate) => candidate.finding.fingerprint);
  return fingerprints.some(
    (fingerprint, index) =>
      !/^[a-f0-9]{40}$/.test(fingerprint ?? "") || fingerprints.indexOf(fingerprint) !== index,
  );
}

function roster(args: PrepareLocalCacheArgs): string {
  return JSON.stringify(
    args.reviewers.map((reviewer) => [
      reviewer.source,
      reviewer.model,
      reviewer.variant,
      !!reviewer.required,
      args.profile.samples[reviewer.source],
    ]),
  );
}

export function documentationContributors(review: ReviewStageResult): DocumentationContributor[] {
  const unknown = (finding: Finding, raw_id = "", task_id = ""): DocumentationContributor => ({
    task_id,
    raw_id,
    canonical_finding_id: finding.id,
    finding,
    ineligible: true,
  });
  if (!review.attribution) return review.findings.map((finding) => unknown(finding));
  return review.findings.flatMap((finding) => {
    const contributors = review.attribution?.contributors[finding.id] ?? [];
    if (!contributors.length) return [unknown(finding)];
    return contributors.map((contributor) => {
      const raw = review.attribution?.observations
        .find((observation) => observation.identity.task_id === contributor.identity.task_id)
        ?.findings.find((candidate) => candidate.id === contributor.raw_id);
      return raw
        ? {
            task_id: contributor.identity.task_id,
            raw_id: contributor.raw_id,
            canonical_finding_id: finding.id,
            finding: raw,
            canonical_finding: finding,
          }
        : unknown(finding, contributor.raw_id, contributor.identity.task_id);
    });
  });
}

export function withVerifiedDocumentation(
  documentation: DocumentationInventoryResult,
  verified: VerifyStageResult,
): DocumentationInventoryResult | undefined {
  const updates = verified.documentation;
  if (!updates) return documentation;
  const originals = new Map(documentation.candidates.map((candidate) => [candidate.candidate_id, candidate]));
  const findings = new Map(verified.findings.map((finding) => [finding.id, finding]));
  const updateCandidates = updates.candidates ?? [];
  const claims = documentation.claims;
  const evidence = documentation.evidence;
  const links = documentation.links;
  const assessments = updates.assessments ?? documentation.assessments;
  const seen = new Set<string>();
  for (const update of updateCandidates) {
    const original = originals.get(update.candidate_id);
    if (!original || seen.has(update.candidate_id) || !sameInventoryCandidate(original, update))
      return undefined;
    seen.add(update.candidate_id);
  }
  if (
    !sameIdentitySet(documentation.claims, claims, (item) => item.claim_id) ||
    !sameIdentitySet(documentation.evidence, evidence, (item) => item.evidence_id) ||
    !sameIdentitySet(documentation.links, links, (item) => `${item.claim_id}\0${item.evidence_id}`) ||
    !validAssessments(assessments, documentation.claims)
  )
    return undefined;
  const candidates = documentation.candidates.map((original) => {
    const update = updateCandidates.find((item) => item.candidate_id === original.candidate_id);
    if (!update) return original;
    const selected = findings.get(update.canonical_finding_id) ?? findings.get(update.finding.id);
    if (selected && !sameFinalFinding(selected, update.finding)) return undefined;
    const finding = selected ?? update.finding;
    return {
      ...original,
      finding,
      digest: documentationCandidateDigest(finding),
      receipt_digest: documentationReceiptDigest(finding),
    };
  });
  if (candidates.some((candidate) => !candidate)) return undefined;
  return {
    ...documentation,
    candidates: candidates as DocumentationInventoryResult["candidates"],
    assessments,
  };
}

export type DocumentationMerge =
  | { status: "absent" }
  | { status: "invalid" }
  | { status: "valid"; value: DocumentationInventoryResult };

export function mergeDocumentation(
  ...values: ReadonlyArray<DocumentationInventoryResult | undefined>
): DocumentationMerge {
  const present = values
    .filter((value): value is DocumentationInventoryResult => value !== undefined)
    .map(rebaseDocumentationCandidateIds);
  const first = present[0];
  if (!first) return { status: "absent" };
  const merge = <T>(items: readonly T[], key: (item: T) => string): T[] | undefined => {
    const merged = new Map<string, T>();
    for (const item of items) {
      const id = key(item);
      const prior = merged.get(id);
      if (prior && !sameValue(prior, item)) return undefined;
      merged.set(id, item);
    }
    return [...merged.values()];
  };
  const candidates = merge(
    present.flatMap((value) => value.candidates),
    inventoryCandidateIdentity,
  );
  const claims = merge(
    present.flatMap((value) => value.claims),
    (item) => item.claim_id,
  );
  const assessments = merge(
    present.flatMap((value) => value.assessments),
    (item) => item.claim_id,
  );
  const evidence = merge(
    present.flatMap((value) => value.evidence),
    (item) => item.evidence_id,
  );
  const links = merge(
    present.flatMap((value) => value.links),
    (item) => `${item.claim_id}\0${item.evidence_id}`,
  );
  if (!candidates || !claims || !assessments || !evidence || !links) return { status: "invalid" };
  const usage = present.reduce(
    (total, value) => ({
      input: total.input + value.usage.input,
      cache_read: total.cache_read + value.usage.cache_read,
      cache_write: total.cache_write + value.usage.cache_write,
      output: total.output + value.usage.output,
      reasoning: total.reasoning + value.usage.reasoning,
      turns: total.turns + value.usage.turns,
    }),
    { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
  );
  const task_counts = present.reduce(
    (total, value) => ({
      planned: total.planned + value.task_counts.planned,
      completed: total.completed + value.task_counts.completed,
      successful: total.successful + value.task_counts.successful,
      failed: total.failed + value.task_counts.failed,
    }),
    { planned: 0, completed: 0, successful: 0, failed: 0 },
  );
  const http = present.reduce(
    (total, value) => ({
      attempted: total.attempted + value.http.attempted,
      deduped: total.deduped + value.http.deduped,
      failures: total.failures + value.http.failures,
      omitted: total.omitted + value.http.omitted,
      unusable: total.unusable + value.http.unusable,
    }),
    { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
  );
  return {
    status: "valid",
    value: {
      ...first,
      candidates,
      claims,
      assessments,
      evidence,
      links,
      conflicting_evidence_ids: uniqueSorted(present.flatMap((value) => value.conflicting_evidence_ids)),
      usage,
      tokens_est: present.reduce((total, value) => total + value.tokens_est, 0),
      usageComplete: present.every((value) => value.usageComplete),
      task_counts,
      http,
      complete: present.every((value) => value.complete),
      suppression_reasons: uniqueSorted(present.flatMap((value) => value.suppression_reasons)),
    },
  };

  function inventoryCandidateIdentity(
    item: Pick<DocumentationInventoryResult["candidates"][number], "group_id" | "digest">,
  ) {
    return `${item.group_id}\0${item.digest}`;
  }

  function rebaseDocumentationCandidateIds(
    value: DocumentationInventoryResult,
  ): DocumentationInventoryResult {
    const ids = new Map(
      value.candidates.map((candidate) => [candidate.candidate_id, inventoryCandidateIdentity(candidate)]),
    );
    const rebase = (candidate_id: string) => ids.get(candidate_id) ?? candidate_id;
    return {
      ...value,
      candidates: value.candidates.map((candidate) => ({
        ...candidate,
        candidate_id: rebase(candidate.candidate_id),
        claims: candidate.claims.map((claim) => ({ ...claim, candidate_id: rebase(claim.candidate_id) })),
      })),
      claims: value.claims.map((claim) => ({ ...claim, candidate_id: rebase(claim.candidate_id) })),
      assessments: value.assessments.map((assessment) => ({
        ...assessment,
        candidate_id: rebase(assessment.candidate_id),
      })),
    };
  }
}

function sameInventoryCandidate(
  original: DocumentationInventoryResult["candidates"][number],
  update: DocumentationInventoryResult["candidates"][number],
): boolean {
  return (
    original.group_id === update.group_id &&
    original.canonical_finding_id === update.canonical_finding_id &&
    original.kind === update.kind &&
    original.complete === update.complete &&
    original.suppression_reason === update.suppression_reason &&
    sameValue(uniqueSorted(original.task_ids), uniqueSorted(update.task_ids)) &&
    sameValue(
      sortBy(original.occurrences.map(immutableOccurrence), (item) => `${item.task_id}\0${item.raw_id}`),
      sortBy(update.occurrences.map(immutableOccurrence), (item) => `${item.task_id}\0${item.raw_id}`),
    ) &&
    sameValue(
      sortBy(original.claims, (item) => item.claim_id),
      sortBy(update.claims, (item) => item.claim_id),
    )
  );
}
function immutableOccurrence(item: DocumentationContributor) {
  return {
    task_id: item.task_id,
    raw_id: item.raw_id ?? "",
    canonical_finding_id: item.canonical_finding_id,
    finding: item.finding,
    ineligible: item.ineligible,
  };
}

function uniqueSorted(items: readonly string[]): string[] {
  return [...new Set(items)].sort();
}
function sortBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...items].sort((a, b) => key(a).localeCompare(key(b)));
}
function sameIdentitySet<T>(left: readonly T[], right: readonly T[], key: (item: T) => string): boolean {
  const mapped = new Map(right.map((item) => [key(item), item]));
  return (
    left.length === right.length &&
    mapped.size === right.length &&
    new Set(left.map(key)).size === left.length &&
    left.every((item) => sameValue(item, mapped.get(key(item))))
  );
}
function validAssessments(
  assessments: DocumentationInventoryResult["assessments"],
  claims: DocumentationInventoryResult["claims"],
): boolean {
  const ids = new Set(claims.map((claim) => claim.claim_id));
  const seen = new Set<string>();
  return assessments.every(
    (assessment) =>
      ids.has(assessment.claim_id) && !seen.has(assessment.claim_id) && !!seen.add(assessment.claim_id),
  );
}
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameValue(item, right[index]))
    );
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a).sort();
  return keys.length === Object.keys(b).length && keys.every((key) => sameValue(a[key], b[key]));
}

function sameFinalFinding(left: Finding, right: Finding): boolean {
  return (
    documentationCandidateDigest(left) === documentationCandidateDigest(right) &&
    documentationReceiptDigest(left) === documentationReceiptDigest(right) &&
    left.file === right.file &&
    left.line === right.line &&
    left.end_line === right.end_line &&
    left.verdict === right.verdict &&
    left.verifier_reason === right.verifier_reason
  );
}

function documentationInventory(
  candidates: DocumentationInventoryResult["candidates"],
): DocumentationInventoryResult {
  return {
    candidates,
    claims: [],
    evidence: [],
    links: [],
    assessments: [],
    conflicting_evidence_ids: [],
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    tokens_est: 0,
    usageComplete: true,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
    complete: true,
    suppression_reasons: [],
  };
}
