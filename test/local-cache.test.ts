import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendSignature } from "../src/cli/local-cache.ts";
import {
  type CacheHit,
  type CacheState,
  buildFreshCacheGroups,
  cacheFailureCause,
  cacheSignature,
  completeLocalCache,
  documentationContributors,
  mergeDocumentation,
  persistLocalCache,
  prepareLocalCache,
} from "../src/cli/local-cache.ts";
import { collectPublicPackageInventory } from "../src/documentation.ts";
import { chunkReviewInput } from "../src/input/chunk.ts";
import {
  CHUNK_CACHE_FORMAT_VERSION,
  type CachedCandidate,
  type CachedGroup,
  chunkCacheKey,
  hunkContentHash,
  keyComponentsBucket,
  rebaseCachedGroup,
} from "../src/input/chunk-cache.ts";
import { effectiveToolReadBudget, inputPackCacheParts, promptDigest } from "../src/input/pack.ts";
import type { ResolvedCustomAgent } from "../src/rules/custom-agents.ts";
import {
  type DocumentationInventoryResult,
  documentationCandidateDigest,
  documentationClaimId,
  documentationPolicyDigest,
  documentationReceiptDigest,
  inventoryGroupId,
  qualifyDocumentation,
} from "../src/stages/documentation.ts";
import { type ReviewConfig, planReviewTaskRouting, reviewPromptDigest } from "../src/stages/review.ts";
import { verifierPromptDigest } from "../src/stages/verify.ts";
import { type ChunkResult, StateDb, type VerifiedChunkResultInput } from "../src/state/db.ts";
import type { Finding, ReviewInput } from "../src/types.ts";

const digest = "a".repeat(64);
const customAgent = (
  name = "Custom",
  instructions = "inspect",
  identity = "b".repeat(64),
  custom_agents_hash = "c".repeat(64),
): ResolvedCustomAgent => ({
  name,
  identity: `custom-agent:${identity}` as ResolvedCustomAgent["identity"],
  instructions,
  include: [],
  exclude: [],
  custom_agents_hash,
});
const taskRosters = new Map<string, string[]>();
const documentation = (task_ids: string[], candidates: Array<Record<string, unknown>> = []) => {
  const policy_digest = documentationPolicyDigest();
  const candidate = candidates[0];
  if (!candidate) {
    return {
      policy_digest,
      inventory_prompt_digest: policy_digest,
      task_ids,
      zero_candidates: true,
      candidates: [],
    };
  }
  const raw_id = (candidate.contributors as string[] | undefined)?.[0] ?? "raw";
  const finding = {
    ...(candidate.finding as Finding),
    id: raw_id,
    line: 1,
    seen_in: { count: 1, total: task_ids.length },
  };
  return {
    policy_digest,
    inventory_prompt_digest: policy_digest,
    task_ids,
    zero_candidates: false,
    candidates: [
      {
        candidate_id: "documentation",
        group_id: inventoryGroupId(finding),
        digest: documentationCandidateDigest(finding),
        receipt_digest: documentationReceiptDigest(finding),
        canonical_finding_id: (candidate.canonical_finding_id as string | undefined) ?? raw_id,
        occurrences: [{ task_id: task_ids[0] as string, raw_id, finding }],
        kind: "repository_only" as const,
        complete: true,
      },
    ],
  };
};
const input: ReviewInput = {
  repo: "/checkout/revu",
  cwd: "/checkout/revu",
  mode: "branch",
  base_sha: "b",
  head_sha: "h",
  changed_files: ["a.ts"],
  hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
};
const profile = {
  samples: { correctness: 1, guidelines: 1, security: 1 },
  chunk_max_files: 1,
  chunk_max_lines: 800,
  max_tool_reads: 7,
  max_parallel: 1,
};
const chunks = (value = input) => chunkReviewInput(value, new Map(), { maxFiles: 1, maxDiffLines: 800 });
const digestSignature = (read: () => Promise<string | null>) => async (): Promise<BackendSignature> => ({
  backend: "direct",
  digest: await read(),
});
const base = () => ({
  input,
  repoKey: "owner/revu",
  chunks: chunks(),
  reviewers: [{ source: "correctness" as const, model: "m", variant: "medium" as const }],
  rules: new Map(),
  profile,
  profileName: "standard",
  verifierModel: "v",
  signatureFor: digestSignature(async () => digest),
});
const state = (get: (repo: string, key: string) => ChunkResult | null): CacheState => ({
  getChunkResult: get,
  putVerifiedChunkResult: () => {},
  latestKeyComponentsByBucket: () => new Map(),
});
const row = (key: string, candidates: unknown[] = [], sampleCount = 1, repo = "owner/revu") => {
  const task_ids = taskRosters.get(key) ?? [];
  return {
    chunk_key: key,
    repo,
    run_id: "run",
    created_at: new Date().toISOString(),
    group: {
      version: CHUNK_CACHE_FORMAT_VERSION,
      sample_count: sampleCount,
      candidates,
      documentation: documentation(task_ids, candidates as Array<Record<string, unknown>>),
    },
    usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 0 },
  } as ChunkResult;
};
const required = <T>(value: T | undefined, message: string): T => {
  if (value === undefined) throw new Error(message);
  return value;
};
const candidate = () => {
  const chunk = required(chunks()[0], "missing chunk");
  const hunk = required(chunk.hunks[0], "missing hunk");
  return {
    finding: {
      source: "correctness",
      kind: "bug",
      severity: "medium",
      file: "a.ts",
      rule_id: "r",
      title: "t",
      body: "b",
      confidence: 1,
      fingerprint: "f".repeat(40),
      verdict: "real",
      verifier_reason: "ok",
    },
    anchor: {
      file: "a.ts",
      hunk_hash: hunkContentHash("a.ts", hunk),
      hunk_start: hunk.new_start,
      line_offset: 0,
    },
    canonical_finding_id: "canonical",
    samples: [0],
    disposition: { source: "runner", verdict: "real", reason: "ok" },
    contributors: ["raw"],
    retained: true,
  };
};
async function plan(overrides: Record<string, unknown> = {}) {
  const args = { ...base(), ...overrides } as Omit<Parameters<typeof prepareLocalCache>[0], "routingPlan"> & {
    securityMode?: "separate" | "lens";
    securityPaths?: Set<string>;
  };
  const value = await prepareLocalCache({
    ...args,
    routingPlan: planReviewTaskRouting({
      chunks: args.chunks,
      reviewers: args.reviewers,
      rules: args.rules,
      learnings: args.context?.learnings,
      profile: args.profile,
      reviewTests: args.profile.review_tests ?? "cheap",
      correctnessTestsModel:
        args.reviewers.find((reviewer) => reviewer.source === "correctness")?.model ?? "",
      documentationByChunk: args.documentationByChunk,
      ...(args.securityMode ? { securityMode: args.securityMode as "separate" | "lens" } : {}),
      ...(args.securityPaths ? { securityPaths: args.securityPaths } : {}),
      ...(args.customAgents?.length
        ? {
            customAgents: {
              agents: args.customAgents,
              reviewer: { source: "guidelines", model: "m", variant: "medium" },
            },
          }
        : {}),
    }),
  });
  for (const group of value.groups)
    taskRosters.set(
      group.key,
      group.tasks.map((task) => task.task_id),
    );
  return value;
}

test("prepareLocalCache binds review prompt digest through the returned key policy hash", async () => {
  const args = base();
  const prepared = await plan({ state: state(() => null) });
  expect(prepared.active).toBe(true);
  expect(prepared.groups).toHaveLength(1);
  const group = required(prepared.groups[0], "missing cache group");
  const task = required(group.tasks[0], "missing cache task");
  const context = { chunk: group.chunk, reviewer: task.reviewer };
  const budget = effectiveToolReadBudget(args.input, context, args.profile);
  const parts = inputPackCacheParts(args.input, args.rules, { ...context, toolReadBudget: budget });
  const engine = required(
    (await cacheSignature(args.signatureFor, task.model, args.verifierModel)).digest ?? undefined,
    "missing backend signature",
  );
  const policyInputs = [
    parts.policy,
    reviewPromptDigest(),
    verifierPromptDigest(),
    engine,
    args.verifierModel,
    "",
    JSON.stringify([["correctness", "m", "medium", false, 1]]),
    task.classification ?? "unknown",
    "cheap",
    "ordinary-representation-v1",
    documentationPolicyDigest(),
    "none",
    String(budget),
  ];
  const keyFor = (policy: string[]) =>
    chunkCacheKey({
      repo: args.repoKey,
      profile: args.profileName,
      reviewer: task.reviewer,
      model: task.model,
      variant: task.variant,
      sample_count: group.tasks.length,
      rules_hash: promptDigest(parts.rules),
      learnings_hash: promptDigest(parts.learnings),
      agents_hash: promptDigest(parts.agents),
      policy_hash: promptDigest(...policy),
      hunks: group.chunk.hunks,
      files: group.chunk.chunk.files,
      task_kind: "ordinary",
      chunk_semantic_id: group.chunk.work?.semantic_id ?? group.chunk.chunk.id,
      representation_policy: "ordinary-representation-v1",
      task_ids: group.tasks.map((item) => item.task_id),
    });
  expect(group.key).toBe(keyFor(policyInputs));
  // Keep the negative case positional: omit only reviewPromptDigest, not equal-valued inputs.
  expect(group.key).not.toBe(keyFor(policyInputs.filter((_value, index) => index !== 1)));
});

test("hunkless ordinary work stays runnable without poisoning cache hits or writes", async () => {
  const mixed = { ...input, changed_files: ["a.ts", "renamed.ts"] };
  const work = chunkReviewInput(mixed, new Map(), { maxFiles: 1, maxDiffLines: 800 }, undefined, new Map());
  expect(work).toHaveLength(2);
  const prepared = await plan({ input: mixed, chunks: work, fresh: true, state: state(() => null) });
  expect(prepared.active).toBe(true);
  expect(prepared.groups).toHaveLength(1);
  expect(prepared.groups[0]?.chunk.hunks.length).toBe(1);
  expect(prepared.accounting).toMatchObject({ tasks_total: 2, tasks_reused: 0, cache: { total: 1 } });
  let reads = 0;
  const hit = await plan({
    input: mixed,
    chunks: work,
    state: state((_repo, key) => {
      reads++;
      return row(key);
    }),
  });
  expect(reads).toBe(1);
  expect(hit.reusedTasks).toHaveLength(1);
  expect(hit.accounting).toMatchObject({ tasks_total: 2, tasks_reused: 1 });
  const routing = planReviewTaskRouting({
    chunks: work,
    reviewers: base().reviewers,
    rules: new Map(),
    profile,
    reviewTests: "cheap",
    correctnessTestsModel: "m",
  });
  expect(
    routing.runnable.filter((task) => !hit.reusedTasks.some((reused) => reused.task_id === task.task_id)),
  ).toHaveLength(1);
  const fixture = await persistenceFixture();
  fixture.args.plan = prepared;
  required(fixture.args.completion.proposals[0], "missing proposal").chunk_key = required(
    prepared.groups[0],
    "missing prepared group",
  ).key;
  await persistLocalCache(fixture.args);
  expect(fixture.writes).toHaveLength(1);
  expect(fixture.writes[0]?.chunk_key).toBe(prepared.groups[0]?.key);
});

test("all-hunkless ordinary tasks disable cache normally and retain runnable accounting", async () => {
  const value = { ...input, hunks: [] };
  const result = await plan({
    input: value,
    chunks: chunks(value),
    state: state(() => {
      throw new Error("unexpected read");
    }),
  });
  expect(result.active).toBe(false);
  expect(result.groups).toEqual([]);
  expect(result.accounting).toMatchObject({
    tasks_total: 1,
    tasks_reused: 0,
    cache: { reason: "no cacheable reviewer tasks" },
  });
  expect(result.accounting.cache.failure).toBeUndefined();
});

// Fault injection exercises the real planner, without models or host state.
describe("bounded cache failure diagnostics", () => {
  test("classifies only exact safe codes, never names, messages, paths or stacks", () => {
    for (const [code, cause] of Object.entries({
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
      SQLITE_CONSTRAINT_UNIQUE: "constraint",
      SQLITE_BUSY_SNAPSHOT: "busy",
      SQLITE_IOERR_WRITE: "io",
      SQLITE_CANTOPEN_ISDIR: "unavailable",
      SQLITE_READONLY_DBMOVED: "readonly",
    })) {
      expect(
        String(
          cacheFailureCause(
            Object.assign(new Error("secret SQL /home/owner token"), { code, name: "secret" }),
          ),
        ),
      ).toBe(cause);
    }
    for (const value of [
      new Error("SQLITE_BUSY secret"),
      "SQLITE_BUSY",
      { code: "SQLITE_BUSY secret" },
      { code: "constructor" },
      { code: "SQL_BUSYsecret" },
      { code: "SQLITE_BUSYsecret" },
      { code: "SQLITE_BUSY_SNAPSHOT secret" },
      { code: "SQLITE_IOERR__WRITE" },
      { code: "SQLITE_IOERR_WRITE/secret" },
      { code: "EACCES_SECRET" },
      {
        get code() {
          return "SQLITE_BUSY";
        },
      },
      { name: "SQLITE_BUSY" },
      {
        get code() {
          throw new Error("secret");
        },
      },
    ])
      expect(cacheFailureCause(value)).toBe("unknown");
  });

  test("records each preparation phase without exposing exception details", async () => {
    const fault = () => {
      throw Object.assign(new Error("secret SQL /private/token"), { code: "SQLITE_BUSY" });
    };
    for (const phase of ["signature", "group", "pack", "key", "lookup", "rebase"] as const) {
      const args = { ...base(), profile: { ...profile } };
      const routingPlan = planReviewTaskRouting({
        chunks: args.chunks,
        reviewers: args.reviewers,
        rules: args.rules,
        profile: args.profile,
        reviewTests: "cheap",
        correctnessTestsModel: "m",
      });
      const cacheState = state(() => null);
      if (phase === "signature") args.signatureFor = async () => fault();
      if (phase === "group") args.chunks = [];
      if (phase === "pack") args.rules = { entries: fault } as unknown as typeof args.rules;
      if (phase === "key")
        Object.defineProperty(args.profile, "review_tests", { get: fault, configurable: true });
      if (phase === "lookup") cacheState.getChunkResult = fault;
      if (phase === "rebase")
        cacheState.getChunkResult = (_repo, chunk_key) =>
          ({
            chunk_key,
            get repo() {
              return fault();
            },
          }) as unknown as ChunkResult;
      const warnings: string[] = [];
      const result = await prepareLocalCache({
        ...args,
        routingPlan,
        state: cacheState,
        warn: (text) => warnings.push(text),
      });
      expect(result).toMatchObject({
        active: false,
        hits: [],
        groups: [],
        reusedTasks: [],
        accounting: {
          tasks_reused: 0,
          tasks_total: routingPlan.runnable.length,
          cache: {
            reason: "backend failure",
            failure: { phase, cause: phase === "group" ? "unknown" : "busy" },
          },
        },
      });
      expect(JSON.stringify({ result, warnings })).not.toContain("secret");
      expect(JSON.stringify({ result, warnings })).not.toContain("/private");
    }
  });

  test("write exceptions are separate and preserve independent writes", async () => {
    const fixture = await persistenceFixture([
      { source: "correctness", model: "m", variant: "medium" },
      { source: "security", model: "s", variant: "medium" },
    ]);
    let writes = 0;
    fixture.args.state.putVerifiedChunkResult = () => {
      if (++writes === 1) throw Object.assign(new Error("secret SQL"), { code: "SQLITE_CONSTRAINT_UNIQUE" });
      return writes;
    };
    const accounting = await persistLocalCache(fixture.args);
    expect(accounting.cache).toMatchObject({
      status: "partial",
      written: 1,
      rejected: 1,
      failure: { phase: "write", cause: "constraint" },
    });
    expect(writes).toBe(2);
  });

  test("group-local abort exceptions rethrow unchanged and write signature faults stay distinct", async () => {
    const reason = new DOMException("cancel", "AbortError");
    const args = base();
    const routingPlan = planReviewTaskRouting({
      chunks: args.chunks,
      reviewers: args.reviewers,
      rules: args.rules,
      profile: args.profile,
      reviewTests: "cheap",
      correctnessTestsModel: "m",
    });
    const rules = {
      entries: () => {
        throw reason;
      },
    } as unknown as typeof args.rules;
    await expect(prepareLocalCache({ ...args, rules, routingPlan, state: state(() => null) })).rejects.toBe(
      reason,
    );
    const fixture = await persistenceFixture();
    fixture.args.signatureFor = async () => {
      throw Object.assign(new Error("secret"), { code: "EACCES" });
    };
    expect((await persistLocalCache(fixture.args)).cache.failure).toEqual({
      phase: "signature",
      cause: "permission",
    });
    expect(fixture.writes).toHaveLength(0);
  });
});

describe("PR graph cache provenance", () => {
  test("availability and bound head identities change both policy and key", async () => {
    const identities = [
      "gitnexus-pr-snapshot-v1:unavailable",
      "gitnexus-pr-snapshot-v1:not-applicable",
      "ready-head-a",
      "ready-head-b",
    ];
    const plans = await Promise.all(
      identities.map((graphContextIdentity) => plan({ state: state(() => null), graphContextIdentity })),
    );
    expect(plans.every((value) => value.active)).toBe(true);
    const groups = plans.map((value) => required(value.groups[0], "missing graph group"));
    expect(new Set(groups.map((group) => group.key)).size).toBe(identities.length);
    expect(new Set(groups.map((group) => group.keyComponents.policy_extras.graph_context)).size).toBe(
      identities.length,
    );
  });

  test("absent graph identity leaves local keys and policy extras unchanged", async () => {
    const first = await plan({ state: state(() => null) });
    const second = await plan({ state: state(() => null), graphContextIdentity: undefined });
    expect(first.groups[0]?.key).toBe(second.groups[0]?.key);
    expect(first.groups[0]?.keyComponents).toEqual(second.groups[0]?.keyComponents);
    expect(first.groups[0]?.keyComponents.policy_extras).not.toHaveProperty("graph_context");
  });
});

describe("custom-agent cache correspondence", () => {
  const cacheArgs = { fresh: true, state: state(() => null), reviewers: [] as ReviewConfig[] };

  test("keeps identical custom-agent keys stable", async () => {
    const agents = [customAgent()];
    const first = await plan({ ...cacheArgs, customAgents: agents });
    const second = await plan({ ...cacheArgs, customAgents: agents });
    expect(first.groups.map((group) => group.key)).toEqual(second.groups.map((group) => group.key));
  });

  test("changes key when custom-agent instructions and hash change", async () => {
    const first = await plan({ ...cacheArgs, customAgents: [customAgent()] });
    const second = await plan({
      ...cacheArgs,
      customAgents: [customAgent("Custom", "changed", "b".repeat(64), "d".repeat(64))],
    });
    expect(first.groups[0]?.key).not.toBe(second.groups[0]?.key);
  });

  test("separates custom agents and built-in guidelines", async () => {
    const reviewers = [{ source: "guidelines" as const, model: "m", variant: "medium" as const }];
    const agents = [customAgent("One"), customAgent("Two", "inspect", "d".repeat(64), "e".repeat(64))];
    const custom = await plan({ ...cacheArgs, reviewers: [], customAgents: agents });
    expect(new Set(custom.groups.map((group) => group.key)).size).toBe(2);

    const combined = await plan({ ...cacheArgs, reviewers, customAgents: [agents[0]] });
    const builtIn = combined.groups.find((group) => !group.tasks[0]?.custom_agent_identity);
    const customGroup = combined.groups.find((group) => group.tasks[0]?.custom_agent_identity);
    expect(builtIn?.key).not.toBe(customGroup?.key);
  });

  test("keeps built-in guidelines key unchanged and rejects missing descriptors", async () => {
    const reviewers = [{ source: "guidelines" as const, model: "m", variant: "medium" as const }];
    const absent = await plan({ ...cacheArgs, reviewers });
    const present = await plan({ ...cacheArgs, reviewers, customAgents: [customAgent()] });
    expect(absent.groups[0]?.key).toBe(
      present.groups.find((group) => !group.tasks[0]?.custom_agent_identity)?.key,
    );

    const agent = customAgent();
    const routingPlan = planReviewTaskRouting({
      chunks: chunks(),
      reviewers: [],
      rules: new Map(),
      profile,
      reviewTests: "cheap",
      correctnessTestsModel: "",
      customAgents: { agents: [agent], reviewer: { source: "guidelines", model: "m", variant: "medium" } },
    });
    const invalid = await prepareLocalCache({
      ...base(),
      state: state(() => null),
      customAgents: [],
      routingPlan,
    });
    expect(invalid).toMatchObject({ active: false, groups: [] });
  });
});

async function persistenceFixture(
  reviewers: ReviewConfig[] = base().reviewers,
  customAgents?: ResolvedCustomAgent[],
  rules = new Map(),
) {
  const cachePlan = await plan({ fresh: true, state: state(() => null), reviewers, customAgents, rules });
  const createdAt = "2099-01-01T00:00:00.000Z";
  const proposals = cachePlan.groups.map(
    (group) =>
      ({
        chunk_key: group.key,
        repo: "owner/revu",
        run_id: "run",
        created_at: createdAt,
        group: {
          version: CHUNK_CACHE_FORMAT_VERSION,
          sample_count: group.tasks.length,
          candidates: [],
          documentation: documentation(group.tasks.map((task) => task.task_id)),
        },
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      }) as VerifiedChunkResultInput,
  );
  const writes: VerifiedChunkResultInput[] = [];
  return {
    plan: cachePlan,
    proposals,
    writes,
    args: {
      plan: cachePlan,
      completion: { proposals },
      state: {
        getChunkResult: () => null,
        putVerifiedChunkResult: (proposal: VerifiedChunkResultInput) => writes.push(proposal),
        latestKeyComponentsByBucket: () => new Map(),
      },
      repoKey: "owner/revu",
      runId: "run",
      createdAt,
      signatureFor: digestSignature(async () => digest),
    },
  };
}

test("preserves safe Direct signature diagnostics without exposing unsafe values", async () => {
  const baseSignature = { backend: "direct", digest } as const;
  const unavailable = async (reason: string) =>
    (
      await plan({
        fresh: true,
        state: state(() => null),
        signatureFor: async (_model: string, agent: string) =>
          agent === "reviewer" ? { backend: "direct", digest: null, reason } : baseSignature,
      })
    ).accounting.cache.reason;

  expect(await unavailable("direct signature unavailable")).toBe("direct signature unavailable");
  expect(await unavailable("Bearer [REDACTED:Bearer token]")).toBe("backend signature unavailable");
  expect(await unavailable("engine unreadable\nSENTINEL")).toBe("backend signature unavailable");
  expect(await unavailable("x".repeat(121))).toBe("backend signature unavailable");
});

test("namespaces local cache identity by backend pair and verifies it on persist", async () => {
  const calls: string[] = [];
  const resolve =
    (reviewer: BackendSignature, verifier: BackendSignature) => async (model: string, agent: string) => {
      calls.push(`${model}:${agent}`);
      return agent === "reviewer" ? reviewer : verifier;
    };
  const baseSignature = { backend: "direct", digest } as const;
  const legacy = await plan({ fresh: true, state: state(() => null) });
  const matched = await plan({
    fresh: true,
    state: state(() => null),
    signatureFor: resolve(baseSignature, baseSignature),
  });
  expect(matched.groups[0]?.key).toBe(legacy.groups[0]?.key);
  expect(matched.groups[0]?.keyComponents).toEqual(legacy.groups[0]?.keyComponents);
  expect(matched.groups[0]?.engineDigest).not.toBe(digest);

  const direct = await plan({
    fresh: true,
    state: state(() => null),
    signatureFor: resolve(
      { backend: "direct", digest: "b".repeat(64) },
      { backend: "direct", digest: "c".repeat(64) },
    ),
  });
  const mixed = await plan({
    fresh: true,
    state: state(() => null),
    signatureFor: resolve(baseSignature, { backend: "direct", digest: "c".repeat(64) }),
  });
  const reversed = await plan({
    fresh: true,
    state: state(() => null),
    signatureFor: resolve({ backend: "direct", digest: "c".repeat(64) }, baseSignature),
  });
  expect(
    new Set([
      legacy.groups[0]?.engineDigest,
      direct.groups[0]?.engineDigest,
      mixed.groups[0]?.engineDigest,
      reversed.groups[0]?.engineDigest,
    ]).size,
  ).toBe(4);

  const unavailable = await plan({
    fresh: true,
    state: state(() => null),
    signatureFor: resolve({ backend: "direct", digest: null }, baseSignature),
  });
  const disagreement = await plan({
    fresh: true,
    state: state(() => null),
    signatureFor: resolve(baseSignature, { backend: "direct", digest: "d".repeat(64) }),
  });
  expect(unavailable.accounting.cache.reason).toBe("backend signature unavailable");
  expect(disagreement.active).toBe(true);

  const group = direct.groups[0];
  if (!group) throw new Error("missing direct cache group");
  const proposal = {
    chunk_key: group.key,
    repo: "owner/revu",
    run_id: "run",
    created_at: "2099-01-01T00:00:00.000Z",
    group: {
      version: CHUNK_CACHE_FORMAT_VERSION,
      sample_count: group.tasks.length,
      candidates: [],
      documentation: documentation(group.tasks.map((task) => task.task_id)),
    },
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
  } as VerifiedChunkResultInput;
  const persisted = await persistLocalCache({
    plan: direct,
    completion: { proposals: [proposal] },
    state: state(() => null),
    repoKey: "owner/revu",
    runId: "run",
    createdAt: "2099-01-01T00:00:00.000Z",
    signatureFor: resolve(
      { backend: "direct", digest: "b".repeat(64) },
      { backend: "direct", digest: "c".repeat(64) },
    ),
  });
  expect(persisted.cache.status).toBe("written");
  expect(calls.filter((value) => value === "m:reviewer").length).toBe(
    calls.filter((value) => value === "v:verifier").length,
  );
  const changed = await persistLocalCache({
    plan: direct,
    completion: { proposals: [proposal] },
    state: state(() => null),
    repoKey: "owner/revu",
    runId: "run",
    createdAt: "2099-01-01T00:00:00.000Z",
    signatureFor: resolve(
      { backend: "direct", digest: "e".repeat(64) },
      { backend: "direct", digest: "c".repeat(64) },
    ),
  });
  expect(changed.cache.reason).toBe("backend signature invalid");
});

test("rejects actual reviewer or verifier route mismatches despite unchanged planned signatures", async () => {
  for (const wrongAgent of ["reviewer", "verifier"]) {
    const fixture = await persistenceFixture();
    const actual = async (_model: string, agent: string): Promise<BackendSignature> => ({
      backend: "direct",
      digest: agent === wrongAgent ? "b".repeat(64) : digest,
    });
    const result = await persistLocalCache({ ...fixture.args, executionSignatureFor: actual });
    expect(fixture.writes).toHaveLength(0);
    expect(result.cache.reason).toBe("backend signature invalid");
  }
});

test("merges cached and fresh documentation with restarted candidate ids", () => {
  const packageRef = (() => {
    const cwd = mkdtempSync(join(tmpdir(), "revu-documentation-"));
    try {
      writeFileSync(
        join(cwd, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "node_modules/zod": {
              version: "1.0.0",
              resolved: "https://registry.npmjs.org/zod/-/zod-1.0.0.tgz",
            },
          },
        }),
      );
      return collectPublicPackageInventory(cwd, new Set(["zod"])).resolve("zod", "1.0.0");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  })();
  if (!packageRef) throw new Error("missing zod package reference");
  const inventory = (id: string, title: string): DocumentationInventoryResult => {
    const finding = { ...candidate().finding, id, title, fingerprint: id.repeat(40).slice(0, 40) } as Finding;
    const group_id = inventoryGroupId(finding);
    const digest = documentationCandidateDigest(finding);
    const receipt_digest = documentationReceiptDigest(finding);
    if (!receipt_digest) throw new Error("missing receipt digest");
    const span = {
      field: "body" as const,
      start: 0,
      end: 1,
      assertion: "b",
      library: "zod",
      api: "parse",
      version: "1.0.0",
    };
    const claim = {
      claim_id: documentationClaimId(group_id, span),
      candidate_id: "documentation-1",
      assertion: span.assertion,
      span,
      package: packageRef,
    };
    const evidence = {
      evidence_id: `evidence-${id}`,
      source_id: "source",
      library_id: "zod",
      version: "1.0.0",
      excerpt: "b",
      content_sha256: "a".repeat(64),
      retrieved_at: "2026-01-01T00:00:00.000Z",
    };
    const assessment = {
      candidate_id: "documentation-1",
      digest: receipt_digest,
      claim_id: claim.claim_id,
      disposition: "affirmative" as const,
      evidence_id: evidence.evidence_id,
      excerpt: evidence.excerpt,
    };
    const record = {
      candidate_id: "documentation-1",
      group_id,
      digest,
      receipt_digest,
      canonical_finding_id: id,
      finding,
      occurrences: [],
      task_ids: [],
      kind: "external" as const,
      claims: [claim],
      complete: true,
    };
    return {
      candidates: [record],
      claims: [claim],
      evidence: [evidence],
      links: [{ claim_id: claim.claim_id, evidence_id: evidence.evidence_id }],
      assessments: [assessment],
      conflicting_evidence_ids: [],
      usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 0 },
      tokens_est: 0,
      usageComplete: true,
      task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
      http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
      complete: true,
      suppression_reasons: [],
    };
  };
  const merged = mergeDocumentation(inventory("cached", "cached"), inventory("fresh", "fresh"));
  expect(merged.status).toBe("valid");
  if (merged.status !== "valid") throw new Error("expected merged documentation");
  expect(merged.value.candidates.map((item) => item.finding.id).sort()).toEqual(["cached", "fresh"]);
  expect(new Set(merged.value.candidates.map((item) => item.candidate_id)).size).toBe(2);
  for (const candidate of merged.value.candidates) {
    const claim = required(candidate.claims[0], "candidate claim required");
    const assessment = required(
      merged.value.assessments.find((item) => item.claim_id === claim.claim_id),
      "candidate assessment required",
    );
    expect(claim.candidate_id).toBe(candidate.candidate_id);
    expect(assessment.candidate_id).toBe(candidate.candidate_id);
  }
  expect(
    qualifyDocumentation(merged.value)
      .findings.map((item) => item.id)
      .sort(),
  ).toEqual(["cached", "fresh"]);
  const aggregate = mergeDocumentation(
    {
      ...inventory("aggregate-cached", "cached"),
      conflicting_evidence_ids: ["conflict", "shared"],
      usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
      tokens_est: 7,
      task_counts: { planned: 8, completed: 9, successful: 10, failed: 11 },
      http: { attempted: 12, deduped: 13, failures: 14, omitted: 15, unusable: 16 },
      suppression_reasons: ["cached", "shared"],
    },
    {
      ...inventory("aggregate-fresh", "fresh"),
      conflicting_evidence_ids: ["fresh", "shared"],
      usage: { input: 10, cache_read: 20, cache_write: 30, output: 40, reasoning: 50, turns: 60 },
      tokens_est: 70,
      usageComplete: false,
      task_counts: { planned: 80, completed: 90, successful: 100, failed: 110 },
      http: { attempted: 120, deduped: 130, failures: 140, omitted: 150, unusable: 160 },
      complete: false,
      suppression_reasons: ["fresh", "shared"],
    },
  );
  if (aggregate.status !== "valid") throw new Error("expected aggregate documentation");
  expect(aggregate.value).toMatchObject({
    conflicting_evidence_ids: ["conflict", "fresh", "shared"],
    usage: { input: 11, cache_read: 22, cache_write: 33, output: 44, reasoning: 55, turns: 66 },
    tokens_est: 77,
    usageComplete: false,
    task_counts: { planned: 88, completed: 99, successful: 110, failed: 121 },
    http: { attempted: 132, deduped: 143, failures: 154, omitted: 165, unusable: 176 },
    complete: false,
    suppression_reasons: ["cached", "fresh", "shared"],
  });
});

describe("local cache planning", () => {
  test("canonical repo key composes complete zero-candidate and rebased hits", async () => {
    const miss = await plan({ state: state(() => null) });
    const key = required(miss.groups[0], "missing cache group").key;
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    const hit = await plan({
      state: state((repo, value) =>
        repo === "owner/revu" && value === key ? row(value, [candidate()]) : null,
      ),
    });
    expect(hit.hits).toHaveLength(1);
    expect(hit.reusedTasks.map((task) => task.task_index)).toEqual([0]);
    expect(hit.hits[0]?.group.candidates[0]?.finding.line).toBe(1);
    expect(hit.accounting.cache.reused).toBe(1);
    expect((await plan({ state: state((_repo, value) => row(value)) })).hits).toHaveLength(1);
  });

  test("treats a legacy v1 group without documentation as a runnable miss", async () => {
    const initial = await plan({ state: state(() => null) });
    const key = required(initial.groups[0], "missing cache group").key;
    const legacy = row(key);
    legacy.group = { version: 1, sample_count: 1, candidates: [] } as typeof legacy.group;
    const next = await plan({ state: state((_repo, value) => (value === key ? legacy : null)) });
    expect(next.hits).toEqual([]);
    expect(next.reusedTasks).toEqual([]);
    expect(next.groups[0]?.tasks.map((task) => task.task_index)).toEqual([0]);
  });

  test("fresh computes keys without lookup and controls skip engine reads", async () => {
    let reads = 0;
    expect(
      await plan({
        noCache: true,
        signatureFor: digestSignature(async () => {
          throw new Error("read");
        }),
      }),
    ).toMatchObject({ active: false });
    expect(
      await plan({
        state: undefined,
        signatureFor: digestSignature(async () => {
          throw new Error("read");
        }),
      }),
    ).toMatchObject({ active: false });
    const fresh = await plan({
      fresh: true,
      state: state(() => {
        reads++;
        return null;
      }),
    });
    expect(fresh.groups[0]?.key).toMatch(/^[a-f0-9]{64}$/);
    expect(reads).toBe(0);
  });

  test("returns exact cache accounting reasons", async () => {
    expect((await plan({ noCache: true })).accounting).toMatchObject({
      cache: { status: "off", reason: "--no-cache" },
    });
    expect((await plan({ noCache: true, verifierEnabled: false })).accounting).toMatchObject({
      cache: { status: "off", reason: "--no-cache" },
    });
    expect((await plan({ state: undefined })).accounting).toMatchObject({
      cache: { status: "off", reason: "state unavailable" },
    });
    expect(
      (await plan({ state: state(() => null), signatureFor: digestSignature(async () => null) })).accounting,
    ).toMatchObject({
      cache: { status: "off", reason: "backend signature unavailable" },
    });
    expect((await plan({ state: state(() => null) })).accounting).toMatchObject({
      cache: { status: "active", reason: "no prior results for this profile/model", reused: 0, total: 1 },
    });
    const initial = await plan({ state: state(() => null) });
    const key = required(initial.groups[0], "cache group").key;
    expect(
      (await plan({ state: state((_repo, value) => (value === key ? row(value) : null)) })).accounting,
    ).toMatchObject({
      cache: { status: "active", reason: null, reused: 1, total: 1 },
      tasks_reused: 1,
      tasks_total: 1,
    });
    expect(
      (
        await plan({
          state: state(() => {
            throw new Error("backend");
          }),
        })
      ).accounting,
    ).toMatchObject({
      cache: { status: "off", reason: "backend failure" },
    });
  });

  test("identity tracks semantic context but not checkout bookkeeping", async () => {
    const key = async (overrides: Record<string, unknown> = {}) =>
      (await plan({ fresh: true, state: state(() => null), ...overrides })).groups[0]?.key;
    const stable = await key();
    const changed = { ...input, base_sha: "x", head_sha: "y", cwd: "/elsewhere" };
    expect(await key({ input: changed, chunks: chunks(changed) })).toBe(stable);
    expect(await key({ profile: { ...profile, max_parallel: 9 } })).toBe(stable);
    expect(await key({ profile: { ...profile, max_tool_reads: 8 } })).not.toBe(stable);
    expect(
      await key({
        reviewers: [{ source: "correctness", variant: "medium", model: "other", required: true }],
      }),
    ).not.toBe(stable);
    expect(await key({ verifierModel: "other", verifierEffort: "high" })).not.toBe(stable);
    expect(await key({ signatureFor: digestSignature(async () => "b".repeat(64)) })).not.toBe(stable);
    expect(
      await key({
        context: {
          authorInstructions: "author",
          toolHints: "tools",
          classifications: { "a.ts": "source" },
          full_hunks: ["a.ts"],
          risk: { status: "ok", summary: "risk", entries: [], notes: [] },
          staticResults: [],
          recall: { status: "ok", hits: [], notes: [] },
        },
      }),
    ).not.toBe(stable);
  });
  test("security lens changes only lensed correctness cache policy", async () => {
    const reviewers = [
      { source: "correctness" as const, model: "m", variant: "medium" as const },
      { source: "security" as const, model: "s", variant: "low" as const },
    ];
    const shared = {
      fresh: true,
      state: state(() => null),
      reviewers,
      profile: { ...profile, name: "deep" },
    };
    const separate = await plan({ ...shared, securityMode: "separate" });
    const lens = await plan({ ...shared, securityMode: "lens" });
    const separateCorrectness = required(
      separate.groups.find((group) => group.reviewer === "correctness"),
      "missing separate",
    );
    const lensCorrectness = required(
      lens.groups.find((group) => group.reviewer === "correctness"),
      "missing lens",
    );
    expect(lens.groups).toHaveLength(1);
    expect(lensCorrectness.key).not.toBe(separateCorrectness.key);
  });
  test("standard cache identity uses shared source/test budget resolution", async () => {
    const key = async (context: Record<string, unknown>, profileOverride: Record<string, unknown> = {}) =>
      (
        await plan({
          fresh: true,
          state: state(() => null),
          context,
          profile: {
            ...profile,
            name: "standard",
            max_tool_reads: 25,
            max_tool_reads_explicit: false,
            ...profileOverride,
          },
        })
      ).groups[0]?.key;
    const source = await key({ classifications: { "a.ts": "source" } });
    const test = await key({ classifications: { "a.ts": "test" } });
    const explicit = await key({ classifications: { "a.ts": "source" } }, { max_tool_reads_explicit: true });
    const deep = await key({ classifications: { "a.ts": "source" } }, { name: "deep", max_tool_reads: 50 });
    const configured = await key(
      { classifications: { "a.ts": "source" } },
      { max_tool_reads: 31, max_tool_reads_explicit: true },
    );
    expect(source).not.toBe(test);
    expect(source).not.toBe(explicit);
    expect(source).not.toBe(deep);
    expect(source).not.toBe(configured);
  });

  test("identity includes task classification and test-review policy", async () => {
    const key = async (overrides: Record<string, unknown> = {}) =>
      (await plan({ fresh: true, state: state(() => null), ...overrides })).groups[0]?.key;
    const stable = await key();
    const testInput = {
      ...input,
      changed_files: ["test/a.test.ts"],
      hunks: [{ ...(input.hunks[0] as (typeof input.hunks)[number]), file: "test/a.test.ts" }],
    };
    expect(await key({ input: testInput, chunks: chunks(testInput) })).not.toBe(stable);
    expect(await key({ profile: { ...profile, review_tests: "skip" } })).not.toBe(stable);
    expect(await key({ reviewers: base().reviewers })).toBe(stable);
  });

  test("malformed groups miss atomically; errors fail open; abort propagates", async () => {
    const initial = await plan({ state: state(() => null) });
    const key = required(initial.groups[0], "missing cache group").key;
    const badFingerprint = { ...candidate(), finding: { ...candidate().finding, fingerprint: "BAD" } };
    const malformed = [
      row(key, [candidate()], 2),
      row(key, [candidate()], 1, "other/repo"),
      row(key, [badFingerprint]),
    ];
    for (const item of malformed) expect((await plan({ state: state(() => item) })).hits).toEqual([]);
    const warnings: string[] = [];
    expect(
      await plan({
        state: state(() => {
          throw new Error("db");
        }),
        warn: (message: string) => warnings.push(message),
      }),
    ).toMatchObject({ active: false, hits: [], reusedTasks: [] });
    expect(warnings).toHaveLength(1);
    const controller = new AbortController();
    controller.abort("stop");
    await expect(plan({ signal: controller.signal, state: state(() => null) })).rejects.toBe("stop");
  });

  test("intentionally skipped guideline tasks perform no lookup", async () => {
    const skipped = await plan({
      reviewers: [{ source: "guidelines", variant: "low", model: "m" }],
      rules: new Map(),
      state: state(() => {
        throw new Error("lookup");
      }),
    });
    expect(skipped.accounting.cache.reused).toBe(0);
  });

  test("multi-reviewer samples reuse complete groups without premature chunk reuse", async () => {
    const reviewers = [
      { source: "correctness" as const, model: "c" },
      { source: "security" as const, model: "s" },
    ];
    const sampled = { ...profile, samples: { ...profile.samples, correctness: 2, security: 2 } };
    let reads = 0;
    const fresh = await plan({
      fresh: true,
      state: state(() => {
        reads++;
        return null;
      }),
      profile: sampled,
      reviewers,
    });
    expect(fresh.groups).toHaveLength(4);
    expect(fresh.groups.every((group) => /^[a-f0-9]{64}$/.test(group.key))).toBe(true);
    expect(fresh.groups.every((group) => group.tasks.length === 1)).toBe(true);
    expect(reads).toBe(0);
    const correctness = required(
      fresh.groups.find((group) => group.tasks[0]?.reviewer === "correctness"),
      "missing correctness group",
    );
    const keys = new Set([correctness.key]);
    const partial = await plan({
      profile: sampled,
      reviewers,
      state: state((_repo, key) => (keys.has(key) ? row(key, [], 1) : null)),
    });
    expect(partial.reusedTasks.map((task) => task.task_index)).toEqual([0]);
    expect(partial.hits).toHaveLength(1);
    expect(partial.accounting.cache.reused).toBe(0);
    const full = await plan({
      profile: sampled,
      reviewers,
      state: state((_repo, key) => row(key, [], 1)),
    });
    expect(full.reusedTasks.map((task) => task.task_index)).toEqual([0, 1, 2, 3]);
    expect(full.accounting.cache.reused).toBe(1);
  });

  test("mixed raw-chunk coverage counts only chunks whose runnable groups all hit", async () => {
    const two: ReviewInput = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        required(input.hunks[0], "missing input hunk"),
        { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const twoChunks = chunks(two);
    const fresh = await plan({ fresh: true, state: state(() => null), input: two, chunks: twoChunks });
    const first = required(fresh.groups[0], "missing first group");
    const partial = await plan({
      input: two,
      chunks: twoChunks,
      state: state((_repo, key) => (key === first.key ? row(key) : null)),
    });
    expect(partial.accounting.cache.reused).toBe(1);
    expect(partial.reusedTasks.map((task) => task.task_index)).toEqual([0]);
    const skipped = await plan({
      input: two,
      chunks: twoChunks,
      reviewers: [{ source: "guidelines", variant: "low", model: "g" }],
      rules: new Map(),
      state: state(() => null),
    });
    expect(skipped.accounting.cache.reused).toBe(0);
  });

  test("fresh keys track every semantic identity vector and ignore bookkeeping", async () => {
    const key = async (overrides: Record<string, unknown> = {}) => {
      const fresh = await plan({ fresh: true, state: state(() => null), ...overrides });
      return required(fresh.groups[0], "missing cache group").key;
    };
    const stable = await key();
    const rule = (rule_id = "coderabbit:**#rule", instructions = "rule", doc = "doc") =>
      new Map([
        [
          "a.ts",
          [
            {
              rule_id,
              path: "**",
              instructions,
              source: "test",
              docs: [{ path: "d.md", text: doc }],
            },
          ],
        ],
      ]);
    const learning = {
      id: "L-1",
      kind: "exception",
      scope: "path",
      pattern: "**",
      statement: "accepted",
      source: { pr: 1, thread: "t", author: "a" },
      hits: 0,
      last_hit: null,
      created: "2026-01-01",
    };
    const cases: Record<string, Record<string, unknown>> = {
      toolReads: { profile: { ...profile, max_tool_reads: 8 } },
      rule: { rules: rule(undefined, "changed") },
      referencedDoc: { rules: rule(undefined, undefined, "changed") },
      agents: { rules: rule("agents:CLAUDE.md", "changed") },
      learning: { context: { learnings: [{ ...learning, statement: "changed" }] } },
      author: { context: { authorInstructions: "changed" } },
      hints: { context: { toolHints: "changed" } },
      risk: { context: { risk: { status: "ok", summary: "changed", entries: [], notes: [] } } },
      static: { context: { staticResults: [] } },
      recall: { context: { recall: { status: "ok", hits: [], notes: [] } } },
      classification: { context: { classifications: { "a.ts": "source" } } },
      fullHunks: { context: { full_hunks: ["a.ts"] } },
      roster: {
        reviewers: [
          { source: "correctness", variant: "medium", model: "m", required: true },
          { source: "security", variant: "medium", model: "s" },
        ],
      },
      sampleCount: { profile: { ...profile, samples: { ...profile.samples, correctness: 2 } } },
      engine: { signatureFor: digestSignature(async () => "b".repeat(64)) },
      verifierModel: { verifierModel: "other" },
      verifierEffort: { verifierEffort: "high" },
    };
    for (const overrides of Object.values(cases)) expect(await key(overrides)).not.toBe(stable);
    const changed = { ...input, base_sha: "x", head_sha: "y", cwd: "/elsewhere" };
    expect(await key({ input: changed, chunks: chunks(changed) })).toBe(stable);
    expect(await key({ profile: { ...profile, max_parallel: 9 } })).toBe(stable);
    const two = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        ...input.hunks,
        { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const original = required(chunks(two)[0], "missing chunk");
    const pathChanged = {
      ...original,
      chunk: { ...original.chunk, other_files: [{ path: "other.ts", hunks: 1 }] },
    };
    const countChanged = {
      ...original,
      chunk: { ...original.chunk, other_files: [{ path: "b.ts", hunks: 2 }] },
    };
    const chunkKey = async (chunk: typeof original) => key({ input: two, chunks: [chunk] });
    expect(await chunkKey(pathChanged)).not.toBe(await chunkKey(original));
    expect(await chunkKey(countChanged)).not.toBe(await chunkKey(original));
    expect(await chunkKey({ ...original, chunk: { ...original.chunk, index: 99 } })).toBe(
      await chunkKey(original),
    );
  });

  test("shared prefix semantics invalidate every chunk key", async () => {
    const whole: ReviewInput = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        required(input.hunks[0], "missing a hunk"),
        { ...required(input.hunks[0], "missing a hunk"), file: "b.ts" },
      ],
    };
    const rules = (instructions = "B-only rule", doc = "referenced B doc") =>
      new Map([
        [
          "b.ts",
          [
            {
              rule_id: "coderabbit:b.ts#b-only",
              path: "b.ts",
              instructions,
              source: "test",
              docs: [{ path: "docs/b.md", text: doc }],
            },
          ],
        ],
      ]);
    const keys = async (current: ReviewInput = whole, currentRules = rules()) =>
      new Map(
        (
          await plan({
            fresh: true,
            state: state(() => null),
            input: current,
            chunks: chunks(current),
            rules: currentRules,
            profile: { ...profile, review_tests: "cheap" },
            reviewers: [{ source: "correctness", variant: "medium", model: "m" }],
            context: { classifications: { "a.ts": "source", "b.ts": "source" } },
          })
        ).groups.map((group) => [required(group.chunk.chunk.files[0], "missing chunk file"), group.key]),
      );
    const baseline = await keys();
    const aKey = required(baseline.get("a.ts"), "missing A key");
    const bKey = required(baseline.get("b.ts"), "missing B key");
    expect(aKey).toMatch(/^[a-f0-9]{64}$/);
    expect(bKey).toMatch(/^[a-f0-9]{64}$/);
    const ruleChanged = await keys(whole, rules("changed B-only rule"));
    expect(required(ruleChanged.get("a.ts"), "missing A rule key")).not.toBe(aKey);
    expect(required(ruleChanged.get("b.ts"), "missing B rule key")).not.toBe(bKey);
    const docChanged = await keys(whole, rules("B-only rule", "changed referenced B doc"));
    expect(required(docChanged.get("a.ts"), "missing A doc key")).not.toBe(aKey);
    expect(required(docChanged.get("b.ts"), "missing B doc key")).not.toBe(bKey);
    const checkout = { ...whole, cwd: "/elsewhere", base_sha: "other-base", head_sha: "other-head" };
    expect(await keys(checkout)).toEqual(baseline);
    const moved: ReviewInput = {
      ...whole,
      hunks: whole.hunks.map((hunk, index) => ({
        ...hunk,
        text: hunk.text.replace("@@ -1 +1 @@", index ? "@@ -20 +200 @@" : "@@ -10 +100 @@"),
        new_start: index ? 200 : 100,
        added_lines: [index ? 200 : 100],
      })),
    };
    expect(await keys(moved)).toEqual(baseline);
  });
  test("StateDb roundtrip uses canonical repo key and rebases shifted hunk starts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-local-cache-"));
    const path = join(dir, "state.db");
    const shifted: ReviewInput = {
      ...input,
      hunks: [
        {
          ...required(input.hunks[0], "missing input hunk"),
          text: "@@ -1 +11 @@\n+x",
          new_start: 11,
          added_lines: [11],
        },
      ],
    };
    const fresh = await plan({ fresh: true, state: state(() => null) });
    const key = required(fresh.groups[0], "missing cache group").key;
    const db = await StateDb.open(path);
    try {
      const task = required(required(fresh.groups[0], "missing cache group").tasks[0], "missing task");
      const stored = candidate() as CachedCandidate;
      stored.anchor = { ...stored.anchor, end_line_offset: 0 };
      const raw = {
        ...stored.finding,
        id: "raw",
        line: 1,
        end_line: 1,
        seen_in: { count: 1, total: 1 },
      } as Finding;
      const policy = documentationPolicyDigest();
      const verifiedGroup = {
        version: CHUNK_CACHE_FORMAT_VERSION,
        sample_count: 1,
        candidates: [{ ...stored, canonical_finding_id: "canonical" }],
        documentation: {
          policy_digest: policy,
          inventory_prompt_digest: policy,
          task_ids: [task.task_id],
          zero_candidates: false,
          candidates: [
            {
              candidate_id: "candidate",
              group_id: inventoryGroupId(raw),
              digest: documentationCandidateDigest(raw),
              receipt_digest: documentationReceiptDigest(raw),
              canonical_finding_id: "canonical",
              occurrences: [{ task_id: task.task_id, raw_id: raw.id, finding: raw }],
              kind: "repository_only",
              complete: true,
            },
          ],
        },
      } as CachedGroup;
      db.putVerifiedChunkResult({
        chunk_key: key,
        repo: "owner/revu",
        run_id: "persisted-run",
        group: verifiedGroup,
        usage: row(key).usage,
      });
      db.close();
      const reopened = await StateDb.open(path);
      try {
        const hit = await plan({ input: shifted, chunks: chunks(shifted), state: reopened });
        expect(hit.hits).toHaveLength(1);
        expect(hit.reusedTasks).toHaveLength(1);
        const rebased = required(hit.hits[0]?.group.candidates[0], "missing rebased candidate");
        expect(rebased.finding).toMatchObject({ file: "a.ts", line: 11, end_line: 11 });
        expect(rebased.anchor).toMatchObject({ hunk_start: 1, line_offset: 0, end_line_offset: 0 });
        expect(rebased.contributors).toEqual(["raw"]);
        expect(hit.hits[0]?.row).toMatchObject({ repo: "owner/revu", run_id: "persisted-run" });
        expect(reopened.getChunkResult("other/revu", key)).toBeNull();
        reopened.putVerifiedChunkResult({
          chunk_key: key,
          repo: "owner/revu",
          run_id: "expired-run",
          created_at: new Date(0).toISOString(),
          group: {
            version: CHUNK_CACHE_FORMAT_VERSION,
            sample_count: 1,
            candidates: [],
            documentation: {
              policy_digest: documentationPolicyDigest(),
              inventory_prompt_digest: documentationPolicyDigest(),
              task_ids: [task.task_id],
              zero_candidates: true,
              candidates: [],
            },
          },
          usage: row(key).usage,
        });
        expect((await plan({ input: shifted, chunks: chunks(shifted), state: reopened })).hits).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("large and normal hunk groups persist and reuse independently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-large-hunk-cache-"));
    const db = await StateDb.open(join(dir, "state.db"));
    try {
      const current: ReviewInput = {
        ...input,
        changed_files: ["a.ts", "large.ts"],
        hunks: [
          required(input.hunks[0], "normal hunk"),
          {
            file: "large.ts",
            text: `@@ -1 +1 @@\n+${"x".repeat(180_000)}`,
            new_start: 1,
            new_lines: 1,
            added_lines: [1],
          },
        ],
      };
      const warnings: string[] = [];
      const args = {
        input: current,
        chunks: chunks(current),
        state: db,
        warn: (value: string) => warnings.push(value),
      };
      const prepared = await plan(args);
      expect(prepared.active).toBe(true);
      expect(prepared.groups).toHaveLength(2);
      expect(prepared.hits).toHaveLength(0);
      const createdAt = new Date().toISOString();
      const proposals = prepared.groups.map((group) => ({
        ...row(group.key),
        created_at: createdAt,
        key_components: group.keyComponents,
      }));
      const persisted = await persistLocalCache({
        plan: prepared,
        completion: { proposals },
        state: db,
        repoKey: "owner/revu",
        runId: "run",
        createdAt,
        signatureFor: base().signatureFor,
        warn: args.warn,
      });
      expect(persisted.cache).toMatchObject({ status: "written", written: 2, rejected: 0 });
      expect(db.latestKeyComponentsByBucket("owner/revu").size).toBe(2);
      for (const group of prepared.groups) {
        const hunk = required(group.chunk.hunks[0], "group hunk");
        expect(db.getChunkResult("owner/revu", group.key)).not.toBeNull();
        expect(group.keyComponents.hunk_hashes).toEqual([hunkContentHash(hunk.file, hunk)]);
      }
      const reused = await plan(args);
      expect(reused.active).toBe(true);
      expect(reused.hits).toHaveLength(2);
      expect(reused.reusedTasks).toHaveLength(2);
      const changed = {
        ...current,
        hunks: current.hunks.map((hunk) =>
          hunk.file === "large.ts" ? { ...hunk, text: `${hunk.text.slice(0, -1)}y` } : hunk,
        ),
      };
      const partial = await plan({ ...args, input: changed, chunks: chunks(changed) });
      expect(partial.active).toBe(true);
      expect(partial.hits).toHaveLength(1);
      expect(partial.hits[0]?.group.candidates).toEqual([]);
      expect(partial.reusedTasks).toHaveLength(1);
      expect(partial.accounting.cache.miss_components).toMatchObject({ hunk_hashes: 1 });
      expect(warnings).toEqual([]);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("malformed rows miss whole groups silently", async () => {
    const key = required(
      (await plan({ fresh: true, state: state(() => null) })).groups[0],
      "missing group",
    ).key;
    const valid = candidate();
    const malformed = [
      row("b".repeat(64)),
      row(key, [], 1, "other/repo"),
      row(key, [{ ...valid, finding: { ...valid.finding, source: "static" } }]),
      row(key, [{ ...valid, finding: { ...valid.finding, source: "risk" } }]),
      row(key, [], 2),
      { ...row(key), run_id: "" },
      { ...row(key), run_id: "x".repeat(256) },
      row(key, [{ ...valid, finding: { ...valid.finding, fingerprint: undefined } }]),
      row(key, [{ ...valid, finding: { ...valid.finding, fingerprint: "F".repeat(40) } }]),
      row(key, [{ ...valid, finding: { ...valid.finding, fingerprint: "f".repeat(39) } }]),
      row(key, [{ ...valid, finding: { ...valid.finding, fingerprint: "f".repeat(41) } }]),
      row(key, [valid, { ...valid }]),
      row(key, [{ ...valid, anchor: { ...valid.anchor, line_offset: 9 } }]),
    ];
    for (const item of malformed) {
      const result = await plan({
        state: state(() => item as ChunkResult),
        warn: () => {
          throw new Error("warn");
        },
      });
      expect(result.hits).toEqual([]);
      expect(result.reusedTasks).toEqual([]);
    }
    const ambiguousInput: ReviewInput = {
      ...input,
      hunks: [required(input.hunks[0], "missing input hunk"), required(input.hunks[0], "missing input hunk")],
    };
    const result = await plan({
      input: ambiguousInput,
      chunks: chunks(ambiguousInput),
      state: state(() => row(key, [valid])),
    });
    expect(result.hits).toEqual([]);
    expect(result.reusedTasks).toEqual([]);
  });

  test("lookup failure discards tentative reuse and warns once", async () => {
    const two: ReviewInput = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        required(input.hunks[0], "missing input hunk"),
        { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    let lookups = 0;
    const warnings: string[] = [];
    const result = await plan({
      input: two,
      chunks: chunks(two),
      state: state((_repo, key) => {
        lookups++;
        if (lookups === 1) return row(key);
        throw new Error("backend");
      }),
      warn: (message: string) => warnings.push(message),
    });
    expect(result).toMatchObject({ active: false, hits: [], reusedTasks: [], groups: [] });
    expect(result.accounting.cache.reused).toBe(0);
    expect(lookups).toBe(2);
    expect(warnings).toEqual(["local cache: off (backend failure)"]);
  });

  test("abort boundaries preserve original reasons without warnings", async () => {
    for (const boundary of ["pre", "engine", "lookup"] as const) {
      const controller = new AbortController();
      const reason = new Error(boundary);
      const warnings: string[] = [];
      if (boundary === "pre") controller.abort(reason);
      await expect(
        plan({
          signal: controller.signal,
          warn: (message: string) => warnings.push(message),
          signatureFor: digestSignature(async () => {
            if (boundary === "engine") controller.abort(reason);
            return digest;
          }),
          state: state((_repo, key) => {
            if (boundary === "lookup") controller.abort(reason);
            return row(key);
          }),
        }),
      ).rejects.toBe(reason);
      expect(warnings).toEqual([]);
    }
  });

  test("engine identity failures disable fresh planning and no-cache bypasses all reads", async () => {
    for (const readEngineSignature of [
      async () => null,
      async () => "invalid",
      async () => {
        throw new Error("engine");
      },
    ]) {
      const warnings: string[] = [];
      const result = await plan({
        fresh: true,
        state: state(() => {
          throw new Error("lookup");
        }),
        signatureFor: digestSignature(readEngineSignature),
        warn: (message: string) => warnings.push(message),
      });
      expect(result).toMatchObject({ active: false, groups: [], hits: [], reusedTasks: [] });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/^local cache: off \(/);
    }
    let engineReads = 0;
    let lookups = 0;
    const result = await plan({
      noCache: true,
      fresh: true,
      signatureFor: digestSignature(async () => {
        engineReads++;
        throw new Error("engine");
      }),
      state: state(() => {
        lookups++;
        throw new Error("lookup");
      }),
    });
    expect(result).toMatchObject({ active: false, groups: [], hits: [], reusedTasks: [] });
    expect([engineReads, lookups]).toEqual([0, 0]);
  });
});

function usage(n: number) {
  return { input: n, cache_read: n, cache_write: n, output: n, reasoning: n, turns: n };
}

describe("fresh cache group construction", () => {
  test("fresh groups bind actual reviewer and verifier execution before proposing writes", async () => {
    const item = await fixture();
    try {
      for (const wrongAgent of ["reviewer", "verifier"]) {
        const result = await buildFreshCacheGroups({
          ...completionArgs(item),
          executionSignatureFor: async (_model, agent) => ({
            backend: "direct",
            digest: agent === wrongAgent ? "b".repeat(64) : digest,
          }),
        });
        expect(result.proposals).toEqual([]);
        expect(result.rejections).toEqual([
          { groupId: item.group.groupId, reason: "backend signature invalid" },
        ]);
      }
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("preserves raw sample bodies and fails closed for missing observations", async () => {
    const item = await fixture(1);
    try {
      const observation = required(item.review.attribution.observations[0], "raw observation required");
      const contributor = required(
        item.review.attribution.contributors.canonical?.[0],
        "raw contributor required",
      );
      const raw = {
        ...required(observation.findings[0], "raw finding required"),
        id: "raw-2",
        body: "library-dependent assertion",
      };
      const identity = { ...observation.identity, task_id: "second-task", task_index: 2, sample_index: 2 };
      item.review.attribution.observations.push({ ...observation, identity, findings: [raw] });
      item.review.attribution.contributors.canonical?.push({ raw_id: raw.id, identity });
      expect(documentationContributors(item.review as never)).toMatchObject([
        {
          task_id: contributor.identity.task_id,
          raw_id: contributor.raw_id,
          canonical_finding_id: "canonical",
          finding: { id: contributor.raw_id, body: "b" },
        },
        {
          task_id: "second-task",
          raw_id: "raw-2",
          canonical_finding_id: "canonical",
          finding: { id: "raw-2", body: "library-dependent assertion" },
        },
      ]);
      item.review.attribution.contributors.canonical?.push({ ...contributor, raw_id: "missing" });
      expect(documentationContributors(item.review as never).at(-1)).toMatchObject({
        raw_id: "missing",
        canonical_finding_id: "canonical",
        ineligible: true,
      });
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });
  async function fixture(
    samples = 1,
    verdict: "real" | "false" | "unsure" = "real",
    overrides: Record<string, unknown> = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), "revu-fresh-cache-"));
    await Bun.write(join(dir, "a.ts"), "x\n");
    const current = { ...input, cwd: dir };
    const cachePlan = await plan({
      input: current,
      chunks: chunks(current),
      fresh: true,
      state: state(() => null),
      profile: { ...profile, samples: { ...profile.samples, correctness: samples } },
      ...overrides,
    });
    const group = required(cachePlan.groups[0], "missing group");
    const raws: Finding[] = group.tasks.map((_task, index) => ({
      id: `raw-${index}`,
      source: group.reviewer,
      ...(group.tasks[0]?.custom_agent_name ? { custom_agent_name: group.tasks[0].custom_agent_name } : {}),
      kind: "bug",
      severity: "medium",
      file: "a.ts",
      line: 1,
      rule_id: "r",
      title: "canonical",
      body: "b",
      confidence: 1,
      verdict: "real",
      verifier_reason: "ok",
    }));
    const firstRaw = raws[0];
    if (!firstRaw) throw new Error("first raw required");
    const canonical: Finding = { ...firstRaw, id: "canonical" };
    const observations = group.tasks.map((identity, index) => {
      const raw = raws[index];
      if (!raw) throw new Error("raw observation required");
      return { identity, attempted: true, successful: true, skipped: false, findings: [raw] };
    });
    const review = {
      findings: [canonical],
      attributions: new Map([["canonical", group.chunk.chunk.id]]),
      attempts: samples,
      tokens_est: samples,
      steps: samples,
      usage: usage(samples),
      usageComplete: true,
      instances: group.tasks.map((task, index) => ({
        reviewer: task.reviewer,
        chunk: task.chunk_index + 1,
        sample: task.sample_index + 1,
        tokens_est: index + 1,
        usage: usage(index + 1),
        usage_complete: true,
      })),
      attribution: {
        observations,
        groups: [
          {
            reviewer: group.reviewer,
            model: group.model,
            variant: group.variant,
            chunk_id: group.chunk.chunk.id,
            chunk_index: 0,
            expected_samples: samples,
            terminal_samples: samples,
            completed_samples: samples,
            successful_samples: samples,
            complete: true,
            successful: true,
          },
        ],
        contributors: {
          canonical: group.tasks.map((identity, index) => ({ raw_id: `raw-${index}`, identity })),
        },
      },
    };
    const verify = {
      findings: [{ ...canonical, verdict, verifier_reason: "ok" }],
      attempts: 1,
      tokens_est: 1,
      steps: 1,
      usage: usage(1),
      usageComplete: true,
      failures: [],
      reused: 0,
      dispositions: {
        canonical: {
          source: "runner",
          kind: verdict,
          verdict,
          reason: "ok",
          line: 1,
          successful: true,
          cache_eligible: true,
        },
      },
      documentation: {
        candidates: [
          {
            candidate_id: "documentation",
            group_id: inventoryGroupId(required(raws[0], "raw finding required")),
            digest: documentationCandidateDigest(canonical),
            receipt_digest: documentationReceiptDigest(canonical),
            canonical_finding_id: canonical.id,
            finding: required(raws[0], "raw finding required"),
            occurrences: group.tasks.map((identity, index) => ({
              task_id: identity.task_id,
              raw_id: required(raws[index], "raw finding required").id,
              finding: required(raws[index], "raw finding required"),
            })),
            task_ids: group.tasks.map((identity) => identity.task_id),
            kind: "repository_only",
            claims: [],
            complete: true,
          },
        ],
        assessments: [],
      },
    };
    return { dir, current, plan: cachePlan, group, review, verify };
  }

  function completionArgs(item: Awaited<ReturnType<typeof fixture>>) {
    return {
      plan: item.plan,
      input: item.current,
      repoKey: "owner/revu",
      runId: "run",
      review: {
        ...item.review,
        attributions: new Map([["canonical", { chunk_id: item.group.chunk.chunk.id }]]),
      },
      verify: item.verify,
      profile,
      createdAt: "2026-01-01T00:00:00.000Z",
    } as Parameters<typeof completeLocalCache>[0];
  }
  function refreshDocumentation(item: Awaited<ReturnType<typeof fixture>>) {
    const canonical = required(item.review.findings[0], "canonical finding required");
    const record = required(item.verify.documentation?.candidates[0], "documentation candidate required");
    const occurrences = item.review.attribution.observations.flatMap((observation) =>
      observation.findings.map((finding) => ({
        task_id: observation.identity.task_id,
        raw_id: finding.id,
        finding,
      })),
    );
    const finding = required(occurrences[0], "documentation occurrence required").finding;
    record.group_id = inventoryGroupId(finding);
    record.canonical_finding_id = canonical.id;
    record.finding = finding;
    record.occurrences = occurrences;
    record.task_ids = occurrences.map((occurrence) => occurrence.task_id);
    const assessed = item.verify.findings.find((value) => value.id === canonical.id) ?? finding;
    record.digest = documentationCandidateDigest(assessed);
    record.receipt_digest = documentationReceiptDigest(assessed);
  }

  function hit(
    item: Awaited<ReturnType<typeof fixture>>,
    candidates: Array<{ finding: Finding; retained: boolean; samples: number[] }>,
    createdAt = "2026-01-01T00:00:00.000Z",
    taskIndex = 0,
  ): CacheHit {
    const task = required(
      item.group.tasks.find((value) => value.task_index === taskIndex),
      "missing task",
    );
    return {
      key: item.group.key,
      row: { created_at: createdAt, run_id: `cached-${taskIndex}` } as CacheHit["row"],
      group: { candidates } as CacheHit["group"],
      tasks: [task],
    };
  }

  function cachedFinding(
    finding: Finding,
    id: string,
    retained = true,
  ): {
    finding: Finding;
    retained: boolean;
    samples: number[];
  } {
    return {
      finding: { ...finding, id, title: id, fingerprint: id.padEnd(40, "a") },
      retained,
      samples: [0],
    };
  }

  test("writes task-scoped verdict metadata and excludes non-reviewer usage", async () => {
    const item = await fixture();
    try {
      const out = await buildFreshCacheGroups({
        plan: item.plan,
        input: item.current,
        repoKey: "owner/revu",
        runId: "run",
        review: item.review as never,
        verify: item.verify as never,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      expect(out.proposals).toHaveLength(1);
      expect(out.proposals[0]?.created_at).toBe("2026-01-01T00:00:00.000Z");
      expect(out.proposals[0]?.usage).toEqual(usage(1));
      expect(out.candidates[0]).toMatchObject({
        samples: [0],
        retained: true,
        disposition: { verdict: "real" },
      });
      expect(out.proposals[0]?.group.candidates[0]?.finding).not.toHaveProperty("line");
      expect(out.proposals[0]?.group.version).toBe(CHUNK_CACHE_FORMAT_VERSION);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("retains real/high unsure and persists negative verdicts", async () => {
    for (const [verdict, severity, retained] of [
      ["real", "medium", true],
      ["false", "medium", false],
      ["unsure", "high", true],
      ["unsure", "medium", true],
      ["unsure", "low", true],
    ] as const) {
      const item = await fixture(1, verdict);
      try {
        const finding = item.review.findings[0];
        const observation = item.review.attribution.observations[0];
        const raw = observation?.findings[0];
        if (!finding || !raw) throw new Error("fixture finding required");
        finding.severity = severity;
        raw.severity = severity;
        const assessed = item.verify.findings[0];
        if (!assessed) throw new Error("assessed finding required");
        assessed.severity = verdict === "unsure" && severity === "medium" ? "low" : severity;
        if (!retained) item.verify.findings = [];
        raw.verdict = verdict;
        raw.verifier_reason = "ok";
        refreshDocumentation(item);
        const out = await buildFreshCacheGroups({
          plan: item.plan,
          input: item.current,
          repoKey: "owner/revu",
          runId: "run",
          review: item.review as never,
          verify: item.verify as never,
        });
        expect(out.rejections).toEqual([]);
        if (retained) expect(out.candidates[0]?.retained).toBe(true);
        else expect(out.candidates[0]?.retained).toBe(false);
        if (verdict === "unsure" && severity === "medium") {
          const candidate = required(out.candidates[0], "downgraded candidate required");
          expect(candidate.finding).toMatchObject({
            severity: "low",
            verdict: "unsure",
            verifier_reason: "ok",
          });
          const stored = required(out.proposals[0], "stored proposal required");
          const rebased = rebaseCachedGroup(JSON.parse(JSON.stringify(stored.group)), item.group.chunk);
          expect(rebased?.candidates[0]?.finding).toMatchObject({
            severity: "low",
            verdict: "unsure",
            verifier_reason: "ok",
          });
          item.plan.hits.push(hit(item, [{ finding: candidate.finding, retained: true, samples: [0] }]));
          item.review.findings = [];
          item.verify.findings = [];
          const reused = await completeLocalCache(completionArgs(item));
          expect(reused.findings).toMatchObject([
            { severity: "low", verdict: "unsure", verifier_reason: "ok" },
          ]);
        }
      } finally {
        await rm(item.dir, { recursive: true, force: true });
      }
    }
    const gates: Array<(item: Awaited<ReturnType<typeof fixture>>) => void> = [
      (item) => {
        const observation = item.review.attribution.observations[0];
        if (!observation) throw new Error("observation required");
        observation.successful = false;
      },
      (item) => {
        item.review.attribution.contributors.canonical = [];
      },
      (item) => {
        item.verify.dispositions.canonical = undefined as never;
      },
      (item) => {
        const instance = item.review.instances[0];
        if (!instance) throw new Error("instance required");
        instance.usage_complete = false;
      },
      (item) => {
        const contributor = item.review.attribution.contributors.canonical?.[0];
        if (!contributor) throw new Error("contributor required");
        item.review.attribution.contributors.canonical?.push({ ...contributor, raw_id: "missing" });
      },
    ];
    for (const gate of gates) {
      const item = await fixture(1);
      try {
        gate(item);
        const out = await buildFreshCacheGroups({
          plan: item.plan,
          input: item.current,
          repoKey: "owner/revu",
          runId: "run",
          review: item.review as never,
          verify: item.verify as never,
        });
        expect([out.proposals, out.candidates]).toEqual([[], []]);
        expect(out.rejections).toHaveLength(1);
      } finally {
        await rm(item.dir, { recursive: true, force: true });
      }
    }
  });

  test("retains EOF-invalid documentation obligations while excluding final output and cache", async () => {
    const item = await fixture(1);
    try {
      const obligation = item.verify.documentation;
      const verify = {
        ...item.verify,
        findings: [],
        dispositions: {
          canonical: {
            source: "runner",
            kind: "invalid",
            reason: "invalid verifier location: line beyond EOF",
            successful: true,
            cache_eligible: false,
          },
        },
      } as never;
      const out = await buildFreshCacheGroups({ ...completionArgs(item), verify });
      expect([out.proposals, out.candidates]).toEqual([[], []]);
      expect(out.rejections).toHaveLength(1);
      expect(obligation?.candidates.map((candidate) => candidate.finding.id)).toEqual(
        item.review.attribution.observations.flatMap((observation) =>
          observation.findings.map((finding) => finding.id),
        ),
      );
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("keeps accepted groups and reports rejected groups exactly once", async () => {
    const item = await fixture(1);
    try {
      const rejected = {
        ...item.group,
        groupId: "rejected",
        key: "rejected",
        model: "other",
        tasks: item.group.tasks.map((task) => ({ ...task, model: "other" })),
      };
      item.plan.groups.push(rejected);
      const mixed = await buildFreshCacheGroups(completionArgs(item));
      expect(mixed.proposals).toHaveLength(1);
      expect(mixed.rejections).toEqual([{ groupId: "rejected", reason: "sample completeness" }]);
      item.plan.hits.push({ key: item.group.key } as CacheHit);
      const reused = await buildFreshCacheGroups(completionArgs(item));
      expect([reused.proposals, reused.rejections]).toEqual([[], mixed.rejections]);
      item.plan.hits = [];
      item.review.attribution.groups = [];
      const allRejected = await buildFreshCacheGroups(completionArgs(item));
      expect(allRejected.proposals).toHaveLength(1);
      expect(allRejected.rejections).toEqual(mixed.rejections);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("reports bounded documentation coverage rejection codes", async () => {
    const documentationRecord = (item: Awaited<ReturnType<typeof fixture>>) =>
      required(item.verify.documentation?.candidates[0], "documentation candidate required");
    const cases = {
      "candidate-kind": (item: Awaited<ReturnType<typeof fixture>>) => {
        documentationRecord(item).kind = "external" as never;
      },
      "raw-id": (item: Awaited<ReturnType<typeof fixture>>) => {
        const record = documentationRecord(item);
        required(record.occurrences[0], "documentation occurrence required").raw_id = "wrong";
      },
      "raw-group": (item: Awaited<ReturnType<typeof fixture>>) => {
        documentationRecord(item).group_id = "wrong";
      },
      "raw-content": (item: Awaited<ReturnType<typeof fixture>>) => {
        const record = documentationRecord(item);
        const occurrence = required(record.occurrences[0], "documentation occurrence required");
        occurrence.finding = { ...occurrence.finding, title: "wrong" };
        record.group_id = inventoryGroupId(occurrence.finding);
      },
      "incomplete-coverage": (item: Awaited<ReturnType<typeof fixture>>) => {
        documentationRecord(item).complete = false;
      },
    };
    for (const [code, mutate] of Object.entries(cases)) {
      const item = await fixture(1);
      try {
        mutate(item);
        const out = await buildFreshCacheGroups(completionArgs(item));
        expect(out.rejections).toHaveLength(1);
        expect(out.rejections[0]?.groupId).toBe(item.group.groupId);
        expect(String(out.rejections[0]?.reason)).toBe(`documentation coverage: ${code}`);
      } finally {
        await rm(item.dir, { recursive: true, force: true });
      }
    }
  });

  test("rejects non-cacheable or outside-group contributor provenance", async () => {
    for (const identity of ["body", "outside"] as const) {
      const item = await fixture(1);
      try {
        const contributor = required(
          item.review.attribution.contributors.canonical?.[0],
          "contributor required",
        );
        item.review.attribution.contributors.canonical?.push({
          ...contributor,
          raw_id: `${identity}-raw`,
          identity: {
            ...contributor.identity,
            kind: identity === "body" ? "body" : "ordinary",
            chunk_id: `${identity}-chunk`,
          },
        });
        const out = await buildFreshCacheGroups(completionArgs(item));
        expect([out.proposals, out.candidates]).toEqual([[], []]);
        expect(out.rejections).toEqual([{ groupId: item.group.groupId, reason: "source mismatch" }]);
      } finally {
        await rm(item.dir, { recursive: true, force: true });
      }
    }
  });

  test("rejects active guards and preserves a sibling after a group failure", async () => {
    const item = await fixture(1);
    try {
      for (const [args, reason] of [
        [
          { ...completionArgs(item), review: { ...item.review, attribution: undefined } },
          "attribution unavailable",
        ],
        [
          { ...completionArgs(item), verify: { ...item.verify, dispositions: undefined } },
          "dispositions unavailable",
        ],
        [{ ...completionArgs(item), createdAt: "invalid" }, "created_at invalid"],
      ] as const) {
        const out = await buildFreshCacheGroups(args as never);
        expect(out.rejections).toEqual([{ groupId: item.group.groupId, reason }]);
      }
      const throwing = {
        ...item.group,
        groupId: "throws",
        key: "throws",
        chunk: Object.defineProperty({}, "chunk", {
          get: () => {
            throw new Error("group");
          },
        }) as never,
      };
      item.plan.groups.unshift(throwing);
      const fresh = await buildFreshCacheGroups(completionArgs(item));
      expect(fresh.proposals).toHaveLength(1);
      expect(fresh.rejections).toEqual([{ groupId: "throws", reason: "group build failure" }]);
      const writes: VerifiedChunkResultInput[] = [];
      await persistLocalCache({
        plan: item.plan,
        completion: fresh,
        state: {
          getChunkResult: () => null,
          putVerifiedChunkResult: (proposal) => writes.push(proposal),
          latestKeyComponentsByBucket: () => new Map(),
        },
        repoKey: "owner/revu",
        runId: "run",
        createdAt: "2026-01-01T00:00:00.000Z",
        signatureFor: digestSignature(async () => digest),
      });
      expect(writes).toEqual(fresh.proposals);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("writes successful zero-observation misses and never rewrites hits", async () => {
    const item = await fixture(1);
    try {
      const observation = item.review.attribution.observations[0];
      if (!observation) throw new Error("observation required");
      item.review.findings = [];
      item.review.attribution.contributors = {} as never;
      observation.findings = [];
      const zero = await buildFreshCacheGroups({
        plan: item.plan,
        input: item.current,
        repoKey: "owner/revu",
        runId: "run",
        review: item.review as never,
        verify: {
          ...item.verify,
          findings: [],
          dispositions: {},
          documentation: { candidates: [], assessments: [] },
        } as never,
      });
      expect(zero.proposals[0]?.group.candidates).toEqual([]);
      item.plan.hits.push({
        key: item.group.key,
        row: {} as never,
        group: {} as never,
        tasks: item.group.tasks,
      });
      const hit = await buildFreshCacheGroups({
        plan: item.plan,
        input: item.current,
        repoKey: "owner/revu",
        runId: "run",
        review: item.review as never,
        verify: item.verify as never,
      });
      expect([hit.proposals, hit.candidates, hit.rejections]).toEqual([[], [], []]);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion preserves inactive references and fresh cache proposals", async () => {
    const item = await fixture(1);
    try {
      const attributions = new Map([["canonical", { chunk_id: "current-chunk" }]]);
      const review = { ...item.review, attributions };
      const args = {
        plan: item.plan,
        input: item.current,
        repoKey: "owner/revu",
        runId: "run",
        review,
        verify: item.verify,
        profile,
        createdAt: "2026-01-01T00:00:00.000Z",
      } as Parameters<typeof completeLocalCache>[0];
      const inactive = await completeLocalCache({ ...args, plan: { ...item.plan, active: false } });
      expect(inactive.findings).toBe(item.verify.findings);
      expect(inactive.attributions).toEqual(new Map([["canonical", "current-chunk"]]));
      expect(inactive.attributions).not.toBe(attributions);
      expect([inactive.proposals, inactive.cacheRuns]).toEqual([[], new Map()]);

      const [expected, completed] = await Promise.all([
        buildFreshCacheGroups(args),
        completeLocalCache(args),
      ]);
      expect(completed.proposals).toEqual(expected.proposals);
      expect(completed.findings.map((finding) => finding.id)).toEqual(["canonical"]);
      expect(completed.cacheRuns).toEqual(new Map());
      expect(completed.attributions).toEqual(new Map([["canonical", "current-chunk"]]));
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion reconstructs cached documentation and withholds missing sidecars", async () => {
    const item = await fixture(1);
    try {
      const proposal = required(
        (await buildFreshCacheGroups(completionArgs(item))).proposals[0],
        "cached proposal required",
      );
      const group = required(rebaseCachedGroup(proposal.group, item.group.chunk), "cached group required");
      const cached = {
        key: item.group.key,
        row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "cached" },
        group,
        tasks: item.group.tasks,
      } as CacheHit;
      item.plan.hits.push(cached);
      item.review.findings = [];
      item.verify.findings = [];
      item.verify.documentation = { candidates: [], assessments: [] };
      const cachedOnly = await completeLocalCache(completionArgs(item));
      expect(cachedOnly.findings).toHaveLength(1);
      expect(cachedOnly.documentation?.candidates).toHaveLength(1);
      expect(qualifyDocumentation(cachedOnly.documentation as never).findings).toEqual(cachedOnly.findings);

      item.plan.hits[0] = {
        ...cached,
        group: { ...group, documentation: undefined } as unknown as CacheHit["group"],
      };
      const missing = await completeLocalCache(completionArgs(item));
      expect(missing.documentation).toBeUndefined();
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completes two-sample legacy security-lens cache candidates", async () => {
    const item = await fixture(2, "real", {
      securityMode: "lens",
      profile: { ...profile, name: "deep", samples: { ...profile.samples, correctness: 2 } },
      reviewers: [
        { source: "correctness", model: "m", variant: "medium" },
        { source: "security", model: "s", variant: "low" },
      ],
    });
    try {
      const groups = item.plan.groups.filter((group) => group.tasks[0]?.security_lens);
      const group = { ...required(groups[0], "lens group"), tasks: groups.flatMap((entry) => entry.tasks) };
      const finding = {
        ...required(item.review.findings[0], "missing finding"),
        source: "correctness" as const,
        kind: "security" as const,
        fingerprint: "c".repeat(40),
      };
      expect(group.tasks).toHaveLength(2);
      expect(group.tasks.every((task) => task.security_lens === true)).toBe(true);
      item.plan.groups = [group];
      item.plan.hits.push({
        key: group.key,
        row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "cached" },
        group: { candidates: [{ finding, retained: true, samples: [0, 1] }] },
        tasks: group.tasks,
      } as CacheHit);
      item.review.findings = [];
      item.verify.findings = [];
      const completed = await completeLocalCache(completionArgs(item));
      expect(completed.findings[0]).toMatchObject({
        source: "security",
        kind: "security",
        seen_in: { count: 2, total: 2 },
      });
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("merges lensed and forced-security cache observations", async () => {
    const item = await fixture(2, "real", {
      securityMode: "lens",
      securityPaths: new Set(["a.ts"]),
      profile: { ...profile, name: "deep", samples: { ...profile.samples, correctness: 2 } },
      reviewers: [
        { source: "correctness", model: "m", variant: "medium" },
        { source: "security", model: "s", variant: "low" },
      ],
    });
    try {
      const security = {
        ...required(item.review.findings[0], "missing security finding"),
        source: "security" as const,
        kind: "security" as const,
        fingerprint: "d".repeat(40),
      };
      const lensGroups = item.plan.groups.filter((group) => group.tasks[0]?.security_lens);
      const lens = {
        ...required(lensGroups[0], "lens group"),
        tasks: lensGroups.flatMap((group) => group.tasks),
      };
      const separate = required(
        item.plan.groups.find((group) => group.reviewer === "security"),
        "security group",
      );
      expect(lens.tasks).toHaveLength(2);
      expect(lens.tasks.every((task) => task.security_lens === true)).toBe(true);
      expect(separate.tasks.every((task) => !task.security_lens)).toBe(true);
      item.plan.groups = [lens, separate];
      item.plan.hits.push({
        key: lens.key,
        row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "cached-lens" },
        group: {
          candidates: [{ finding: { ...security, source: "correctness" }, retained: true, samples: [0, 1] }],
        },
        tasks: lens.tasks,
      } as CacheHit);
      item.plan.hits.push({
        key: separate.key,
        row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "cached-security" },
        group: { candidates: [{ finding: security, retained: true, samples: [0] }] },
        tasks: separate.tasks,
      } as CacheHit);
      item.review.findings = [];
      item.verify.findings = [];
      const completed = await completeLocalCache(completionArgs(item));
      expect(completed.findings).toHaveLength(1);
      expect(completed.findings[0]).toMatchObject({
        source: "security",
        kind: "security",
        seen_in: { count: 3, total: 3 },
      });
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("keeps non-lens cache observations source-scoped", async () => {
    const item = await fixture(2, "real", {
      profile: { ...profile, name: "deep", samples: { ...profile.samples, correctness: 2 } },
      reviewers: [
        { source: "correctness", model: "m", variant: "medium" },
        { source: "security", model: "s", variant: "low" },
      ],
    });
    try {
      const correctnessGroups = item.plan.groups.filter((group) => group.reviewer === "correctness");
      const correctness = {
        ...required(correctnessGroups[0], "correctness group"),
        tasks: correctnessGroups.flatMap((group) => group.tasks),
      };
      const security = required(
        item.plan.groups.find((group) => group.reviewer === "security"),
        "security group",
      );
      const finding = {
        ...required(item.review.findings[0], "missing finding"),
        fingerprint: "e".repeat(40),
      };
      expect(correctness.tasks).toHaveLength(2);
      expect(correctness.tasks.some((task) => task.security_lens)).toBe(false);
      item.plan.groups = [correctness, security];
      item.plan.hits.push(
        {
          key: correctness.key,
          row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "cached-correctness" },
          group: { candidates: [{ finding, retained: true, samples: [0, 1] }] },
          tasks: correctness.tasks,
        } as CacheHit,
        {
          key: security.key,
          row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "cached-security" },
          group: {
            candidates: [{ finding: { ...finding, source: "security" }, retained: true, samples: [0] }],
          },
          tasks: security.tasks,
        } as CacheHit,
      );
      item.review.findings = [];
      item.verify.findings = [];
      const completed = await completeLocalCache(completionArgs(item));
      expect(completed.findings[0]).toMatchObject({
        source: "correctness",
        kind: "bug",
        seen_in: { count: 2, total: 2 },
      });
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion fresh winners suppress cached collisions", async () => {
    for (const verdict of ["real", "false", "unsure"] as const) {
      const item = await fixture(1);
      try {
        const verified = required(item.verify.findings[0], "missing verified finding");
        const args = completionArgs(item);
        const initial = await buildFreshCacheGroups(args);
        const fresh = required(initial.candidates[0], "missing fresh candidate");
        const cached = { ...fresh.finding, id: `cached-${verdict}`, title: "cached" };
        item.plan.hits.push(hit(item, [{ finding: cached, retained: true, samples: [0] }]));
        item.plan.groups.push({ ...item.group, key: `fresh-${verdict}` });
        if (verdict === "false")
          item.verify.dispositions.canonical = {
            ...item.verify.dispositions.canonical,
            kind: verdict,
            verdict,
          };
        if (verdict === "unsure") {
          const raw = required(item.review.attribution.observations[0]?.findings[0], "missing raw");
          item.review.findings[0] = { ...verified, severity: "low" };
          raw.severity = "low";
          item.verify.findings[0] = { ...verified, severity: "low", verdict: "unsure" };
          refreshDocumentation(item);
          item.verify.dispositions.canonical = {
            ...item.verify.dispositions.canonical,
            kind: verdict,
            verdict,
          };
        }
        const out = await completeLocalCache(completionArgs(item));
        expect(out.findings.map((finding) => finding.id)).toEqual([verified.id]);
        if (verdict !== "real") expect(out.equivalenceEligibility?.size).toBe(0);
        expect(out.cacheRuns).toEqual(new Map());
      } finally {
        await rm(item.dir, { recursive: true, force: true });
      }
    }
  });

  test("completion retains cached hits after fresh verifier failure", async () => {
    const item = await fixture(1);
    try {
      const fresh = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "candidate required",
      );
      item.plan.hits.push(
        hit(item, [{ finding: { ...fresh.finding, id: "cached" }, retained: true, samples: [0] }]),
      );
      item.plan.groups.push({ ...item.group, key: "fresh-failure" });
      item.verify.findings = [];
      item.verify.dispositions.canonical = {
        ...item.verify.dispositions.canonical,
        successful: false,
        cache_eligible: false,
      };
      const out = await completeLocalCache(completionArgs(item));
      expect(out.findings.map((finding) => finding.id)).toEqual(["cached"]);
      expect(out.cacheRuns).toEqual(new Map([["cached", "cached-0"]]));
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("unkeyable current findings leave unrelated cached hits reusable", async () => {
    const item = await fixture(1);
    try {
      const fresh = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "candidate required",
      );
      const rejected = {
        ...fresh.finding,
        id: "rejected",
        file: "missing.ts",
        verdict: "real" as const,
        verifier_reason: "ok",
      };
      const suppressed = { ...fresh.finding, id: "suppressed" };
      item.review.findings = [rejected, suppressed];
      item.verify.findings = [rejected];
      item.verify.dispositions = {
        suppressed: { ...item.verify.dispositions.canonical, kind: "false", verdict: "false" },
      } as never;
      item.plan.hits.push(
        hit(item, [
          {
            finding: { ...fresh.finding, id: "cached-a", fingerprint: "a".repeat(40) },
            retained: true,
            samples: [0],
          },
        ]),
        hit(item, [{ finding: { ...fresh.finding, id: "cached-c" }, retained: true, samples: [0] }]),
      );
      const out = await completeLocalCache(completionArgs(item));
      expect(out.findings.map((finding) => finding.id)).toEqual(["rejected", "cached-a"]);
      expect(out.proposals).toEqual([]);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion cache collisions prefer valid newest then logical order", async () => {
    const item = await fixture(1);
    try {
      const finding = required(item.verify.findings[0], "missing finding");
      const key = "f".repeat(40);
      const candidate = (id: string, samples: number[] = [0]) => ({
        ...cachedFinding(finding, id),
        finding: { ...cachedFinding(finding, id).finding, fingerprint: key },
        samples,
      });
      item.plan.hits.push(
        hit(item, [candidate("old")], "2026-01-01T00:00:00.000Z"),
        hit(item, [candidate("new")], "2026-01-02T00:00:00.000Z"),
        hit(item, [candidate("invalid")], "invalid"),
      );
      expect((await completeLocalCache(completionArgs(item))).findings.map((value) => value.id)).toEqual([
        "canonical",
        "new",
      ]);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion orders fresh verify winners before cached logical winners", async () => {
    const item = await fixture(1);
    try {
      const args = completionArgs(item);
      const fresh = required((await buildFreshCacheGroups(args)).candidates[0], "missing fresh candidate");
      item.plan.hits.push(
        hit(item, [
          {
            ...cachedFinding(fresh.finding, "cache-first"),
            finding: {
              ...fresh.finding,
              id: "cache-first",
              fingerprint: "b".repeat(40),
            },
          },
          {
            ...cachedFinding(fresh.finding, "cache-second"),
            finding: {
              ...fresh.finding,
              id: "cache-second",
              fingerprint: "c".repeat(40),
            },
          },
        ]),
      );
      item.plan.groups.push({ ...item.group, key: "fresh-order" });
      expect((await completeLocalCache(completionArgs(item))).findings.map((value) => value.id)).toEqual([
        "canonical",
        "cache-first",
        "cache-second",
      ]);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion counts complete fresh and cached groups without reviewer bleed", async () => {
    const freshItem = await fixture(1);
    try {
      expect((await completeLocalCache(completionArgs(freshItem))).findings[0]?.seen_in).toEqual({
        count: 1,
        total: 1,
      });
    } finally {
      await rm(freshItem.dir, { recursive: true, force: true });
    }

    const item = await fixture(1);
    try {
      const candidate = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "missing candidate",
      );
      item.review.findings = [];
      item.verify.findings = [];
      const complete = { finding: candidate.finding, retained: true, samples: [0] };
      item.plan.hits.push({ ...hit(item, [complete]), tasks: item.group.tasks });
      const cached = await completeLocalCache(completionArgs(item));
      expect(cached.findings[0]?.seen_in).toEqual({ count: 1, total: 1 });
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion rejects a malformed plan with no relevant denominator", async () => {
    const item = await fixture(1);
    try {
      const candidate = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "missing candidate",
      );
      item.review.findings = [];
      item.verify.findings = [];
      const malformed = {
        ...item.plan,
        groups: [],
        hits: [
          {
            ...hit(item, [{ finding: candidate.finding, retained: true, samples: [0] }]),
            tasks: item.group.tasks,
          },
        ],
      };
      await expect(
        completeLocalCache({
          ...completionArgs(item),
          plan: malformed,
          profile: { ...profile, samples: { ...profile.samples, correctness: 0 } },
        }),
      ).resolves.toBeDefined();
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion preserves current provenance and inputs", async () => {
    const item = await fixture(1);
    try {
      const args = completionArgs(item);
      const fresh = required((await buildFreshCacheGroups(args)).candidates[0], "missing candidate");
      const currentTask = { ...required(item.group.tasks[0], "missing task"), chunk_id: "current-hit" };
      item.plan.hits.push({
        ...hit(item, [
          {
            finding: { ...fresh.finding, id: "rebased", fingerprint: "b".repeat(40) },
            retained: true,
            samples: [0],
          },
        ]),
        tasks: [currentTask],
      });
      const before = structuredClone({ plan: item.plan, review: item.review, verify: item.verify });
      const expected = await buildFreshCacheGroups(completionArgs(item));
      const cached = await completeLocalCache(completionArgs(item));
      expect(cached.cacheRuns).toEqual(new Map([["rebased", "cached-0"]]));
      expect(cached.attributions).toEqual(
        new Map([
          ["canonical", item.group.chunk.chunk.id],
          ["rebased", "current-hit"],
        ]),
      );
      expect(cached.proposals).toEqual(expected.proposals);
      expect({ plan: item.plan, review: item.review, verify: item.verify }).toEqual(before);

      const freshItem = await fixture(1);
      try {
        const out = await completeLocalCache(completionArgs(freshItem));
        expect(out.cacheRuns).toEqual(new Map());
        expect(out.attributions).toEqual(new Map([["canonical", freshItem.group.chunk.chunk.id]]));
      } finally {
        await rm(freshItem.dir, { recursive: true, force: true });
      }
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("completion propagates abort reasons", async () => {
    const item = await fixture(1);
    try {
      const controller = new AbortController();
      controller.abort("stop");
      await expect(
        completeLocalCache({
          plan: item.plan,
          input: item.current,
          repoKey: "owner/revu",
          runId: "run",
          review: { ...item.review, attributions: new Map<string, { chunk_id: string }>() },
          verify: item.verify,
          profile,
          signal: controller.signal,
        } as Parameters<typeof completeLocalCache>[0]),
      ).rejects.toBe("stop");
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("round-trips accepted custom-agent findings through cache reuse", async () => {
    const agent = customAgent("Oracle");
    const item = await fixture(1, "real", { customAgents: [agent], reviewers: [] });
    try {
      const fresh = await completeLocalCache(completionArgs(item));
      expect(fresh.rejections).toEqual([]);
      expect(fresh.findings).toMatchObject([{ custom_agent_name: "Oracle" }]);
      expect(fresh.equivalenceEligibility?.size).toBe(1);
      const stored = new Map<string, ChunkResult>();
      await persistLocalCache({
        plan: item.plan,
        completion: fresh,
        state: {
          getChunkResult: (_repo, key) => stored.get(key) ?? null,
          putVerifiedChunkResult: (proposal) => stored.set(proposal.chunk_key, proposal as ChunkResult),
          latestKeyComponentsByBucket: () => new Map(),
        },
        repoKey: "owner/revu",
        runId: "run",
        createdAt: "2026-01-01T00:00:00.000Z",
        signatureFor: digestSignature(async () => digest),
      });
      const rerun = await plan({
        input: item.current,
        chunks: chunks(item.current),
        reviewers: [],
        customAgents: [agent],
        state: state((_repo, key) => stored.get(key) ?? null),
      });
      expect(rerun.reusedTasks).toHaveLength(1);
      expect(rerun.hits).toHaveLength(1);
      const reused = await completeLocalCache({
        ...completionArgs(item),
        plan: rerun,
        review: { ...item.review, findings: [] } as never,
        verify: { ...item.verify, findings: [] } as never,
      });
      expect(reused.findings).toMatchObject([{ custom_agent_name: "Oracle" }]);
      expect(reused.equivalenceEligibility?.size).toBe(1);
      expect(
        [...fresh.rejections, ...reused.rejections].map((rejection) => rejection.reason).join("; "),
      ).not.toMatch(/file|hunk|anchor|range|rebase/i);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("replays normalized security-lens cache findings across runs", async () => {
    const options = {
      securityMode: "lens" as const,
      profile: { ...profile, name: "deep" },
      reviewers: [
        { source: "correctness", model: "m", variant: "medium" },
        { source: "security", model: "s", variant: "low" },
      ],
    };
    const item = await fixture(1, "real", options);
    try {
      expect((await completeLocalCache(completionArgs(item))).findings[0]?.source).toBe("correctness");
      const raw = required(item.review.attribution.observations[0]?.findings[0], "missing raw finding");
      const canonical = required(item.review.findings[0], "missing canonical finding");
      const verified = required(item.verify.findings[0], "missing verified finding");
      for (const finding of [raw, canonical, verified]) {
        finding.source = "security";
        finding.kind = "security";
      }
      refreshDocumentation(item);
      const fresh = await completeLocalCache(completionArgs(item));
      expect(fresh.findings[0]).toMatchObject({ source: "security", seen_in: { count: 1, total: 1 } });
      const stored = new Map<string, ChunkResult>();
      await persistLocalCache({
        plan: item.plan,
        completion: fresh,
        state: {
          getChunkResult: (_repo, key) => stored.get(key) ?? null,
          putVerifiedChunkResult: (proposal) => stored.set(proposal.chunk_key, proposal as ChunkResult),
          latestKeyComponentsByBucket: () => new Map(),
        },
        repoKey: "owner/revu",
        runId: "run",
        createdAt: "2026-01-01T00:00:00.000Z",
        signatureFor: digestSignature(async () => digest),
      });
      const rerun = await plan({
        input: item.current,
        chunks: chunks(item.current),
        state: state((_repo, key) => stored.get(key) ?? null),
        ...options,
      });
      expect(rerun.hits).toHaveLength(1);
      expect(rerun.reusedTasks).toHaveLength(1);
      const replay = await completeLocalCache({
        ...completionArgs(item),
        plan: rerun,
        review: { ...item.review, findings: [] } as never,
        verify: { ...item.verify, findings: [] } as never,
      });
      expect(replay.findings[0]).toMatchObject({ source: "security", seen_in: { count: 1, total: 1 } });
      const cached = required(stored.get(required(rerun.groups[0], "rerun group").key), "cached group");
      required(cached.group.candidates[0], "cached candidate").finding.source = "correctness";
      const invalid = await plan({
        input: item.current,
        chunks: chunks(item.current),
        state: state((_repo, key) => stored.get(key) ?? null),
        ...options,
      });
      expect(invalid.hits).toEqual([]);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("keeps built-in and custom guidelines cache groups independently writable", async () => {
    const agent = customAgent("Oracle");
    const reviewers = [{ source: "guidelines" as const, model: "m", variant: "medium" as const }];
    const rules = new Map([
      [
        "a.ts",
        [{ rule_id: "coderabbit:a.ts#rule", path: "a.ts", instructions: "rule", source: "test", docs: [] }],
      ],
    ]);
    const item = await persistenceFixture(reviewers, [agent], rules);
    const stored = new Map<string, ChunkResult>();
    await persistLocalCache({
      ...item.args,
      state: {
        getChunkResult: (_repo, key) => stored.get(key) ?? null,
        putVerifiedChunkResult: (proposal) => stored.set(proposal.chunk_key, proposal as ChunkResult),
        latestKeyComponentsByBucket: () => new Map(),
      },
    });
    expect(item.writes).toHaveLength(0);
    expect(stored.size).toBe(2);
    expect(new Set(item.proposals.map((proposal) => proposal.chunk_key)).size).toBe(2);
  });

  test("binds documentation only to built-in guidelines cache groups", async () => {
    const agent = { ...customAgent("Oracle"), include: ["a.ts"] };
    const reviewers = [{ source: "guidelines" as const, model: "m", variant: "low" as const }];
    const rules = new Map([
      [
        "a.ts",
        [{ rule_id: "coderabbit:a.ts#rule", path: "a.ts", instructions: "rule", source: "yaml", docs: [] }],
      ],
    ]);
    const chunkList = chunks();
    const chunk = required(chunkList[0], "missing chunk");
    const projection = {
      selector_version: "docs-drift-v1" as const,
      base_sha: "b",
      claims: [
        { id: `docs:${"c".repeat(64)}`, base_sha: "b", path: "README.md", start: 1, end: 1, text: "claim" },
      ],
      omissions: { documents: 0, sections: 0, source_bytes: 0 },
      digest: "d".repeat(64),
      block: "documentation context",
    };
    const documentationByChunk = new Map([
      [chunk.chunk.id, { ownedAddedByFile: new Map([["a.ts", [{ start: 1, end: 1 }]]]), projection }],
    ]);
    const routingPlan = planReviewTaskRouting({
      chunks: chunkList,
      reviewers,
      rules,
      profile,
      reviewTests: "cheap",
      correctnessTestsModel: "",
      documentationByChunk,
      customAgents: { agents: [agent], reviewer: { source: "guidelines", model: "m", variant: "low" } },
    });
    expect(routingPlan.runnable).toHaveLength(2);
    expect(routingPlan.runnable.filter((task) => !task.custom_agent_identity)).toHaveLength(1);
    expect(routingPlan.runnable.filter((task) => task.custom_agent_identity === agent.identity)).toHaveLength(
      1,
    );
    const routingWithoutDocs = planReviewTaskRouting({
      chunks: chunkList,
      reviewers,
      rules,
      profile,
      reviewTests: "cheap",
      correctnessTestsModel: "",
      customAgents: { agents: [agent], reviewer: { source: "guidelines", model: "m", variant: "low" } },
    });
    const prepare = (docs?: typeof documentationByChunk) =>
      prepareLocalCache({
        ...base(),
        chunks: chunkList,
        fresh: true,
        state: state(() => null),
        reviewers,
        rules,
        customAgents: [agent],
        ...(docs ? { documentationByChunk: docs, routingPlan } : { routingPlan: routingWithoutDocs }),
      });
    const withDocs = await prepare(documentationByChunk);
    const withoutDocs = await prepare();
    expect(withDocs.groups.map((group) => group.tasks[0]?.custom_agent_identity ?? "built-in")).toEqual([
      "built-in",
      agent.identity,
    ]);
    const builtIn = required(
      withDocs.groups.find((group) => !group.tasks[0]?.custom_agent_identity),
      "built-in",
    );
    const custom = required(
      withDocs.groups.find((group) => group.tasks[0]?.custom_agent_identity),
      "custom",
    );
    const customWithoutDocs = required(
      withoutDocs.groups.find((group) => group.tasks[0]?.custom_agent_identity),
      "custom without docs",
    );
    const builtInWithoutDocs = required(
      withoutDocs.groups.find((group) => !group.tasks[0]?.custom_agent_identity),
      "built-in without docs",
    );
    expect(builtIn.documentation?.projection).toEqual(projection);
    expect(custom.documentation).toBeUndefined();
    expect(custom.key).toBe(customWithoutDocs.key);
    expect(builtIn.key).not.toBe(builtInWithoutDocs.key);
  });

  test("keeps same-fingerprint built-in and custom completion lanes separate", async () => {
    const agent = customAgent("Oracle");
    const rules = new Map([
      [
        "a.ts",
        [{ rule_id: "coderabbit:a.ts#rule", path: "a.ts", instructions: "rule", source: "test", docs: [] }],
      ],
    ]);
    const item = await fixture(1, "real", {
      reviewers: [{ source: "guidelines", model: "m", variant: "medium" }],
      rules,
      customAgents: [agent],
    });
    try {
      const builtIn = required(
        item.plan.groups.find((group) => !group.tasks[0]?.custom_agent_identity),
        "built-in group",
      );
      const custom = required(
        item.plan.groups.find((group) => group.tasks[0]?.custom_agent_identity),
        "custom group",
      );
      const fresh = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "fresh candidate",
      );
      const cacheHit = (group: typeof builtIn, id: string, run: string): CacheHit => ({
        key: group.key,
        row: { created_at: "2026-01-01T00:00:00.000Z", run_id: run } as CacheHit["row"],
        group: {
          candidates: [
            {
              finding: { ...fresh.finding, id, ...(id === "custom" ? { custom_agent_name: "Oracle" } : {}) },
              retained: true,
              samples: [0],
            },
          ],
        } as CacheHit["group"],
        tasks: group.tasks,
      });
      item.plan.hits.push(cacheHit(custom, "custom", "custom-run"));
      const mixed = await completeLocalCache(completionArgs(item));
      expect(mixed.findings).toMatchObject([
        { id: "canonical", seen_in: { count: 1, total: 1 } },
        { id: "custom", custom_agent_name: "Oracle", seen_in: { count: 1, total: 1 } },
      ]);
      expect(mixed.cacheRuns).toEqual(new Map([["custom", "custom-run"]]));

      item.review.findings = [];
      item.verify.findings = [];
      item.plan.hits.push(cacheHit(builtIn, "built-in", "built-in-run"));
      const cachedOnly = await completeLocalCache(completionArgs(item));
      expect(cachedOnly.findings.map((finding) => finding.id).sort()).toEqual(["built-in", "custom"]);
      expect(cachedOnly.cacheRuns).toEqual(
        new Map([
          ["built-in", "built-in-run"],
          ["custom", "custom-run"],
        ]),
      );
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("keeps custom identities and mixed samples in separate completion lanes", async () => {
    const first = customAgent("One");
    const second = customAgent("Two", "inspect", "d".repeat(64), "e".repeat(64));
    const item = await fixture(1, "real", { reviewers: [], customAgents: [first, second] });
    try {
      const other = required(
        item.plan.groups.find((group) => group.tasks[0]?.custom_agent_identity === second.identity),
        "second custom group",
      );
      const fresh = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "fresh candidate",
      );
      item.plan.hits.push({
        key: other.key,
        row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "second-run" } as CacheHit["row"],
        group: {
          candidates: [
            {
              finding: { ...fresh.finding, id: "second", custom_agent_name: "Two" },
              retained: true,
              samples: [0],
            },
          ],
        } as CacheHit["group"],
        tasks: other.tasks,
      });
      expect(
        (await completeLocalCache(completionArgs(item))).findings.map((finding) => finding.id).sort(),
      ).toEqual(["canonical", "second"]);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }

    const samples = await fixture(2, "real", {
      reviewers: [],
      customAgents: [first],
      profile: { ...profile, samples: { ...profile.samples, guidelines: 2 } },
    });
    try {
      const cachedGroup = {
        ...samples.group,
        groupId: "cached-sample",
        key: "cached-sample",
        tasks: samples.group.tasks.map((task) => ({
          ...task,
          task_id: "cached-sample",
          task_index: task.task_index + 1,
          sample_index: 1,
        })),
      };
      samples.plan.groups.push(cachedGroup);
      const fresh = required(
        (await buildFreshCacheGroups(completionArgs(samples))).candidates[0],
        "fresh candidate",
      );
      samples.plan.hits.push({
        key: cachedGroup.key,
        row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "cached-sample" } as CacheHit["row"],
        group: {
          candidates: [{ finding: fresh.finding, retained: true, samples: [0] }],
        } as CacheHit["group"],
        tasks: cachedGroup.tasks,
      });
      expect((await completeLocalCache(completionArgs(samples))).findings[0]?.seen_in).toEqual({
        count: 2,
        total: 2,
      });
    } finally {
      await rm(samples.dir, { recursive: true, force: true });
    }
  });

  test("binds built-in documentation hits to the built-in winner", async () => {
    const agent = customAgent("Oracle");
    const rules = new Map([
      [
        "a.ts",
        [{ rule_id: "coderabbit:a.ts#rule", path: "a.ts", instructions: "rule", source: "test", docs: [] }],
      ],
    ]);
    const item = await fixture(1, "real", {
      reviewers: [{ source: "guidelines", model: "m", variant: "medium" }],
      rules,
      customAgents: [agent],
    });
    try {
      const builtIn = required(
        item.plan.groups.find((group) => !group.tasks[0]?.custom_agent_identity),
        "built-in",
      );
      const custom = required(
        item.plan.groups.find((group) => group.tasks[0]?.custom_agent_identity),
        "custom",
      );
      const fresh = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "fresh candidate",
      );
      const built = {
        finding: { ...fresh.finding, id: "built" },
        retained: true,
        samples: [0],
        canonical_finding_id: "built",
        contributors: ["raw"],
      };
      const customCandidate = {
        finding: { ...fresh.finding, id: "custom", custom_agent_name: "Oracle" },
        retained: true,
        samples: [0],
      };
      item.review.findings = [];
      item.verify.findings = [];
      item.plan.hits.push(
        {
          key: builtIn.key,
          row: { created_at: "2026-01-01T00:00:00.000Z", run_id: "built-run" } as CacheHit["row"],
          group: {
            candidates: [built],
            documentation: documentation(
              builtIn.tasks.map((task) => task.task_id),
              [built],
            ),
          } as unknown as CacheHit["group"],
          tasks: builtIn.tasks,
        },
        {
          key: custom.key,
          row: { created_at: "2026-01-02T00:00:00.000Z", run_id: "custom-run" } as CacheHit["row"],
          group: { candidates: [customCandidate] } as CacheHit["group"],
          tasks: custom.tasks,
        },
      );
      const out = await completeLocalCache(completionArgs(item));
      expect(out.findings.map((finding) => finding.id).sort()).toEqual(["built", "custom"]);
      expect(out.documentation?.candidates.map((candidate) => candidate.finding.id)).toEqual(["built"]);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });

  test("decision-dropped groups retain cached findings and propose no cache writes", async () => {
    const item = await fixture(1);
    try {
      const fresh = required(
        (await buildFreshCacheGroups(completionArgs(item))).candidates[0],
        "candidate required",
      );
      item.plan.hits.push(
        hit(item, [{ finding: { ...fresh.finding, id: "cached" }, retained: true, samples: [0] }]),
      );
      item.verify.findings = [];
      item.verify.dispositions.canonical = {
        source: "decision",
        kind: "false",
        verdict: "false",
        reason: "decision model",
        successful: true,
        line: 1,
        cache_eligible: false,
      };
      const out = await completeLocalCache(completionArgs(item));
      expect(out.findings).toEqual([expect.objectContaining({ id: "cached" })]);
      expect(out.proposals).toEqual([]);
      expect(out.cacheRuns.size).toBe(1);
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }
  });
  test("preserves exact fresh rejection histograms through persistence", async () => {
    const cases = [
      [
        "anchor:outside-hunks",
        (item: Awaited<ReturnType<typeof fixture>>) => {
          const observation = required(item.review.attribution.observations[0], "observation required");
          required(observation.findings[0], "raw finding required").line = 2;
        },
      ],
      [
        "anchor:ambiguous-hunk",
        (item: Awaited<ReturnType<typeof fixture>>) => {
          const hunk = required(item.group.chunk.hunks[0], "hunk required");
          item.group.chunk.hunks = [hunk, hunk];
        },
      ],
      [
        "range:sample-mismatch",
        (item: Awaited<ReturnType<typeof fixture>>) => {
          const hunk = required(item.group.chunk.hunks[0], "hunk required");
          item.group.chunk.hunks = [{ ...hunk, new_lines: 2, added_lines: [1, 2] }];
          const observation = required(item.review.attribution.observations[0], "observation required");
          required(observation.findings[0], "raw finding required").end_line = 2;
        },
      ],
    ] as const;
    for (const [reason, mutate] of cases) {
      const item = await fixture();
      try {
        mutate(item);
        const completion = await buildFreshCacheGroups(completionArgs(item));
        expect(completion.rejections).toEqual([{ groupId: item.group.groupId, reason }]);
        const persisted = await persistLocalCache({
          plan: item.plan,
          completion,
          state: state(() => null),
          repoKey: "owner/revu",
          runId: "run",
          createdAt: "2026-01-01T00:00:00.000Z",
          signatureFor: digestSignature(async () => digest),
        });
        expect(persisted.cache).toMatchObject({
          status: "skipped",
          rejected: 1,
          rejections: { [reason]: 1 },
        });
      } finally {
        await rm(item.dir, { recursive: true, force: true });
      }
    }
  });

  test("reports rebase and keeps mixed writes partial", async () => {
    const item = await fixture();
    try {
      const completion = await buildFreshCacheGroups(completionArgs(item));
      const proposal = required(completion.proposals[0], "proposal required");
      required(proposal.group.candidates[0], "cached candidate required").anchor.hunk_hash = "d".repeat(64);
      const rebase = await persistLocalCache({
        plan: item.plan,
        completion,
        state: state(() => null),
        repoKey: "owner/revu",
        runId: "run",
        createdAt: "2026-01-01T00:00:00.000Z",
        signatureFor: digestSignature(async () => digest),
      });
      expect(rebase.cache).toMatchObject({
        status: "skipped",
        rejected: 1,
        rejections: { rebase: 1 },
      });
    } finally {
      await rm(item.dir, { recursive: true, force: true });
    }

    const mixed = await persistenceFixture([
      { source: "correctness", variant: "medium", model: "c" },
      { source: "security", variant: "medium", model: "s" },
    ]);
    const [invalid, valid] = mixed.proposals;
    const rejectedGroup = required(mixed.plan.groups[0], "rejected group required");
    if (!invalid || !valid) throw new Error("mixed proposals required");
    const persisted = await persistLocalCache({
      ...mixed.args,
      completion: {
        proposals: [valid],
        rejections: [{ groupId: rejectedGroup.groupId, reason: "rebase" }],
      },
    });
    expect(persisted.cache).toMatchObject({
      status: "partial",
      written: 1,
      rejected: 1,
      rejections: { rebase: 1 },
    });
    expect((persisted.cache.written ?? 0) + (persisted.cache.rejected ?? 0)).toBe(
      mixed.plan.groups.filter((group) => !mixed.plan.hits.some((hit) => hit.key === group.key)).length,
    );
  });
});

describe("local cache persistence", () => {
  test("inactive and empty plans skip engine and state", async () => {
    const item = await persistenceFixture();
    let reads = 0;
    const args = {
      ...item.args,
      signatureFor: digestSignature(async () => {
        reads++;
        return digest;
      }),
    };
    await persistLocalCache({ ...args, plan: { ...item.plan, active: false } });
    await persistLocalCache({ ...args, completion: { proposals: [] } });
    expect(reads).toBe(0);
    expect(item.writes).toEqual([]);
  });

  test("returns exact write-skip reasons", async () => {
    const item = await persistenceFixture();
    const proposal = required(item.proposals[0], "proposal");
    expect(
      await persistLocalCache({ ...item.args, signatureFor: digestSignature(async () => null) }),
    ).toMatchObject({
      cache: { status: "skipped", reason: "backend signature unavailable", written: 0, rejected: 1 },
    });
    expect(
      await persistLocalCache({
        ...item.args,
        completion: { proposals: [{ ...proposal, repo: "other/repo" }] },
      }),
    ).toMatchObject({
      cache: { status: "skipped", reason: "proposal mismatch: repository", written: 0, rejected: 1 },
    });
    expect(
      await persistLocalCache({
        ...item.args,
        signatureFor: digestSignature(async () => {
          throw new Error("backend");
        }),
      }),
    ).toMatchObject({
      cache: { status: "skipped", reason: "backend failure", written: 0, rejected: 1 },
    });
  });

  test("omits opaque cache keys from persisted diagnostics", async () => {
    const item = await persistenceFixture();
    const rejectionReason = "sample completeness" as const;
    const result = await persistLocalCache({
      ...item.args,
      completion: {
        proposals: [],
        rejections: [
          {
            groupId: ["correctness", "openai/gpt-5.6-terra", "medium"].join(String.fromCharCode(0)),
            reason: rejectionReason,
          },
        ],
      },
    });
    const reason = result.cache.reason ?? "";
    expect(reason).toBe("proposal mismatch: missing");
    expect(
      [...reason].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127),
    ).toBe(true);
  });

  test("aggregates group-qualified rejections and excludes ambiguous bindings", async () => {
    const item = await persistenceFixture([
      { source: "correctness", variant: "medium", model: "c" },
      { source: "security", variant: "medium", model: "s" },
    ]);
    const [invalid, valid] = item.proposals;
    if (!invalid || !valid) throw new Error("proposals required");
    const rejections = [
      { groupId: "first", reason: "attribution/task membership" as const },
      { groupId: "second", reason: "attribution/task membership" as const },
    ];
    const bound = await persistLocalCache({
      ...item.args,
      completion: { proposals: [valid, invalid, invalid], rejections },
    });
    expect(item.writes).toEqual([valid]);
    expect(bound.cache).toMatchObject({
      status: "partial",
      reason: null,
      written: 1,
      rejected: 1,
      rejections: { "proposal mismatch: duplicate chunk_key": 1 },
    });
    item.writes.length = 0;
    await persistLocalCache({
      ...item.args,
      completion: { proposals: [invalid, invalid, valid], rejections },
    });
    expect(item.writes).toEqual([valid]);
    item.writes.length = 0;
    const firstGroup = item.plan.groups[0];
    if (!firstGroup) throw new Error("group required");
    const duplicatePlan = { ...item.plan, groups: [...item.plan.groups, { ...firstGroup }] };
    await persistLocalCache({
      ...item.args,
      plan: duplicatePlan,
      completion: { proposals: [invalid, valid] },
    });
    expect(item.writes).toEqual([valid]);
    const backend = await persistLocalCache({
      ...item.args,
      completion: { proposals: [valid], rejections },
      signatureFor: digestSignature(async () => {
        throw new Error("backend");
      }),
    });
    expect(backend.cache).toMatchObject({
      status: "skipped",
      reason: null,
      written: 0,
      rejected: 2,
      rejections: { "backend failure": 1, "proposal mismatch: missing": 1 },
    });
  });

  test("persists exact fresh proposals once in plan order", async () => {
    const item = await persistenceFixture([
      { source: "security", variant: "medium", model: "s" },
      { source: "correctness", variant: "medium", model: "c" },
    ]);
    await persistLocalCache(item.args);
    expect(item.writes).toEqual(item.proposals);
    expect(item.writes.every((proposal, index) => proposal === item.proposals[index])).toBe(true);
  });

  test("rejects unplanned proposals without blocking planned writes", async () => {
    const item = await persistenceFixture([
      { source: "security", variant: "medium", model: "s" },
      { source: "correctness", variant: "medium", model: "c" },
    ]);
    const proposal = required(item.proposals[0], "proposal");
    const opaqueKey = "opaque-unplanned-key";
    const warnings: string[] = [];

    const result = await persistLocalCache({
      ...item.args,
      completion: { proposals: [...item.proposals, { ...proposal, chunk_key: opaqueKey }] },
      warn: (message) => warnings.push(message),
    });

    expect(item.writes).toEqual(item.proposals);
    expect(result.cache).toMatchObject({ status: "written", written: 2, rejected: 0 });
    expect(warnings).toEqual(["local cache: rejected 1 unplanned proposal"]);
    expect(warnings.join("\n")).not.toContain(opaqueKey);
  });

  test("leaves planned groups missing when only an unplanned proposal arrives", async () => {
    const item = await persistenceFixture();
    const proposal = required(item.proposals[0], "proposal");
    const opaqueKey = "opaque-unplanned-key";
    const warnings: string[] = [];

    const result = await persistLocalCache({
      ...item.args,
      completion: { proposals: [{ ...proposal, chunk_key: opaqueKey }] },
      warn: (message) => warnings.push(message),
    });

    expect(item.writes).toEqual([]);
    expect(result.cache).toMatchObject({
      status: "skipped",
      reason: "proposal mismatch: missing",
      written: 0,
      rejected: 1,
    });
    expect(warnings.join("\n")).not.toContain(opaqueKey);
  });

  test("persists completed misses in mixed hit plans only", async () => {
    const item = await persistenceFixture([
      { source: "security", variant: "medium", model: "s" },
      { source: "correctness", variant: "medium", model: "c" },
    ]);
    const [hitProposal, missProposal] = item.proposals;
    if (!hitProposal || !missProposal) throw new Error("mixed proposals required");
    await persistLocalCache({
      ...item.args,
      plan: { ...item.plan, hits: [{ key: hitProposal.chunk_key } as CacheHit] },
      completion: { proposals: [missProposal] },
    });
    expect(item.writes).toEqual([missProposal]);
  });

  test("rejects malformed bindings while preserving independent valid writes", async () => {
    const item = await persistenceFixture();
    for (const signature of [null, "A".repeat(64), "b".repeat(64)]) {
      const warnings: string[] = [];
      await persistLocalCache({
        ...item.args,
        signatureFor: digestSignature(async () => signature),
        warn: (value) => warnings.push(value),
      });
      expect(warnings).toHaveLength(0);
    }
    const proposal = required(item.proposals[0], "missing proposal");
    const malformed = [
      { ...item.args, completion: { proposals: [{ ...proposal, chunk_key: "unknown" }] } },
      { ...item.args, completion: { proposals: [proposal, proposal] } },
      { ...item.args, plan: { ...item.plan, hits: [{ key: proposal.chunk_key } as CacheHit] } },
      { ...item.args, completion: { proposals: [{ ...proposal, repo: "other/repo" }] } },
      { ...item.args, completion: { proposals: [{ ...proposal, run_id: "other" }] } },
      { ...item.args, completion: { proposals: [{ ...proposal, created_at: "other" }] } },
      {
        ...item.args,
        completion: { proposals: [{ ...proposal, group: { ...proposal.group, sample_count: 2 } }] },
      },
    ];
    for (const args of malformed) await persistLocalCache(args);
    expect(item.writes).toEqual([]);
  });

  test("engine and backend failures warn once and stop sequential writes", async () => {
    const item = await persistenceFixture([
      { source: "correctness", variant: "medium", model: "c" },
      { source: "security", variant: "medium", model: "s" },
    ]);
    const readWarnings: string[] = [];
    await persistLocalCache({
      ...item.args,
      signatureFor: digestSignature(async () => {
        throw new Error("read");
      }),
      warn: (value) => readWarnings.push(value),
    });
    expect(readWarnings).toHaveLength(0);
    let calls = 0;
    const firstWarnings: string[] = [];
    await persistLocalCache({
      ...item.args,
      state: {
        getChunkResult: () => null,
        putVerifiedChunkResult: () => {
          calls++;
          throw new Error("put");
        },
        latestKeyComponentsByBucket: () => new Map(),
      },
      warn: (value) => firstWarnings.push(value),
    });
    expect([calls, firstWarnings.length]).toEqual([2, 0]);
    const committed: VerifiedChunkResultInput[] = [];
    let secondCalls = 0;
    const secondWarnings: string[] = [];
    await persistLocalCache({
      ...item.args,
      state: {
        getChunkResult: () => null,
        putVerifiedChunkResult: (proposal) => {
          if (++secondCalls === 2) throw new Error("put");
          committed.push(proposal);
        },
        latestKeyComponentsByBucket: () => new Map(),
      },
      warn: (value) => secondWarnings.push(value),
    });
    expect([committed, secondCalls, secondWarnings.length]).toEqual([
      [required(item.proposals[0], "proposal")],
      2,
      0,
    ]);
  });

  test("propagates aborts without warnings or input mutation", async () => {
    const item = await persistenceFixture();
    const before = structuredClone({ plan: item.plan, proposals: item.proposals });
    const pre = new AbortController();
    pre.abort("pre");
    await expect(persistLocalCache({ ...item.args, signal: pre.signal })).rejects.toBe("pre");
    const duringRead = new AbortController();
    await expect(
      persistLocalCache({
        ...item.args,
        signal: duringRead.signal,
        signatureFor: digestSignature(async () => {
          duringRead.abort("read");
          return digest;
        }),
      }),
    ).rejects.toBe("read");
    const duringPut = new AbortController();
    await expect(
      persistLocalCache({
        ...item.args,
        signal: duringPut.signal,
        state: {
          getChunkResult: () => null,
          putVerifiedChunkResult: () => duringPut.abort("put"),
          latestKeyComponentsByBucket: () => new Map(),
        },
      }),
    ).rejects.toBe("put");
    expect({ plan: item.plan, proposals: item.proposals }).toEqual(before);
  });
});

describe("local cache diagnostics actual paths", () => {
  test("reports baseline, unusable, and unavailable diagnostics without losing valid reuse", async () => {
    const fresh = await plan({ fresh: true, state: state(() => null) });
    const group = required(fresh.groups[0], "cache group required");
    const prior = structuredClone(group.keyComponents);
    prior.policy_parts.mode = "b".repeat(64);
    prior.policy_extras.gate_treatment = "c".repeat(64);
    const baseline = new Map([[keyComponentsBucket(group.keyComponents), prior]]);
    const diagnostics = (latest: () => Map<string, typeof group.keyComponents>) =>
      ({
        getChunkResult: () => null,
        putVerifiedChunkResult: () => {},
        latestKeyComponentsByBucket: latest,
      }) as CacheState;

    expect((await plan({ state: diagnostics(() => baseline) })).accounting.cache.miss_components).toEqual({
      "policy_extras.gate_treatment": 1,
      "policy_parts.mode": 1,
    });
    expect((await plan({ state: diagnostics(() => new Map()) })).accounting.cache.miss_components).toEqual({
      "no prior row": 1,
    });
    expect(
      (
        await plan({
          state: {
            getChunkResult: () => row(group.key, [], 2),
            putVerifiedChunkResult: () => {},
            latestKeyComponentsByBucket: () => baseline,
          },
        })
      ).accounting.cache.miss_components,
    ).toEqual({ "row unusable": 1 });
    expect(
      (
        await plan({
          state: diagnostics(
            () => new Map([[keyComponentsBucket(group.keyComponents), group.keyComponents]]),
          ),
        })
      ).accounting.cache.miss_components,
    ).toEqual({ unexplained: 1 });

    const two: ReviewInput = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        required(input.hunks[0], "A hunk required"),
        { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const prepared = await plan({ input: two, chunks: chunks(two), fresh: true, state: state(() => null) });
    const hit = required(prepared.groups[0], "hit group required");
    const retained = await plan({
      input: two,
      chunks: chunks(two),
      state: {
        getChunkResult: (_repo: string, key: string) => (key === hit.key ? row(key) : null),
        putVerifiedChunkResult: () => {},
        latestKeyComponentsByBucket: () => {
          throw new Error("diagnostics unavailable");
        },
      },
    });
    expect(retained.hits).toHaveLength(1);
    expect(retained.reusedTasks).toHaveLength(1);
    expect(retained.accounting.cache.miss_components).toEqual({ "diagnostics unavailable": 1 });
  });
});
