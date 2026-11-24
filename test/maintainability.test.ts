import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { cacheSignature, prepareLocalCache } from "../src/cli/local-cache.ts";
import { chooseEvent } from "../src/cli/pr.ts";
import { ConfigSchema, loadConfig, repoRuntimeOverrides, resolveRepoRuntimeConfig } from "../src/config.ts";
import { selectCostGuard } from "../src/cost-guard.ts";
import { type ReviewChunk, chunkReviewInput } from "../src/input/chunk.ts";
import { chunkCacheKey } from "../src/input/chunk-cache.ts";
import { effectiveToolReadBudget, inputPackCacheParts, promptDigest } from "../src/input/pack.ts";
import { modelForReviewer, parseModelOverrides, resolveEffectiveModels } from "../src/model-overrides.ts";
import { validateOutputEvent } from "../src/output/protocol.ts";
import { resolveProfile } from "../src/profile.ts";
import { subscriptionReviewModels } from "../src/runner/codex-route.ts";
import { defaultDirectRunnerOptions } from "../src/runner/direct.ts";
import { loadAgentRegistry, registryDigest } from "../src/runner/registry.ts";
import type { RunOptions, Runner } from "../src/runner/runner.ts";
import { documentationPolicyDigest } from "../src/stages/documentation.ts";
import { filterFindings } from "../src/stages/filter.ts";
import {
  type ReviewConfig,
  appendRoleInstructions,
  maintainabilityPromptDigest,
  parseFindings,
  planReviewRuns,
  planReviewTaskRouting,
  reviewPromptDigest,
  runConfiguredReviews,
} from "../src/stages/review.ts";
import { verifierPromptDigest } from "../src/stages/verify.ts";
import { StateDb } from "../src/state/db.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { Finding, ReviewInput } from "../src/types.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";

const input: ReviewInput = {
  repo: "owner/revu",
  cwd: "/offline",
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["a.ts"],
  hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n-old\n+new", new_start: 1, new_lines: 1, added_lines: [1] }],
};
const lane: ReviewConfig = { source: "maintainability", model: "test/structure", variant: "medium" };
const routing = { reviewTests: "full" as const, correctnessTestsModel: "test/tests" };
const finding = (patch: Partial<Finding> = {}): Finding => ({
  id: "11111111-1111-4111-8111-111111111111",
  source: "maintainability",
  kind: "bug",
  severity: "medium",
  file: "a.ts",
  line: 1,
  title: "Duplicate branch",
  body: "Reuse existing helper in a.ts; behaviour stays the same.",
  confidence: 1,
  verdict: "real",
  ...patch,
});
class FakeRunner implements Runner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  frozen: readonly string[] = [];
  signature = async () => "a".repeat(64);
  check = async () => ({ ok: true, detail: "offline" });
  freezeRoutes = async (models: readonly string[]) => {
    this.frozen = models;
  };
  async run(options: RunOptions) {
    this.calls.push(options);
    return {
      text: options.prompt.includes("## Role instructions: correctness")
        ? "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]"
        : "[]",
      tokens_est: 1,
      steps: 1,
      usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
      usageComplete: true,
    };
  }
}
function chunk(
  classification: NonNullable<ReviewChunk["chunk"]["classification"]>,
  skip = false,
): ReviewChunk {
  const item = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 800 })[0];
  if (!item) throw new Error("missing fixture chunk");
  return {
    ...item,
    chunk: { ...item.chunk, classification, ...(skip ? { gate_treatment: "skip" as const } : {}) },
  };
}
const defaults = () => resolveProfile({ config: ConfigSchema.parse({}) });

describe("maintainability config and admission", () => {
  test("defaults and all built-in profiles stay opt-out; effective models gain no key", () => {
    const config = ConfigSchema.parse({});
    expect(config.review.reviewers).toEqual(["correctness", "guidelines"]);
    expect(Object.hasOwn(config.models, "maintainability")).toBe(false);
    expect(config.review.reviewer_effort.maintainability).toBe("medium");
    for (const cliProfile of ["standard", "deep", "quick", "triage", "scan"]) {
      const profile = resolveProfile({ config, cliProfile });
      expect(profile.reviewers).not.toContain("maintainability");
      expect(Object.keys(profile.samples)).toEqual(["correctness", "guidelines", "security"]);
      expect(Object.hasOwn(profile.task_timeout_ms ?? {}, "maintainability")).toBe(false);
    }
    expect(Object.hasOwn(resolveEffectiveModels(config), "maintainability")).toBe(false);
  });

  test("trusted TOML opts in globally and through custom profiles with per-lane controls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-maint-config-"));
    try {
      const path = join(dir, "config.toml");
      await writeFile(
        path,
        '[review]\nreviewers = ["maintainability"]\nsamples = { maintainability = 2 }\ntask_timeout_ms = { maintainability = 1234 }\nmax_turns = { maintainability = 7 }\nreviewer_effort = { maintainability = "high" }\n[models]\nmaintainability = "test/structure"\n',
      );
      const config = await loadConfig(path);
      const profile = resolveProfile({ config });
      expect(profile.reviewers).toEqual(["maintainability"]);
      expect(profile.samples.maintainability).toBe(2);
      expect(profile.task_timeout_ms?.maintainability).toBe(1234);
      expect(profile.max_turns?.maintainability).toBe(7);
      expect(config.review.reviewer_effort.maintainability).toBe("high");
      expect(modelForReviewer("maintainability", resolveEffectiveModels(config), profile, {})).toBe(
        "test/structure",
      );
      await writeFile(path, '[profiles.structure]\nreviewers = ["maintainability"]\n');
      const custom = resolveProfile({ config: await loadConfig(path), cliProfile: "structure" });
      await writeFile(
        join(dir, ".revu.yaml"),
        "revu:\n  reviewers: [maintainability]\nreview:\n  reviewers: [maintainability]\n",
      );
      expect((await repoRuntimeOverrides(dir)).overrides).toEqual({});
      expect(custom.reviewers).toEqual(["maintainability"]);
      expect(custom.samples.maintainability).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repository profile selection only picks among host-defined profiles (§14t)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-maint-profile-"));
    try {
      const path = join(dir, "config.toml");
      await writeFile(
        path,
        '[models]\nmaintainability = "test/structure"\n[profiles.structure]\nreviewers = ["correctness", "maintainability"]\n',
      );
      const config = await loadConfig(path);
      // Without a host profile that lists the lane, no repository content can enable it.
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: standard\n");
      const standard = await resolveRepoRuntimeConfig(config, undefined, dir);
      const plain = resolveProfile({ config, repo: standard.repo });
      expect(plain.reviewers).not.toContain("maintainability");
      expect(Object.hasOwn(plain.samples, "maintainability")).toBe(false);
      expect(subscriptionReviewModels(config, resolveEffectiveModels(config), plain)).not.toContain(
        "test/structure",
      );
      // Selecting a host profile that lists it behaves like selecting any other host profile.
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: structure\n");
      const selected = await resolveRepoRuntimeConfig(config, undefined, dir);
      const resolved = resolveProfile({ config, repo: selected.repo });
      expect(resolved.reviewers).toEqual(["correctness", "maintainability"]);
      expect(resolved.samples.maintainability).toBe(1);
      expect(subscriptionReviewModels(config, resolveEffectiveModels(config), resolved)).toContain(
        "test/structure",
      );
      // An unknown profile name is still refused, so YAML cannot invent a roster.
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: invented\n");
      await expect(resolveRepoRuntimeConfig(config, undefined, dir)).rejects.toThrow(/unknown profile/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("model fallback follows effective guidelines and CLI overrides without altering other routes", () => {
    const config = ConfigSchema.parse({});
    const overrides = parseModelOverrides("guidelines=test/effective");
    const models = resolveEffectiveModels(config, overrides);
    expect(modelForReviewer("maintainability", models, defaults(), overrides)).toBe("test/effective");
    expect(modelForReviewer("guidelines", models, defaults(), overrides)).toBe("test/effective");
    const own = parseModelOverrides("maintainability=test/own");
    expect(modelForReviewer("maintainability", resolveEffectiveModels(config, own), defaults(), own)).toBe(
      "test/own",
    );
    expect(modelForReviewer("correctness", models, { correctness_model: "correctness_tests" }, {})).toBe(
      models.correctness_tests as string,
    );
    const configured = ConfigSchema.parse({ models: { maintainability: "test/dormant" } });
    expect(
      subscriptionReviewModels(configured, resolveEffectiveModels(configured), defaults()),
    ).not.toContain("test/dormant");
    // Like gate and ask, a configured optional model must have an endpoint mapping.
    expect(
      defaultDirectRunnerOptions(configured, normalizeToolPolicy({ ignore: [] })).requiredModels,
    ).toContain("test/dormant");
    expect(
      subscriptionReviewModels(configured, resolveEffectiveModels(configured), {
        ...defaults(),
        reviewers: ["maintainability"],
      }),
    ).toContain("test/dormant");
  });
});

describe("maintainability routing and runner", () => {
  for (const reviewTests of ["full", "cheap", "skip"] as const) {
    test(`source/mixed only, independent of review_tests=${reviewTests}`, () => {
      for (const classification of ["source", "mixed", "test", "docs", "config"] as const) {
        const plan = planReviewTaskRouting({
          chunks: [chunk(classification)],
          reviewers: [lane],
          rules: new Map(),
          reviewTests,
          correctnessTestsModel: "test/tests",
        });
        const runnable = classification === "source" || classification === "mixed";
        expect(plan.runnableRuns).toBe(runnable ? 1 : 0);
        expect(plan.tasks[0]?.skip_reason).toBe(
          runnable ? undefined : classification === "test" ? "policy:test" : "policy:docs-config",
        );
        expect(plan.tasks[0]?.model).toBe(lane.model);
      }
      const gated = planReviewTaskRouting({
        chunks: [chunk("source", true)],
        reviewers: [lane],
        rules: new Map(),
        ...routing,
        reviewTests,
      });
      expect(gated.runnableRuns).toBe(0);
      expect(gated.tasks[0]?.skip_reason).toBe("gate:skip");
    });
  }
  test("generic read-only reviewer receives its own model, effort, timeout, cap and role", async () => {
    const runner = new FakeRunner();
    const profile = {
      ...defaults(),
      reviewers: ["maintainability" as const],
      samples: { ...defaults().samples, maintainability: 2 },
      task_timeout_ms: { correctness: 300000, guidelines: 300000, security: 300000, maintainability: 1234 },
      max_turns: { maintainability: 7 },
    };
    const reviewers = [{ ...lane, variant: "high" as const }];
    const out = await runConfiguredReviews(input, new Map(), runner, reviewers, undefined, {
      profile,
      routing,
      exactChunks: [chunk("source")],
    });
    expect(out.complete).toBe(true);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]).toMatchObject({
      agent: "reviewer",
      model: lane.model,
      variant: "high",
      timeoutMs: 1234,
      maxTurns: 7,
    });
    expect(runner.calls[0]?.prompt).toContain("## Role instructions: maintainability");
    expect(loadAgentRegistry().reviewer.writes).toBe(false);
    const plan = planReviewRuns(input, new Map(), reviewers, undefined, {
      profile,
      routing,
      exactChunks: [chunk("source")],
    });
    expect(plan.reviewRuns).toBe(2);
    expect(plan.samples.maintainability).toBe(2);
    expect(selectCostGuard({ planned: plan.reviewRuns, maxPlannedRuns: 1, estimatedCost: 0 })?.reason).toBe(
      "size",
    );
    expect(
      selectCostGuard({ planned: plan.reviewRuns, maxPlannedRuns: 40, estimatedCost: 2, maxCost: 1 })?.reason,
    ).toBe("cost");
  });
});

describe("maintainability findings and prompt", () => {
  test("accepts only medium/low bugs from this source with no rule_id", () => {
    for (const severity of ["medium", "low"] as const)
      expect(parseFindings(JSON.stringify([finding({ severity })]), "maintainability")).toEqual([
        finding({ severity }),
      ]);
    for (const patch of [
      { severity: "critical" },
      { severity: "high" },
      { source: "correctness" },
      { source: "guidelines" },
      { source: "security" },
      { kind: "rule-violation" },
      { kind: "test-gap" },
      { kind: "security" },
      { kind: "lint" },
      { rule_id: "r" },
      { rule_id: "" },
    ] as Partial<Finding>[])
      expect(() => parseFindings(JSON.stringify([finding(patch)]), "maintainability")).toThrow(
        "finding does not match reviewer mode",
      );
    expect(() => parseFindings(JSON.stringify([finding()]), "guidelines")).toThrow();
  });
  test("role tail is exact, names all body requirements and exclusions; shared digests exclude maintainability", async () => {
    const role = await readFile(new URL("../prompts/maintainability.md", import.meta.url), "utf8");
    const rendered = await appendRoleInstructions("pack", "maintainability");
    expect(rendered).toBe(`pack\n\n## Role instructions: maintainability\n${role.trim()}`);
    for (const text of [
      "Added complexity:",
      "Simpler alternative:",
      "Same behaviour:",
      "naming, formatting",
      "file length on its own",
      "preferences without a named alternative",
      "refactors that move complexity",
      "code this change does not touch",
      "static analysis or team decisions",
      "partial-state or latency consequence",
      "no `rule_id`",
    ])
      expect(rendered).toContain(text);
    // Pin shipped shared prompts; refresh this baseline when ordinary review guidance changes.
    expect(reviewPromptDigest()).toBe("0ea95a4c5fa7b2f82f2029a4d1f234e7a7b4a5556db3e3b75842637376012cb5");
    expect(verifierPromptDigest()).toBe("ea36aecc029eb75f4622e1769d0de85a764fac0716e9ea92cd08232566d1050e");
    expect(registryDigest(loadAgentRegistry())).toBe(
      "478be9c65dfc9847f0de7b4b91fede2b919fe011d377ecf92560471351a275c2",
    );
  });
  test("medium is inline, low is a nitpick, event is COMMENT even when request changes is enabled", async () => {
    const findings = [
      finding(),
      finding({ id: "22222222-2222-4222-8222-222222222222", severity: "low", title: "Extra layer", line: 2 }),
    ];
    const dir = await mkdtemp(join(tmpdir(), "revu-maint-filter-"));
    await writeFile(join(dir, "a.ts"), "one\ntwo\n");
    const filtered = await filterFindings({
      repoKey: input.repo,
      cwd: dir,
      findings,
      posted: new Set(),
      inDiff: () => true,
    });
    await rm(dir, { recursive: true, force: true });
    expect(filtered.inline.map((f) => f.severity)).toEqual(["medium"]);
    expect(filtered.nitpicks.map((f) => f.severity)).toEqual(["low"]);
    const provider = {
      currentUser: async () => {
        throw new Error("must not query GitHub");
      },
    } as unknown as VcsProvider;
    expect(await chooseEvent(filtered.findings, true, "author", provider, undefined, "app")).toBe("COMMENT");
  });
});

async function cachePlan(reviewer: ReviewConfig) {
  const chunks = [chunk("source")];
  const profile = defaults();
  return prepareLocalCache({
    state: {
      getChunkResult: () => null,
      putVerifiedChunkResult: () => {},
      latestKeyComponentsByBucket: () => new Map(),
    },
    input,
    repoKey: input.repo,
    chunks,
    reviewers: [reviewer],
    rules: new Map(),
    profile,
    profileName: "standard",
    verifierModel: "test/verifier",
    signatureFor: async () => ({ backend: "direct", digest: "a".repeat(64) }),
    routingPlan: planReviewTaskRouting({
      chunks,
      reviewers: [reviewer],
      rules: new Map(),
      profile,
      ...routing,
    }),
  });
}

test("only maintainability cache policy includes the new role prompt", async () => {
  const ordinary = await cachePlan({ ...lane, source: "guidelines" });
  const maintainability = await cachePlan(lane);
  // Guidelines need context; use correctness for the ordinary cache contract.
  const legacy = await cachePlan({ ...lane, source: "correctness" });
  expect(ordinary.groups).toHaveLength(0);
  expect(legacy.groups).toHaveLength(2);
  expect(maintainability.groups).toHaveLength(1);
  expect(legacy.groups[0]?.keyComponents?.policy_extras).not.toHaveProperty("maintainability_prompt");
  expect(maintainability.groups[0]?.keyComponents?.policy_extras?.maintainability_prompt).toBe(
    promptDigest(maintainabilityPromptDigest()),
  );
  // Reconstruct the frozen pre-§49 policy inputs: no new value may enter legacy keys.
  for (const group of legacy.groups) {
    const task = group.tasks[0];
    if (!task) throw new Error("missing task");
    const profile = defaults();
    const context = { chunk: group.chunk, reviewer: task.reviewer };
    const budget = effectiveToolReadBudget(input, context, profile);
    const parts = inputPackCacheParts(input, new Map(), { ...context, toolReadBudget: budget });
    const engine = (
      await cacheSignature(
        async () => ({ backend: "direct", digest: "a".repeat(64) }),
        task.model,
        "test/verifier",
      )
    ).digest;
    expect(group.key).toBe(
      chunkCacheKey({
        repo: input.repo,
        profile: "standard",
        reviewer: task.reviewer,
        model: task.model,
        variant: task.variant,
        sample_count: group.tasks.length,
        rules_hash: promptDigest(parts.rules),
        learnings_hash: promptDigest(parts.learnings),
        agents_hash: promptDigest(parts.agents),
        policy_hash: promptDigest(
          parts.policy,
          reviewPromptDigest(),
          verifierPromptDigest(),
          engine ?? "",
          "test/verifier",
          "",
          JSON.stringify([["correctness", lane.model, lane.variant, false, 1]]),
          task.classification ?? "unknown",
          "cheap",
          "ordinary-representation-v1",
          documentationPolicyDigest(),
          "none",
          String(budget),
        ),
        hunks: group.chunk.hunks,
        files: group.chunk.chunk.files,
        task_kind: "ordinary",
        chunk_semantic_id: group.chunk.work?.semantic_id ?? group.chunk.chunk.id,
        representation_policy: "ordinary-representation-v1",
        task_ids: group.tasks.map((item) => item.task_id),
      }),
    );
  }
});

async function localFixture(
  enabled: boolean,
  extraReview: Record<string, unknown> = {},
  repositoryProfile = false,
) {
  const dir = await mkdtemp(join(tmpdir(), "revu-maint-run-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  const runner = new FakeRunner();
  let config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: {
      reviewers: enabled ? ["maintainability"] : ["correctness"],
      samples: 1,
      gate: "off",
      walkthrough: false,
      ...extraReview,
    },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  // A custom profile disables verification without bypassing review planning.
  config.profiles.offline = {
    reviewers: enabled ? ["maintainability"] : ["correctness"],
    samples: 1,
    chunk_max_files: 12,
    chunk_max_lines: 800,
    max_tool_reads: 25,
    verifier_effort: "low",
    correctness_model: "correctness",
    verify: false,
  };
  const output: string[] = [];
  try {
    if (repositoryProfile) {
      const configPath = join(dir, "config.toml");
      await writeFile(
        configPath,
        '[hindsight]\nenabled = false\n[review]\ngate = "off"\nwalkthrough = false\n[models]\nmaintainability = "test/structure"\n[profiles.structure]\nreviewers = ["maintainability"]\nverify = false\n',
      );
      config = await loadConfig(configPath);
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: structure\n");
    }
    await writeFile(join(dir, "a.ts"), "new\n");
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      ...(repositoryProfile ? {} : { profile: "offline" }),
      config,
      state,
      runner,
      runId: "maint-offline",
      outputFormat: "json",
      stdout: (text) => output.push(text),
      stderr: () => {},
      preparedInput: {
        ...input,
        cwd: dir,
        cleanup: async () => {},
        prepared_changes: [],
        base_tree_reader: { read: async () => undefined },
      },
      context: {
        name: "offline",
        toolHints: () => "offline",
        riskReport: async () => ({ status: "ok", summary: "", entries: [] }),
        excerpt: async () => "",
        check: async () => ({ ok: true, detail: "offline" }),
      },
    });
    const row = state.getRun("maint-offline");
    const sql = new Database(path, { readonly: true });
    const raw = sql
      .query("SELECT samples, skipped_json, model_stats_json FROM runs WHERE id = ?")
      .get("maint-offline");
    sql.close();
    return { result, row, raw, output, runner };
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("inactive local run preserves legacy sample aggregate, skipped JSON, model stats and events", async () => {
  const { result, row, raw, runner, output } = await localFixture(false);
  expect(result.exitCode).toBe(0);
  expect(row?.samples).toBe(1);
  expect(raw).toMatchObject({ samples: 1, skipped_json: '{"correctness":0,"guidelines":0,"security":0}' });
  expect(JSON.stringify(raw)).not.toContain("maintainability");
  const json = JSON.parse(output.join("")) as { plan: { samples: Record<string, number> } };
  expect(json.plan.samples).toEqual({ correctness: 1, guidelines: 1, security: 1 });
  expect(Object.values(json.plan.samples).reduce((sum, count) => sum + count, 0)).toBe(3);
  expect(JSON.stringify(json)).not.toContain("maintainability");
  expect(raw).toMatchObject({
    model_stats_json: JSON.stringify(
      Object.fromEntries(
        Object.entries(resolveEffectiveModels(ConfigSchema.parse({}))).sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
  });
  expect(runner.frozen).not.toContain("test/structure");
});

test("repository-selected host profile runs the lane on its configured model (§14t)", async () => {
  const { result, row, runner, output } = await localFixture(false, {}, true);
  expect(result.exitCode).toBe(0);
  const json = JSON.parse(output.join("")) as {
    plan: { review_runs: number; samples: Record<string, number> };
  };
  expect(json.plan.review_runs).toBe(1);
  expect(json.plan.samples.maintainability).toBe(1);
  expect(runner.frozen).toContain("test/structure");
  expect(runner.calls).toHaveLength(1);
  expect(runner.calls[0]?.model).toBe("test/structure");
  expect(row?.instances[0]?.reviewer).toBe("maintainability");
});

test("active local run freezes lane model, persists source and respects existing size guard", async () => {
  const active = await localFixture(true);
  expect(active.result.exitCode).toBe(0);
  expect(active.runner.calls).toHaveLength(1);
  expect(active.runner.calls[0]?.model).toBe(ConfigSchema.parse({}).models.guidelines);
  expect(active.runner.frozen).toContain(ConfigSchema.parse({}).models.guidelines as string);
  expect(active.row?.instances[0]?.reviewer).toBe("maintainability");
  const refused = await localFixture(true, { max_planned_runs: 1, samples: { maintainability: 2 } });
  expect(refused.result.exitCode).toBe(2);
  expect(refused.runner.calls).toHaveLength(0);
});

test("maintainability failures remain optional, never correctness-required", async () => {
  const runner: Runner = {
    name: "fake",
    check: async () => ({ ok: true, detail: "offline" }),
    run: async () => {
      throw new Error("offline lane failure");
    },
  };
  const out = await runConfiguredReviews(input, new Map(), runner, [lane], undefined, {
    routing,
    exactChunks: [chunk("source")],
  });
  expect(out.complete).toBe(true);
  expect(out.task_counts?.failed).toBe(1);
  expect(out.findings).toEqual([]);
});

test("state skipped stats and output protocol accept the source additively", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "skipped", repo: input.repo, mode: "branch", skipped: { maintainability: 2 } });
    expect(state.getRun("skipped")?.skipped).toMatchObject({ maintainability: 2 });
    expect(() =>
      validateOutputEvent({
        type: "finding.added",
        ts: new Date().toISOString(),
        run_id: "skipped",
        finding: finding(),
      }),
    ).not.toThrow();
  } finally {
    state.close();
  }
});
