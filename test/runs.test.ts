import { expect, test } from "bun:test";
import { runRunsCommand } from "../src/cli/runs.ts";
import { StateDb } from "../src/state/db.ts";

test("runs command preserves legacy TSV stdout and writes decision accounting to stderr", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "one", repo: "owner/one", pr: 1, mode: "pr", planned: 2, completed: 2 });
    state.finishRun("one", {
      cost_usd: 1.25,
      cost_complete: true,
      findings_n: 3,
      cache: {
        status: "partial",
        reason: null,
        reused: 1,
        total: 2,
        miss_components: { model: 1 },
        rejections: { stale: 1 },
        written: 2,
        rejected: 1,
      },
      tasks_reused: 1,
      tasks_total: 2,
      successful: 1,
      failed: 1,
    });
    state.startRun({ id: "two", repo: "owner/two", mode: "branch" });
    state.finishRun("two", { cost_usd: 2 });
    state.insertDecision({
      repo: "owner/one",
      question: "gate",
      subject_key: "a",
      state_digest: "a".repeat(64),
      state_json: "{}",
      model: "m",
      mode: "shadow",
      used: true,
      latency_ms: 7,
      created_at: new Date().toISOString(),
    });
    state.insertDecision({
      repo: "owner/two",
      question: "gate",
      subject_key: "b",
      state_digest: "b".repeat(64),
      state_json: "{}",
      model: "m",
      mode: "shadow",
      latency_ms: 9,
      created_at: new Date().toISOString(),
    });
    const table: string[] = [];
    const stderr: string[] = [];
    await runRunsCommand({ state, stdout: (line) => table.push(line), stderr: (line) => stderr.push(line) });
    expect(table).toEqual([
      "date\trepo\tpr/mode\tprofile\tplanned/completed/successful/failed\tskipped\treused\tcache tasks\tprefix cache\tfindings\tfresh in\tcached\tout\t$\trecall\tprecision\tcoverage\tbench\tstatus",
      expect.stringMatching(
        /\towner\/two\tbranch\tstandard\t0\/0\/0\/0\t0\t0\tunknown\t-\t0\t0\t0\t0\t≥ \$2\.00\t—\t—\t—\t—\tcompleted$/,
      ),
      expect.stringMatching(
        /\towner\/one\t#1\/pr\tstandard\t2\/2\/1\/1\t0\t0\tpartial:1\/2; 1\/2\t-\t3\t0\t0\t0\t\$1\.25\t—\t—\t—\t—\tcompleted$/,
      ),
    ]);
    expect(stderr).toEqual([
      "Reviewer metrics two: none",
      "Reviewer metrics one: none",
      expect.stringMatching(/^Decision accounting \(window start: /),
      "question\tcalls\tused\tused_fraction\tmedian_latency_ms",
      "gate\t2\t1\t0.5\t8",
      "second_sample\t0\t0\tnull\tnull",
      "verify_prefilter\t0\t0\tnull\tnull",
      "reply\t0\t0\tnull\tnull",
    ]);
    const json: string[] = [];
    const result = await runRunsCommand({
      state,
      repo: "owner/one",
      json: true,
      stdout: (line) => json.push(line),
    });
    expect(result.runs).toHaveLength(1);
    const output = JSON.parse(json[0] ?? "{}");
    expect(Object.keys(output)).toEqual(["runs", "decisions"]);
    expect(output.runs[0]).toMatchObject({
      cost_usd: 1.25,
      cost_complete: true,
      cache: {
        status: "partial",
        reason: null,
        reused: 1,
        total: 2,
        miss_components: { model: 1 },
        rejections: { stale: 1 },
        written: 2,
        rejected: 1,
      },
      tasks_reused: 1,
      tasks_total: 2,
      planned: 2,
      completed: 2,
      successful: 1,
      failed: 1,
      status: "completed",
    });
    expect(output.decisions.questions[0]).toEqual({
      question: "gate",
      calls: 1,
      used: 1,
      used_fraction: 1,
      median_latency_ms: 7,
    });
  } finally {
    state.close();
  }
});

test.each([
  {
    id: "refused",
    status: "refused" as const,
    skipped: { guidelines: 1, refusal: { reason: "cost" } },
    expected: 1,
  },
  { id: "empty", status: "completed" as const, skipped: {}, expected: 0 },
  { id: "completed", status: "completed" as const, skipped: { correctness: 2, guidelines: 1 }, expected: 3 },
])("runs command reports numeric skipped totals for $id runs", async ({ id, status, skipped, expected }) => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id, repo: "owner/repo", mode: "pr" });
    state.finishRun(id, { status, skipped });
    const json: string[] = [];
    await runRunsCommand({ state, json: true, stdout: (line) => json.push(line), stderr: () => {} });
    const output = JSON.parse(json[0] ?? "{}");
    expect(output.runs[0].skipped).toBe(expected);
    expect(typeof output.runs[0].skipped).toBe("number");
    expect(json.join("\n")).not.toContain("[object Object]");

    const table: string[] = [];
    await runRunsCommand({ state, stdout: (line) => table.push(line), stderr: () => {} });
    const skippedColumn = table[0]?.split("\t").indexOf("skipped") ?? -1;
    expect(skippedColumn).toBeGreaterThanOrEqual(0);
    expect(table[1]?.split("\t")[skippedColumn]).toBe(String(expected));
    expect(table.join("\n")).not.toContain("[object Object]");
  } finally {
    state.close();
  }
});

test("runs command preserves partial counts and normalizes legacy rows", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "partial", repo: "owner/repo", mode: "pr", planned: 5, completed: 3 });
    state.finishRun("partial", { status: "partial", successful: 2, failed: 1 });
    const partial: string[] = [];
    await runRunsCommand({ state, stdout: (line) => partial.push(line), stderr: () => {} });
    expect(partial.join("\n")).toContain("5/3/2/1");
    expect(partial.some((line) => line.endsWith("partial"))).toBe(true);

    const legacy: string[] = [];
    const legacyState = {
      listRuns: () => [
        {
          id: "legacy",
          started_at: "2026-01-01T00:00:00.000Z",
          repo: "owner/legacy",
          pr: null,
          mode: "branch",
          profile: "standard",
          cache: { status: "write_skipped", reason: "legacy", reused: 0, total: 1 },
          chunks_reused: 0,
          findings_n: 0,
          tokens_input: 0,
          tokens_cache_read: 0,
          tokens_output: 0,
          cost_usd: null,
          cost_complete: false,
        },
      ],
      getRun: () => null,
      decisionAccounting: () => [
        { question: "gate", calls: 0, used: 0, used_fraction: null, median_latency_ms: null },
        { question: "second_sample", calls: 0, used: 0, used_fraction: null, median_latency_ms: null },
        { question: "verify_prefilter", calls: 0, used: 0, used_fraction: null, median_latency_ms: null },
        { question: "reply", calls: 0, used: 0, used_fraction: null, median_latency_ms: null },
      ],
    } as unknown as StateDb;
    await runRunsCommand({ state: legacyState, json: true, stdout: (line) => legacy.push(line) });
    expect(JSON.parse(legacy[0] ?? "{}").runs[0]).toEqual(
      expect.objectContaining({
        planned: null,
        completed: null,
        successful: null,
        failed: null,
        status: "completed",
        cache: { status: "write_skipped", reason: "legacy", reused: 0, total: 1 },
      }),
    );
  } finally {
    state.close();
  }
});

test("runs command reports deterministic direct Lever A reviewer metrics", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "lever-a", repo: "owner/lever-a", mode: "branch" });
    state.finishRun("lever-a", {
      instances: [
        {
          reviewer: "security",
          chunk: 0,
          sample: 1,
          tokens_est: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          usage_complete: true,
          read_targets: { caller: 0, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
          redundant_searches: 0,
        },
        {
          reviewer: "security",
          chunk: 1,
          sample: 1,
          tokens_est: 1,
          provenance: {
            attempts: [
              {
                ordinal: 1,
                purpose: "initial",
                outcome: "success",
                usage_complete: true,
              },
            ],
          },
        },
        {
          reviewer: "correctness",
          chunk: 0,
          sample: 1,
          tokens_est: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 6 },
          usage_complete: true,
          redundant_searches: 2,
          read_targets: { caller: 2, other_changed: 1, chunk: 0, unrelated: 0, unknown: 0 },
          provenance: {
            attempts: [
              {
                ordinal: 1,
                purpose: "initial",
                outcome: "success",
                usage_complete: true,
                tool_evidence: [
                  { name: "ctx_read", status: "completed", input_bytes: 0, input_sha256: "a".repeat(64) },
                  { name: "ctx_search", status: "completed", input_bytes: 0, input_sha256: "b".repeat(64) },
                ],
              },
            ],
          },
        },
        {
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          tokens_est: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 99 },
          usage_complete: false,
          redundant_searches: 3,
          read_targets: { caller: 0, other_changed: 0, chunk: 1, unrelated: 0, unknown: 0 },
          read_targets_incomplete: true,
          provenance: {
            attempts: [
              {
                ordinal: 1,
                purpose: "initial",
                outcome: "success",
                usage_complete: false,
                tool_evidence: [
                  { name: "ctx_read", status: "completed", input_bytes: 0, input_sha256: "c".repeat(64) },
                ],
              },
            ],
          },
        },
        {
          reviewer: "correctness",
          chunk: 2,
          sample: 1,
          tokens_est: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 4 },
          usage_complete: true,
          provenance: {
            attempts: [
              {
                ordinal: 1,
                purpose: "initial",
                outcome: "success",
                usage_complete: true,
                tool_evidence_truncated: true,
                tool_evidence: [
                  { name: "ctx_read", status: "completed", input_bytes: 0, input_sha256: "d".repeat(64) },
                  { name: "ctx_search", status: "completed", input_bytes: 0, input_sha256: "e".repeat(64) },
                ],
              },
            ],
          },
        },
        {
          reviewer: "guidelines",
          chunk: 0,
          sample: 1,
          tokens_est: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 9 },
          usage_complete: false,
          provenance: {
            attempts: [
              {
                ordinal: 1,
                purpose: "initial",
                outcome: "success",
                usage_complete: false,
                tool_evidence_truncated: true,
              },
            ],
          },
        },
      ],
    });

    const stdout: string[] = [];
    const stderr: string[] = [];
    const result = await runRunsCommand({
      state,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    expect(stdout[0]).toBe(
      "date\trepo\tpr/mode\tprofile\tplanned/completed/successful/failed\tskipped\treused\tcache tasks\tprefix cache\tfindings\tfresh in\tcached\tout\t$\trecall\tprecision\tcoverage\tbench\tstatus",
    );
    expect(result.runs[0]?.reviewers).toEqual([
      {
        source: "correctness",
        tasks: 3,
        turns_mean: 5,
        turns_n: 2,
        tool_reads_mean: 1.5,
        tool_reads_n: 2,
        redundant_searches: 5,
        read_targets: { caller: 2, other_changed: 1, chunk: 0, unrelated: 0, unknown: 0 },
        read_target_shares: { caller: 2 / 3, other_changed: 1 / 3, chunk: 0, unrelated: 0, unknown: 0 },
        read_target_samples: 1,
        read_target_incomplete_samples: 1,
      },
      {
        source: "guidelines",
        tasks: 1,
        turns_mean: null,
        turns_n: 0,
        tool_reads_mean: null,
        tool_reads_n: 0,
        redundant_searches: null,
        read_targets: null,
        read_target_shares: null,
        read_target_samples: 0,
        read_target_incomplete_samples: 0,
      },
      {
        source: "security",
        tasks: 2,
        turns_mean: 1,
        turns_n: 1,
        tool_reads_mean: 0,
        tool_reads_n: 1,
        redundant_searches: 0,
        read_targets: { caller: 0, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
        read_target_shares: null,
        read_target_samples: 1,
        read_target_incomplete_samples: 0,
      },
    ]);
    expect(stderr[0]).toBe(
      "Reviewer metrics lever-a: correctness tasks=3 turns=5/2 tool_reads=1.5/2 redundant=5 read_targets=caller:2/0.667,other_changed:1/0.333,chunk:0/0.000,unrelated:0/0.000,unknown:0/0.000/1+1 incomplete; guidelines tasks=1 turns=null/0 tool_reads=null/0 redundant=null read_targets=null/0+0 incomplete; security tasks=2 turns=1/1 tool_reads=0/1 redundant=0 read_targets=caller:0/null,other_changed:0/null,chunk:0/null,unrelated:0/null,unknown:0/null/1+0 incomplete",
    );

    const json: string[] = [];
    await runRunsCommand({ state, json: true, stdout: (line) => json.push(line) });
    expect(JSON.parse(json[0] ?? "{}").runs[0].reviewers).toEqual(result.runs[0]?.reviewers);
  } finally {
    state.close();
  }
});

test("read-target stats round-trip historical rows and size truncation retains complete samples", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "read-targets", repo: "owner/read-targets", mode: "branch" });
    state.finishRun("read-targets", {
      instances: Array.from({ length: 1_000 }, (_, chunk) => ({
        reviewer: "correctness" as const,
        chunk,
        sample: 1,
        tokens_est: 1,
        read_targets: { caller: 1, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
      })),
    });
    const instances = state.getRun("read-targets")?.instances ?? [];
    expect(instances.length).toBeLessThan(1_000);
    expect(instances.every((instance) => instance.read_targets_incomplete === undefined)).toBe(true);
    const result = await runRunsCommand({ state, stderr: () => {} });
    expect(result.runs[0]?.reviewers[0]).toMatchObject({
      read_targets: { caller: instances.length, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
      read_target_shares: { caller: 1, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
      read_target_samples: instances.length,
      read_target_incomplete_samples: 0,
    });
  } finally {
    state.close();
  }
});

for (const cache of [0, 25, "historical", "stage"] as const) {
  test(`runs cache availability preserves ${cache} evidence independently of reasoning`, async () => {
    const state = await StateDb.open(":memory:");
    const known = typeof cache === "number";
    const usage = {
      input: known ? 100 - cache : 100,
      cache_read: known ? cache : 0,
      cache_write: 0,
      output: 5,
      reasoning: 0,
      turns: 1,
    };
    try {
      state.startRun({ id: "cache-detail", repo: "owner/repo", mode: "branch" });
      state.finishRun("cache-detail", {
        instances:
          cache === "stage"
            ? []
            : [
                {
                  reviewer: "correctness",
                  chunk: 1,
                  sample: 1,
                  tokens_est: 105,
                  usage,
                  usage_complete: true,
                  usage_detail_complete: false,
                  ...(known ? { cached_input_tokens: cache } : {}),
                },
              ],
        ...(cache === "stage"
          ? {
              stage_attempts: [
                {
                  stage: "gate",
                  model: "m",
                  usage,
                  usage_complete: true,
                  usage_detail_complete: false,
                },
              ],
            }
          : {}),
        tokens_input: usage.input,
        tokens_cache_read: usage.cache_read,
        tokens_output: usage.output,
        cost_usd: 0.123,
        cost_complete: true,
      });
      const stdout: string[] = [];
      const result = await runRunsCommand({ state, stdout: (line) => stdout.push(line), stderr: () => {} });
      const run = result.runs[0];
      expect(run?.tokens_input).toBe(known ? usage.input : null);
      expect(run?.tokens_cache_read).toBe(known ? cache : null);
      expect(run?.cost_usd).toBe(0.123);
      expect(run?.cost_complete).toBe(true);
      expect(run?.usage_detail_complete).toBe(false);
      if (known) {
        expect(run).not.toHaveProperty("cost_note");
        expect(stdout.join("\n")).not.toContain("unavailable");
      } else {
        expect(run?.cost_note).toContain("unknown cache charged at full input rate");
        expect(stdout.join("\n")).toContain("unavailable");
      }
      const json: string[] = [];
      await runRunsCommand({ state, json: true, stdout: (line) => json.push(line), stderr: () => {} });
      expect(JSON.parse(json[0] ?? "{}").runs[0]).toEqual(run);
    } finally {
      state.close();
    }
  });
}

for (const complete of [false, true] as const) {
  test(`runs honors explicit cache completeness ${complete} after instance JSON round-trip`, async () => {
    const state = await StateDb.open(":memory:");
    try {
      state.startRun({ id: "explicit-cache", repo: "owner/repo", mode: "branch" });
      state.finishRun("explicit-cache", {
        tokens_input: 100,
        tokens_cache_read: 10,
        instances: [
          {
            reviewer: "correctness",
            chunk: 1,
            sample: 1,
            tokens_est: 100,
            cache_read_complete: complete,
            usage_detail_complete: true,
            cached_input_tokens: 10,
            usage: { input: 100, cache_read: 10, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          },
        ],
      });
      expect(state.getRun("explicit-cache")?.instances[0]?.cache_read_complete).toBe(complete);
      expect(state.getRun("explicit-cache")?.tokens_cache_read).toBe(10);
      const result = await runRunsCommand({ state, stderr: () => {} });
      expect(result.runs[0]?.tokens_cache_read).toBe(complete ? 10 : null);
      expect(result.runs[0]?.tokens_input).toBe(complete ? 100 : null);
    } finally {
      state.close();
    }
  });
}
