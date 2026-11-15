import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { ConfigSchema } from "../src/config.ts";
import { chunkReviewInput } from "../src/input/chunk.ts";
import { admitReviewRoutes } from "../src/runner/codex-route.ts";
import type { Runner } from "../src/runner/runner.ts";
import { documentationReceiptDigest } from "../src/stages/documentation.ts";
import { assessVerdict } from "../src/stages/verify.ts";
import { StateDb } from "../src/state/db.ts";

const id = "11111111-1111-4111-8111-111111111111";
const hunkText = (await readFile(new URL("./fixtures/local-cache.diff", import.meta.url), "utf8")).replace(
  /\n$/,
  "",
);

class FakeRunner implements Runner {
  readonly name = "fake";
  signature = async (_model?: string, agent?: string) => (agent === "gate" ? "a" : "b").repeat(64);
  calls: string[] = [];
  verifierLine = 2;
  failReviewerCall?: number;
  reviewerCalls = 0;
  usageComplete?: true;
  verifierLineFor = (_prompt: string, _id: string) => this.verifierLine;
  async check() {
    return { ok: true, detail: "ok" };
  }
  async run({ agent, prompt }: Parameters<Runner["run"]>[0]) {
    if (agent === "reviewer") {
      this.calls.push(agent);
      if (++this.reviewerCalls === this.failReviewerCall) throw new Error("review failure");
    }
    if (agent === "verifier" && prompt.includes("# Documentation inventory")) {
      const candidateIds = [...prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)]
        .map((match) => match[1])
        .filter(
          (candidateId): candidateId is string =>
            typeof candidateId === "string" && /^documentation-\d+$/.test(candidateId),
        );
      return {
        text: JSON.stringify(
          candidateIds.map((candidate_id) => ({
            candidate_id,
            classification: "repository_only",
            claims: [],
          })),
        ),
        tokens_est: 1,
        usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
        ...(this.usageComplete ? { usageComplete: true } : {}),
        steps: 1,
      };
    }
    if (agent !== "reviewer") this.calls.push(agent);
    const verifiedIds = [
      ...new Set(
        [...prompt.matchAll(/"id"\s*:\s*"([^"\n]+)/g)]
          .map((match) => match[1] ?? id)
          .filter((candidateId) =>
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidateId),
          ),
      ),
    ];
    const documentationIds = [...prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)]
      .map((match) => match[1])
      .filter(
        (candidateId): candidateId is string =>
          typeof candidateId === "string" && /^documentation-\d+$/.test(candidateId),
      );
    const documentationGroups = [...prompt.matchAll(/"group_id"\s*:\s*"([^"\n]+)/g)].map((match) => match[1]);
    const text =
      agent === "verifier"
        ? JSON.stringify(
            (verifiedIds.length ? verifiedIds : [id]).map((verifiedId, index) => ({
              id: verifiedId,
              verdict: "real",
              line: this.verifierLineFor(prompt, verifiedId),
              reason: "real",
              ...(documentationIds[index] && documentationGroups[index]
                ? { reason_source: "repository" as const, evidence_claims: [] }
                : {}),
              ...(documentationIds[index] && documentationGroups[index]
                ? {
                    documentation: {
                      candidate_id: documentationIds[index],
                      group_id: documentationGroups[index],
                      claims: [],
                    },
                  }
                : {}),
            })),
          )
        : JSON.stringify([
            {
              id: `00000000-0000-4000-8000-${String(this.reviewerCalls).padStart(12, "0")}`,
              source: "correctness",
              kind: "bug",
              severity: "high",
              file: prompt.includes("B_MARKER") ? "b.ts" : "a.ts",
              line: 2,
              title: "bug",
              body: "bug",
              confidence: 1,
              verdict: "n/a",
            },
          ]);
    return {
      text: correctnessOutput(prompt, text),
      tokens_est: 1,
      usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
      ...(this.usageComplete ? { usageComplete: true } : {}),
      steps: 1,
    };
  }
}

function correctnessOutput(prompt: string, text: string): string {
  return prompt.includes("## Role instructions: correctness")
    ? `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
${text}`
    : text;
}

async function engine(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-engine-"));
  return dir;
}

test("frozen actual-route pairs reuse target keys, reject wrong execution and replan after cooldown", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-local-fallback-cache-"));
  const state = await StateDb.open(":memory:");
  let exhausted = true;
  const labels: string[] = [];
  try {
    await writeFile(join(repo, "a.ts"), "one\ntwo\n");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: {
        correctness: "sub/main",
        correctness_tests: "sub/main",
        guidelines: "sub/main",
        verifier: "sub/main",
      },
      engine: {
        direct: {
          endpoints: {
            sub: { transport: "openai-codex", auth_file: "/private/offline-owner/auth.json" },
            target: { transport: "openai-compatible", base_url: "http://127.0.0.1:1" },
          },
          models: { "**": "sub" },
          fallback: { sub: "target" },
        },
      },
      review: { reviewers: ["correctness"], samples: 1, gate: "off", walkthrough: false },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const configured = config.engine.direct;
    if (!configured) throw new Error("missing fixture direct config");
    const direct = configured;
    const digest = (endpoint: string, agent: string) =>
      createHash("sha256")
        .update(JSON.stringify([endpoint, agent]))
        .digest("hex");
    class FrozenRunner extends FakeRunner {
      routes?: Map<string, string>;
      wrongVerifier = false;
      signature = async (model?: string, agent?: string) => {
        expect(this.routes).toBeDefined();
        return digest(this.routes?.get(model ?? "") ?? "sub", agent ?? "");
      };
      executionSignature = async (model: string, agent: string) =>
        this.wrongVerifier && agent === "verifier" ? digest("wrong", agent) : this.signature(model, agent);
      freezeRoutes = async (models: readonly string[], announce: (message: string) => void) => {
        expect(this.calls).toEqual([]);
        const plan = await admitReviewRoutes(
          { ...direct, models: Object.entries(direct.models) },
          models,
          async () => (exhausted ? { classification: "known", resetsAt: Date.now() + 10000 } : null),
        );
        this.routes = plan.routes;
        for (const label of plan.labels) {
          labels.push(label);
          announce(label);
        }
      };
    }
    const input = {
      repo: "local/test",
      cwd: repo,
      mode: "branch" as const,
      base_sha: "base",
      head_sha: "head",
      changed_files: ["a.ts"],
      hunks: [{ file: "a.ts", text: hunkText, new_start: 1, new_lines: 2, added_lines: [2] }],
      cleanup: async () => undefined,
      prepared_changes: [],
      base_tree_reader: { read: async () => undefined },
    };
    const context = {
      name: "test",
      toolHints: () => "test",
      riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
      excerpt: async () => "",
      check: async () => ({ ok: true, detail: "ok" }),
    };
    const run = async (runner: FrozenRunner) => {
      runner.usageComplete = true;
      return runLocalReview({
        mode: "branch",
        repo,
        config,
        preparedInput: input,
        state,
        runner,
        context,
        stdout: () => {},
        stderr: () => {},
      });
    };
    const wrong = new FrozenRunner();
    wrong.wrongVerifier = true;
    await run(wrong);
    const first = new FrozenRunner();
    await run(first);
    expect(first.calls).toContain("reviewer"); // Wrong execution wrote no target row.
    const reused = new FrozenRunner();
    await run(reused);
    expect(reused.calls).not.toContain("reviewer");
    expect(labels.length).toBeGreaterThan(0);
    const frozenSignature = await first.signature("sub/main", "reviewer");
    exhausted = false;
    const subscription = new FrozenRunner();
    await run(subscription);
    expect(subscription.calls).toContain("reviewer");
    expect(await subscription.signature("sub/main", "reviewer")).not.toBe(frozenSignature);
    expect(await first.signature("sub/main", "reviewer")).toBe(frozenSignature);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("all-cache duplicate checking is paid, budgeted and matches fresh selection", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-duplicate-cache-"));
  const state = await StateDb.open(":memory:");
  class PairRunner extends FakeRunner {
    equivalenceCalls = 0;
    override async run(options: Parameters<Runner["run"]>[0]) {
      if (options.prompt.startsWith("# Finding equivalence")) {
        this.equivalenceCalls++;
        expect(options.transportRetries).toBe(false);
        const ids = [...options.prompt.matchAll(/"pair_id":"([a-f0-9]+)"/g)].map((m) => m[1]);
        return {
          text: JSON.stringify(
            ids.map((pair_id) => ({ pair_id, verdict: "same", reason: "same cause and correction" })),
          ),
          usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0, turns: 1 },
          tokens_est: 2,
          steps: 1,
          usageComplete: true as const,
        };
      }
      const result = await super.run(options);
      if (options.agent === "reviewer") {
        result.text = correctnessOutput(
          options.prompt,
          JSON.stringify(
            [1, 2].map((line) => ({
              id:
                line === 1 ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222",
              source: "correctness",
              kind: "bug",
              severity: "high",
              confidence: 1,
              file: "a.ts",
              line,
              title: `bug ${line}`,
              body: "same defect",
              verdict: "n/a",
            })),
          ),
        );
      } else if (!options.prompt.startsWith("# Documentation inventory")) {
        result.text = JSON.stringify(
          JSON.parse(result.text).map((v: Record<string, unknown>) => {
            return {
              ...v,
              line: Number(
                options.prompt.match(
                  new RegExp(`"id"\\s*:\\s*"${String(v.id)}"[\\s\\S]*?"line"\\s*:\\s*(\\d+)`),
                )?.[1] ?? 2,
              ),
            };
          }),
        );
      }
      return result;
    }
  }
  try {
    await writeFile(join(repo, "a.ts"), "one();\ntwo();\n");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "test/model", verifier: "test/model" },
      prices: { "test/model": { input: 1, output: 1 } },
      review: { reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 40 },
    });
    const input = {
      repo: "local/test",
      cwd: repo,
      mode: "branch" as const,
      base_sha: "base",
      head_sha: "head",
      changed_files: ["a.ts"],
      hunks: [
        {
          file: "a.ts",
          text: "@@ -1,2 +1,2 @@\n-old\n+one();\n+two();",
          new_start: 1,
          new_lines: 2,
          added_lines: [1, 2],
        },
      ],
      cleanup: async () => undefined,
      prepared_changes: [],
      base_tree_reader: { read: async () => undefined },
    };
    const context = {
      name: "test",
      toolHints: () => "test",
      riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
      excerpt: async () => "",
      check: async () => ({ ok: true, detail: "ok" }),
    };
    const run = async (runner: PairRunner, maxCost?: number) => {
      const output: string[] = [];
      const result = await runLocalReview({
        mode: "branch",
        repo,
        preparedInput: input,
        state,
        runner,
        context,
        config: ConfigSchema.parse({
          ...config,
          review: { ...config.review, ...(maxCost === undefined ? {} : { max_cost_usd: maxCost }) },
        }),
        outputFormat: "json",
        stdout: (line) => output.push(line),
        staticRunner: () => ({
          kind: "host",
          run: async () => ({ tool: "none", status: "skipped" as const, findings: [] }),
        }),
      });
      return { result, stats: JSON.parse(output[0] ?? "{}").stats };
    };
    const fresh = new PairRunner();
    fresh.usageComplete = true;
    const first = await run(fresh);
    expect(first.result.findings).toBe(1);
    expect(fresh.equivalenceCalls).toBe(1);
    const cached = new PairRunner();
    cached.usageComplete = true;
    const second = await run(cached);
    expect(second.result.findings).toBe(1);
    expect(cached.reviewerCalls).toBe(0);
    expect(cached.equivalenceCalls).toBe(1);
    expect(second.stats.duplicate_check).toMatchObject({ requests: 1, status: "complete" });
    expect(second.stats.tokens_input).toBe(1);
    expect(second.stats.task_counts.completed).toBe(second.stats.task_counts.planned);
    const bounded = new PairRunner();
    bounded.usageComplete = true;
    const third = await run(bounded, 0);
    expect(bounded.equivalenceCalls).toBe(0);
    expect(third.result.exitCode).toBe(2);
    expect(third.result.findings).toBe(2);
    expect(third.stats.duplicate_check).toMatchObject({ requests: 0, status: "incomplete" });
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("local cache survives diagnostic write failure and all-hit passes a zero cost limit", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-local-cache-"));
  const testEngine = await engine();
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(join(repo, "a.ts"), "one\ntwo\n");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "costly" },
      prices: { costly: { input: 1, output: 1 } },
      review: {
        reviewers: ["correctness"],
        // Warm the cache without a zero-spend budget; only the all-hit run is free.
        max_planned_runs: 4,
        samples: { correctness: 2 },
      },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const input = {
      repo: "local/test",
      cwd: repo,
      mode: "branch" as const,
      base_sha: "base",
      head_sha: "head",
      changed_files: ["a.ts"],
      hunks: [{ file: "a.ts", text: hunkText, new_start: 1, new_lines: 2, added_lines: [2] }],
      cleanup: async () => undefined,
      prepared_changes: [],
      base_tree_reader: { read: async () => undefined },
    };
    const context = {
      name: "test",
      toolHints: () => "test",
      riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
      excerpt: async () => "",
      check: async () => ({ ok: true, detail: "ok" }),
    };
    const firstEvents: string[] = [];
    expect((await Bun.file(join(input.cwd, "a.ts")).text()).split(/\r\n|\n|\r/).filter(Boolean)).toHaveLength(
      2,
    );
    const first = new FakeRunner();
    first.usageComplete = true;
    const warnings: string[] = [];
    const outputWrite = spyOn(state, "putReviewerOutput").mockImplementation(() => {
      throw new Error("SQLITE_BUSY: diagnostic write failed");
    });
    const firstResult = await runLocalReview({
      mode: "branch",
      repo,
      config,
      preparedInput: input,
      state,
      runner: first,
      context,
      stdout: (line) => firstEvents.push(line),
      stderr: (line) => warnings.push(line),
      outputFormat: "stream-json",
      staticRunner: () => ({
        kind: "host",
        run: async () => ({ tool: "none", status: "skipped" as const, findings: [] }),
      }),
    });
    expect(outputWrite).toHaveBeenCalledTimes(2);
    outputWrite.mockRestore();
    expect(warnings).toEqual(Array(2).fill("Warning: reviewer output diagnostics not stored."));
    expect(firstResult.exitCode).toBe(0);
    expect(firstEvents.join("\n")).not.toContain("SQLITE_BUSY");
    expect(first.calls).toContain("reviewer");
    expect(firstResult.findings).toBe(1);
    expect(first.calls.filter((agent) => agent === "reviewer")).toHaveLength(2);
    expect(firstEvents.join("\n")).not.toContain('"write_skipped"');
    state.startRun({
      id: "cost-history",
      repo: `local/${createHash("sha1").update(repo).digest("hex").slice(0, 12)}`,
      mode: "branch",
      models: config.models,
      instances: [
        {
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          tokens_est: 0,
          model: "costly",
          usage: { input: 2_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          usage_complete: true,
        },
      ],
    });
    state.finishRun("cost-history", { cost_usd: 2 });
    expect(
      state.estimatedReviewCost({
        repo: `local/${createHash("sha1").update(repo).digest("hex").slice(0, 12)}`,
        prices: config.prices,
        reviewers: [{ reviewer: "correctness", model: "costly", instances: 1 }],
      }),
    ).toBe(2);
    const events: string[] = [];
    const allHitConfig = ConfigSchema.parse({
      ...config,
      review: { ...config.review, max_cost_usd: 0, max_planned_runs: 1 },
    });
    const second = new FakeRunner();
    const result = await runLocalReview({
      mode: "branch",
      repo,
      config: allHitConfig,
      preparedInput: input,
      state,
      runner: second,
      context,
      stdout: (line) => events.push(line),
      outputFormat: "stream-json",
      staticRunner: () => ({
        kind: "host",
        run: async () => ({ tool: "none", status: "skipped" as const, findings: [] }),
      }),
    });
    expect(second.calls).toEqual([]);
    expect(result.findings).toBe(1);
    expect(result.exitCode).toBe(0);
    expect(await Bun.file(result.reportPath).text()).toContain("local cache: 2/2 tasks reused");
    expect(events.join("\n")).toContain('"cache_run_id":');
    expect(events.join("\n")).toContain('"chunks_reused":1');
    expect(events.join("\n")).toContain('"reused":true');
    for (const id of ["cost-history-2", "cost-history-3"]) {
      state.startRun({
        id,
        repo: `local/${createHash("sha1").update(repo).digest("hex").slice(0, 12)}`,
        mode: "branch",
        models: config.models,
        instances: [
          {
            reviewer: "correctness",
            chunk: 1,
            sample: 1,
            tokens_est: 0,
            model: "costly",
            usage: { input: 2_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
            usage_complete: true,
          },
        ],
      });
      state.finishRun(id, { cost_usd: 2 });
    }
    // Let all four planned runs through the size guard so only cost can refuse bypasses.
    const bypassConfig = ConfigSchema.parse({
      ...allHitConfig,
      review: { ...allHitConfig.review, max_planned_runs: 4 },
    });
    const freshRunner = new FakeRunner();
    const fresh = await runLocalReview({
      mode: "branch",
      repo,
      config: bypassConfig,
      preparedInput: input,
      state,
      runner: freshRunner,
      context,
      fresh: true,
    });
    expect(fresh.exitCode).toBe(2);
    expect(fresh.plannedRuns).toBe(4);
    expect(fresh.maxPlannedRuns).toBeGreaterThanOrEqual(4);
    expect(fresh.text).toContain("Refusing estimated cost $");
    expect(fresh.text).toContain("(max $0.00)");
    expect(freshRunner.calls).toEqual([]);
    const noCacheRunner = new FakeRunner();
    const noCache = await runLocalReview({
      mode: "branch",
      repo,
      config: bypassConfig,
      preparedInput: input,
      state,
      runner: noCacheRunner,
      context,
      noCache: true,
    });
    expect(noCache.exitCode).toBe(2);
    expect(noCache.plannedRuns).toBe(4);
    expect(noCache.maxPlannedRuns).toBeGreaterThanOrEqual(4);
    expect(noCache.text).toContain("Refusing estimated cost $");
    expect(noCache.text).toContain("(max $0.00)");
    expect(noCacheRunner.calls).toEqual([]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(testEngine, { recursive: true, force: true });
  }
});

class EmptyRunner extends FakeRunner {
  async run(opts: Parameters<Runner["run"]>[0]) {
    this.calls.push(opts.agent);
    return {
      text: correctnessOutput(opts.prompt, "[]"),
      tokens_est: 1,
      usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
      ...(this.usageComplete ? { usageComplete: true } : {}),
      steps: 1,
    };
  }
}

test("local review reuses verified zero-finding groups", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-local-cache-empty-"));
  const testEngine = await engine();
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(join(repo, "a.ts"), "one\ntwo\n");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"] },
    });
    const input = {
      repo: "local/test",
      cwd: repo,
      mode: "branch" as const,
      base_sha: "base",
      head_sha: "head",
      changed_files: ["a.ts"],
      hunks: [
        {
          file: "a.ts",
          text: hunkText,
          new_start: 1,
          new_lines: 2,
          added_lines: [2],
        },
      ],
      cleanup: async () => undefined,
      prepared_changes: [],
      base_tree_reader: { read: async () => undefined },
    };
    const context = {
      name: "test",
      toolHints: () => "test",
      riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
      excerpt: async () => "",
      check: async () => ({ ok: true, detail: "ok" }),
    };
    const first = new EmptyRunner();
    first.usageComplete = true;
    await runLocalReview({
      mode: "branch",
      repo,
      config,
      preparedInput: input,
      state,
      runner: first,
      context,
    });
    const events: string[] = [];
    const second = new EmptyRunner();
    const result = await runLocalReview({
      mode: "branch",
      repo,
      config,
      preparedInput: input,
      state,
      runner: second,
      context,
      outputFormat: "stream-json",
      stdout: (line) => events.push(line),
    });
    expect(second.calls).toEqual([]);
    expect(result.findings).toBe(0);
    expect(events.join("\n")).toContain('"chunks_reused":1');
    expect(events.join("\n")).toContain('"reused":true');
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(testEngine, { recursive: true, force: true });
  }
});

test("local cache reserve floor refuses before mixed-cache dispatch", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-local-cache-gate5-"));
  const testEngine = await engine();
  const input = {
    repo: "local/test",
    cwd: repo,
    mode: "branch" as const,
    base_sha: "base",
    head_sha: "head",
    changed_files: ["a.ts", "b.ts"],
    hunks: [
      { file: "a.ts", text: hunkText, new_start: 1, new_lines: 2, added_lines: [2] },
      {
        file: "b.ts",
        text: "@@ -0,0 +1,2 @@\n+B_MARKER\n+two",
        new_start: 1,
        new_lines: 2,
        added_lines: [1, 2],
      },
    ],
    cleanup: async () => undefined,
    prepared_changes: [],
    base_tree_reader: { read: async () => undefined },
  };
  const context = {
    name: "test",
    toolHints: () => "test",
    riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
    excerpt: async () => "",
    check: async () => ({ ok: true, detail: "ok" }),
  };
  const config = (overrides: Record<string, unknown> = {}) =>
    ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "costly" },
      prices: { costly: { input: 1, output: 1 } },
      profiles: { bounded: { reviewers: ["correctness"], samples: { correctness: 1 }, chunk_max_files: 1 } },
      review: { profile: "bounded", max_planned_runs: 1, ...overrides },
    });
  const staticRunner = () => ({
    kind: "host" as const,
    run: async () => ({ tool: "none", status: "skipped" as const, findings: [] }),
  });
  const chunks = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 800 });
  const [chunkA, chunkB] = chunks;
  if (!chunkA || !chunkB) throw new Error("missing source chunks");
  const run = (
    state: StateDb,
    runner: FakeRunner,
    cfg: ReturnType<typeof config>,
    exactChunks?: typeof chunks,
    runId?: string,
    outputFormat: "stream-json" | "json" = "stream-json",
  ) => {
    const events: string[] = [];
    return {
      events,
      result: runLocalReview({
        mode: "branch",
        ...(runId ? { runId } : {}),
        repo,
        config: cfg,
        preparedInput: input,
        ...(exactChunks ? { exactChunks } : {}),
        state,
        runner,
        context,
        staticRunner,
        outputFormat,
        stdout: (line) => events.push(line),
      }),
    };
  };
  const seed = async (state: StateDb) => {
    const runner = new FakeRunner();
    runner.usageComplete = true;
    const seeded = run(state, runner, config({ max_planned_runs: 3 }), [chunkA], "seed");
    await seeded.result;
  };
  try {
    await writeFile(join(repo, "a.ts"), "one\ntwo\n");
    await writeFile(join(repo, "b.ts"), "one\ntwo\n");

    const partialState = await StateDb.open(":memory:");
    try {
      await seed(partialState);
      const partialRunner = new FakeRunner();
      partialRunner.usageComplete = true;
      const partial = run(partialState, partialRunner, config({ max_planned_runs: 3 }), undefined, "partial");
      const result = await partial.result;
      expect(partial.events.join("\n")).not.toContain('"refusal"');
      expect(partial.events.join("\n")).toContain('"tasks_reused":1');
      expect(partial.events.join("\n")).toContain('"tasks_total":2');
      expect(partial.events.join("\n")).toContain('"chunks_reused":1');
      expect(partialRunner.calls.filter((agent) => agent === "reviewer")).toHaveLength(1);
      expect(partialRunner.calls.filter((agent) => agent === "verifier")).toHaveLength(1);
      expect(result.findings).toBe(2);
    } finally {
      partialState.close();
    }

    const refusalState = await StateDb.open(":memory:");
    try {
      await seed(refusalState);
      const refusalRunner = Object.assign(new FakeRunner(), { usageComplete: true });
      const refusal = run(
        refusalState,
        refusalRunner,
        config(),
        undefined,
        "mixed-cache-post-review-refusal",
        "json",
      );
      const result = await refusal.result;
      const json = JSON.parse(refusal.events[0] ?? "{}") as {
        exit_code?: number;
        stats?: Record<string, unknown>;
      };
      const cacheRows = (
        refusalState as unknown as { db: { query: (sql: string) => { get: () => { count: number } } } }
      ).db
        .query("SELECT COUNT(*) AS count FROM chunk_results")
        .get().count;

      expect(result).toMatchObject({ exitCode: 2, plannedRuns: 3, reportPath: "" });
      expect(refusalRunner.calls.filter((agent) => agent === "reviewer")).toHaveLength(0);
      expect(refusalRunner.calls.filter((agent) => agent === "verifier")).toHaveLength(0);
      expect(json).toMatchObject({
        exit_code: 2,
        stats: { refusal: { planned: 3, max: 1, reason: "size" }, tasks_total: 2, tasks_reused: 0 },
      });
      expect(refusalState.getRun("mixed-cache-post-review-refusal")).toMatchObject({
        status: "refused",
        planned: 3,
        tasks_total: 0,
        tasks_reused: 0,
        chunks_reused: 0,
      });
      expect(cacheRows).toBe(1);
      // phase3c owns run.completed identity coverage for this canonical stats object.
    } finally {
      refusalState.close();
    }

    const boundaryState = await StateDb.open(":memory:");
    try {
      const boundaryRunner = new FakeRunner();
      const boundary = run(boundaryState, boundaryRunner, config(), undefined, "boundary");
      const result = await boundary.result;
      expect(result.exitCode).toBe(2);
      expect(result.plannedRuns).toBe(4);
      expect(result.text).toContain("Refusing");
      expect(boundaryRunner.calls).toEqual([]);
      expect(boundaryState.getRun("boundary")).toMatchObject({ status: "refused", planned: 4 });
      expect(boundary.events.filter((line) => line.includes('"refusal"'))).toHaveLength(1);
    } finally {
      boundaryState.close();
    }

    const costState = await StateDb.open(":memory:");
    try {
      await seed(costState);
      const repoKey = `local/${createHash("sha1").update(repo).digest("hex").slice(0, 12)}`;
      costState.startRun({
        id: "cost-history",
        repo: repoKey,
        mode: "branch",
        models: config().models,
        instances: [
          {
            reviewer: "correctness",
            chunk: 1,
            sample: 1,
            tokens_est: 0,
            model: "costly",
            usage: {
              input: 2_000_000,
              cache_read: 0,
              cache_write: 0,
              output: 0,
              reasoning: 0,
              turns: 1,
            },
            usage_complete: true,
          },
        ],
      });
      costState.finishRun("cost-history", { cost_usd: 2 });
      const costRunner = new FakeRunner();
      costRunner.usageComplete = true;
      const cost = run(costState, costRunner, config({ max_cost_usd: 2 }), undefined, "cost");
      const result = await cost.result;
      expect(result.exitCode).toBe(2);
      expect(cost.events.join("\n")).toContain('"refusal"');
      expect(costRunner.calls.filter((agent) => agent === "reviewer")).toHaveLength(0);
      expect(costRunner.calls.filter((agent) => agent === "verifier")).toHaveLength(0);
    } finally {
      costState.close();
    }

    const skipState = await StateDb.open(":memory:");
    try {
      await writeFile(join(repo, "a.test.ts"), "one\ntwo\n");
      const testInput = {
        ...input,
        changed_files: ["a.test.ts"],
        hunks: [{ file: "a.test.ts", text: hunkText, new_start: 1, new_lines: 2, added_lines: [2] }],
      };
      const testChunks = chunkReviewInput(testInput, new Map(), { maxFiles: 1, maxDiffLines: 800 });
      const events: string[] = [];
      const runner = new FakeRunner();
      const result = await runLocalReview({
        mode: "branch",
        repo,
        config: config({ review_tests: "skip" }),
        preparedInput: testInput,
        exactChunks: testChunks,
        state: skipState,
        runner,
        context,
        staticRunner,
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      expect(result.exitCode).toBe(0);
      expect(runner.calls).toEqual([]);
      expect(events.join("\n")).not.toContain('"task.completed"');
      expect(events.join("\n")).toContain('"tasks_reused":0');
      expect(events.join("\n")).toContain('"tasks_total":0');
      expect(events.join("\n")).not.toContain('"refusal"');
    } finally {
      skipState.close();
    }

    const observerState = await StateDb.open(":memory:");
    const cacheRows = (
      observerState as unknown as { db: { query: (sql: string) => { get: () => { count: number } } } }
    ).db
      .query("SELECT COUNT(*) AS count FROM chunk_results")
      .get().count;
    try {
      const events: string[] = [];
      const stderr: string[] = [];
      let faulted = false;
      const result = await runLocalReview({
        mode: "branch",
        runId: "local-observer-fault",
        repo,
        config: config({ max_planned_runs: 4 }),
        preparedInput: input,
        state: observerState,
        runner: Object.assign(new FakeRunner(), { usageComplete: true }),
        context,
        staticRunner,
        outputFormat: "stream-json",
        stdout: (line) => {
          events.push(line);
          const event = JSON.parse(line) as { type?: string; kind?: string };
          if (!faulted && event.type === "task.completed" && event.kind) {
            faulted = true;
            throw new Error("observer local");
          }
        },
        stderr: (line) => stderr.push(line),
      });
      const task = events
        .map((line) => JSON.parse(line) as { type?: string; kind?: string; task_id?: string })
        .find((event) => event.type === "task.completed" && event.kind);
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial", findings: 2 });
      expect(observerState.getRun("local-observer-fault")).toMatchObject({
        status: "partial",
        planned: 4,
        completed: 4,
        successful: 4,
        failed: 0,
        findings_n: 2,
      });
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain("observer local");
      expect(stderr[0]).toContain(task?.task_id ?? "missing task id");
      expect(
        (observerState as unknown as { db: { query: (sql: string) => { get: () => { count: number } } } }).db
          .query("SELECT COUNT(*) AS count FROM chunk_results")
          .get().count,
      ).toBe(cacheRows);
    } finally {
      observerState.close();
    }

    const abortState = await StateDb.open(":memory:");
    const abortCacheRows = (
      abortState as unknown as { db: { query: (sql: string) => { get: () => { count: number } } } }
    ).db
      .query("SELECT COUNT(*) AS count FROM chunk_results")
      .get().count;
    try {
      const abort = new AbortController();
      const events: string[] = [];
      const stderr: string[] = [];
      let faulted = false;
      await expect(
        runLocalReview({
          mode: "branch",
          runId: "local-observer-abort",
          repo,
          config: config({ max_planned_runs: 4 }),
          preparedInput: input,
          state: abortState,
          runner: Object.assign(new FakeRunner(), { usageComplete: true }),
          context,
          staticRunner,
          outputFormat: "stream-json",
          signal: abort.signal,
          stdout: (line) => {
            events.push(line);
            const event = JSON.parse(line) as { type?: string; kind?: string };
            if (!faulted && event.type === "task.completed" && event.kind) {
              faulted = true;
              abort.abort(new Error("signal stop"));
              throw new Error("abort observer boom");
            }
          },
          stderr: (line) => stderr.push(line),
        }),
      ).rejects.toThrow("signal stop");
      const task = events
        .map((line) => JSON.parse(line) as { type?: string; kind?: string; task_id?: string })
        .find((event) => event.type === "task.completed" && event.kind);
      expect(abortState.getRun("local-observer-abort")).toMatchObject({ status: "aborted" });
      expect(JSON.parse(events.at(-1) ?? "{}")).toMatchObject({
        type: "run.failed",
        status: "aborted",
        error: "signal stop",
      });
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain("abort observer boom");
      expect(stderr[0]).toContain(task?.task_id ?? "missing task id");
      expect(events.join("\n")).not.toContain("abort observer boom");
      expect(
        (abortState as unknown as { db: { query: (sql: string) => { get: () => { count: number } } } }).db
          .query("SELECT COUNT(*) AS count FROM chunk_results")
          .get().count,
      ).toBe(abortCacheRows);
    } finally {
      abortState.close();
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(testEngine, { recursive: true, force: true });
  }
});

test("local cache reuses successful samples after a sibling failure", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-local-cache-samples-"));
  const testEngine = await engine();
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(join(repo, "a.ts"), ["one", "two", ""].join(String.fromCharCode(10)));
    const input = {
      repo: "local/test",
      cwd: repo,
      mode: "branch" as const,
      base_sha: "base",
      head_sha: "head",
      changed_files: ["a.ts"],
      hunks: [{ file: "a.ts", text: hunkText, new_start: 1, new_lines: 2, added_lines: [2] }],
      cleanup: async () => undefined,
      prepared_changes: [],
      base_tree_reader: { read: async () => undefined },
    };
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "costly" },
      prices: { costly: { input: 1, output: 1 } },
      review: { reviewers: ["correctness"], samples: { correctness: 2 }, max_planned_runs: 4 },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const context = {
      name: "test",
      toolHints: () => "test",
      riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
      excerpt: async () => "",
      check: async () => ({ ok: true, detail: "ok" }),
    };
    const run = async (runner: FakeRunner, runId: string) => {
      const events: string[] = [];
      const result = await runLocalReview({
        mode: "branch",
        runId,
        repo,
        config,
        preparedInput: input,
        state,
        runner,
        context,
        staticRunner: () => ({
          kind: "host" as const,
          run: async () => ({ tool: "none", status: "skipped" as const, findings: [] }),
        }),
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      return { events, result };
    };
    const firstRunner = new FakeRunner();
    firstRunner.usageComplete = true;
    firstRunner.failReviewerCall = 2;
    const first = await run(firstRunner, "sample-failure-1");
    expect(firstRunner.calls.filter((agent) => agent === "reviewer")).toHaveLength(2);
    expect(first.events.join(String.fromCharCode(10))).toContain('"tasks_reused":0');
    const verdict = (
      state as unknown as {
        db: { query: (sql: string) => { get: () => Parameters<typeof state.upsertVerdict>[0] | null } };
      }
    ).db
      .query(
        "SELECT repo, fingerprint, head_line_text_hash, verdict, reason, model, verified_at, candidate_digest, group_id, documentation_policy_digest, inventory_prompt_digest, verifier_prompt_digest, final_receipt_digest FROM verdicts LIMIT 1",
      )
      .get();
    if (!verdict) throw new Error("missing verifier memo");
    state.upsertVerdict({
      ...verdict,
      verdict: "false",
      reason: "false",
      final_receipt_digest:
        documentationReceiptDigest(
          assessVerdict(
            {
              id,
              source: "correctness",
              kind: "bug",
              severity: "high",
              file: "a.ts",
              line: 2,
              title: "bug",
              body: "bug",
              confidence: 1,
              verdict: "n/a",
            },
            { id, verdict: "false", line: 2, reason: "false" },
          ).finding,
        ) ?? null,
      verified_at: new Date().toISOString(),
    });

    const secondRunner = new FakeRunner();
    secondRunner.usageComplete = true;
    const second = await run(secondRunner, "sample-failure-2");
    expect(secondRunner.calls.filter((agent) => agent === "reviewer")).toHaveLength(1);
    expect(secondRunner.calls.filter((agent) => agent === "verifier")).toHaveLength(0);
    expect(second.events.join(String.fromCharCode(10))).toContain('"tasks_reused":1');
    expect(second.events.join(String.fromCharCode(10))).toContain('"tasks_total":2');
    expect(second.result.findings).toBe(0);
    expect(state.getRun("sample-failure-2")?.findings_n).toBe(0);
    expect(state.getRun("sample-failure-2")).toMatchObject({
      cache: { status: "written", reason: null, reused: 0, total: 1, written: 1, rejected: 0 },
      tasks_reused: 1,
      tasks_total: 2,
      planned: 3,
      completed: 3,
      tokens_input: 2,
      tokens_output: 2,
      tokens_reasoning: 0,
      verifier_reused: 1,
      cost_usd: 0.000002,
    });

    const thirdRunner = new FakeRunner();
    const third = await run(thirdRunner, "sample-failure-3");
    expect(thirdRunner.calls).toEqual([]);
    expect(third.events.join(String.fromCharCode(10))).toContain('"tasks_reused":2');
    expect(third.events.join(String.fromCharCode(10))).toContain('"chunks_reused":1');
    expect(third.result.findings).toBe(0);
    expect(state.getRun("sample-failure-3")).toMatchObject({
      cache: { status: "active", reason: null, reused: 1, total: 1 },
      tasks_reused: 2,
      tasks_total: 2,
      tokens_input: 0,
      tokens_output: 0,
      tokens_reasoning: 0,
      cost_usd: 0,
      chunks_reused: 1,
    });
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(testEngine, { recursive: true, force: true });
  }
});

test("local cache retains safe verifier relocation while rejecting an unsafe group", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-local-cache-relocation-"));
  const testEngine = await engine();
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(join(repo, "a.ts"), "one\ntwo\n");
    await writeFile(join(repo, "b.ts"), "one\ntwo\n");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "costly" },
      prices: { costly: { input: 1, output: 1 } },
      profiles: {
        bounded: { reviewers: ["correctness"], samples: { correctness: 1 }, chunk_max_files: 1 },
      },
      review: { profile: "bounded", max_planned_runs: 4 },
    });
    const input = {
      repo: "local/test",
      cwd: repo,
      mode: "branch" as const,
      base_sha: "base",
      head_sha: "head",
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        { file: "a.ts", text: hunkText, new_start: 1, new_lines: 2, added_lines: [2] },
        {
          file: "b.ts",
          text: "@@ -0,0 +1,2 @@\n+B_MARKER\n+two",
          new_start: 1,
          new_lines: 2,
          added_lines: [1, 2],
        },
      ],
      cleanup: async () => undefined,
      prepared_changes: [],
      base_tree_reader: { read: async () => undefined },
    };
    const context = {
      name: "test",
      toolHints: () => "test",
      riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
      excerpt: async () => "",
      check: async () => ({ ok: true, detail: "ok" }),
    };
    const chunks = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 800 });
    const [, chunkB] = chunks;
    if (!chunkB) throw new Error("missing safe chunk");
    const run = async (runner: FakeRunner, events: string[], exactChunks?: typeof chunks) =>
      runLocalReview({
        mode: "branch",
        repo,
        config,
        preparedInput: input,
        ...(exactChunks ? { exactChunks } : {}),
        state,
        runner,
        context,
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
        staticRunner: () => ({
          kind: "host",
          run: async () => ({ tool: "none", status: "skipped" as const, findings: [] }),
        }),
      });
    const firstEvents: string[] = [];
    const first = new FakeRunner();
    first.usageComplete = true;
    let firstVerifierCall = 0;
    first.verifierLineFor = () => [99, 1][firstVerifierCall++] ?? 99;
    const firstResult = await run(first, firstEvents);
    expect(firstResult.findings).toBe(1);
    expect(first.calls.filter((agent) => agent === "reviewer")).toHaveLength(2);
    expect(first.calls.filter((agent) => agent === "verifier")).toHaveLength(1);

    const repeated: [FakeRunner, string[]][] = [
      [new FakeRunner(), []],
      [new FakeRunner(), []],
    ];
    for (const [runner, events] of repeated) {
      const result = await run(runner, events, [chunkB]);
      expect(result.findings).toBe(1);
      expect(runner.calls).toEqual([]);
      expect(events.join("\n")).toContain('"tasks_reused":1');
      expect(events.join("\n")).toContain('"tasks_total":1');
      expect(events.join("\n")).toContain('"reused":true');
      expect(events.join("\n")).toContain('"input":0');
    }
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(testEngine, { recursive: true, force: true });
  }
});
