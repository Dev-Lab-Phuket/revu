import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Golden, PredictionSnapshot } from "../src/bench/index.ts";
import { GOLDEN_VERSION, SNAPSHOT_VERSION, scoreGolden } from "../src/bench/index.ts";
import { aggregateInstanceCosts, aggregateRunCosts } from "../src/cost.ts";
import { selectCostGuard } from "../src/cost-guard.ts";
import { chunkReviewInput } from "../src/input/chunk.ts";
import { prepareInputPack } from "../src/input/pack.ts";
import type { FileClassification } from "../src/input/selection.ts";
import { FileMemoryProvider, InMemoryOutcomeStore } from "../src/memory/file.ts";
import { validateOutputEvent } from "../src/output/protocol.ts";
import { renderPrSummary } from "../src/output/summary.ts";
import type { ResolvedCustomAgent } from "../src/rules/custom-agents.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { RunFailure, type RunOptions, type RunResult, type Runner } from "../src/runner/runner.ts";
import {
  type ReviewFanoutOptions,
  type ReviewProgress,
  appendRoleInstructions,
  cacheAffinityKey,
  parseFindings,
  partialReview,
  planReviewRuns,
  planReviewTaskRouting,
  planReviewTasks,
  prefetchSecondSampleDecisions,
  repairPrompt,
  reviewPromptDigest,
  runConfiguredReviews as runConfiguredReviewsRaw,
  runCorrectnessReview,
  secondSampleDecisionKey,
  secondSampleTeacherLabel,
  securityLensPromptDigest,
} from "../src/stages/review.ts";
import { StateDb, findingFingerprint } from "../src/state/db.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { Finding, Learning, MatchedRule, ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: "/r",
  cwd: "/r",
  mode: "branch",
  base_sha: "b",
  head_sha: "h",
  changed_files: ["a.ts"],
  hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
};

test("diagnostic output and effective effort reach task observers", async () => {
  const outputs: unknown[] = [];
  const progress: ReviewProgress[] = [];
  const out = await runConfiguredReviews(
    input,
    new Map(),
    new FakeRunner([
      {
        text: "[]",
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        effective_effort: "medium",
        variant_downgraded: true,
      },
    ]),
    [{ source: "correctness", model: "test-model", variant: "high", required: true }],
    undefined,
    { onReviewerOutput: (output) => outputs.push(output), onProgress: (event) => progress.push(event) },
  );
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toMatchObject({ candidate_count: 0 });
  expect(out.instances?.[0]).toMatchObject({ effective_effort: "medium", variant_downgraded: true });
  expect(progress[0]).toMatchObject({ effective_effort: "medium", variant_downgraded: true });
});

test("diagnostic output failures do not affect review completion or accounting", async () => {
  for (const repair of [false, true]) {
    for (const warningThrows of [false, true]) {
      const item = finding("correctness");
      const runner = new FakeRunner(repair ? ["invalid", json(item)] : [json(item)]);
      let writes = 0;
      let warnings = 0;
      const options: ReviewFanoutOptions = {
        captureAttribution: true,
        onReviewerOutput: () => {
          writes++;
          throw new Error("SQLITE_BUSY");
        },
        onReviewerOutputWarning: () => {
          warnings++;
          if (warningThrows) throw new Error("warning sink failed");
        },
      };
      const out = await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", model: "m", variant: "high", required: true }],
        undefined,
        options,
      );
      expect(writes).toBe(repair ? 2 : 1);
      expect(warnings).toBe(writes);
      expect(out.complete).toBe(true);
      expect(out.infrastructureErrors).toBeUndefined();
      expect(out.findings).toEqual([expect.objectContaining({ title: item.title })]);
      expect(out.task_counts).toMatchObject({ planned: 1, completed: 1, successful: 1, failed: 0 });
      expect(out.tokens_est).toBe(repair ? 4 : 2);
      expect(out.attribution?.groups[0]).toMatchObject({ complete: true, successful: true });
    }
  }
});

const standardRouting = { reviewTests: "full" as const, correctnessTestsModel: "test-model" };

function runConfiguredReviews(
  reviewInput: Parameters<typeof runConfiguredReviewsRaw>[0],
  rules: Parameters<typeof runConfiguredReviewsRaw>[1],
  runner: Parameters<typeof runConfiguredReviewsRaw>[2],
  reviewers: Parameters<typeof runConfiguredReviewsRaw>[3],
  context?: Parameters<typeof runConfiguredReviewsRaw>[4],
  options?: ReviewFanoutOptions,
) {
  return runConfiguredReviewsRaw(reviewInput, rules, runner, reviewers, context, {
    ...options,
    routing: standardRouting,
  } as Parameters<typeof runConfiguredReviewsRaw>[5]);
}

class FakeRunner implements Runner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  constructor(private outputs: (string | Error | RunResult | Promise<string | RunResult>)[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    opts.telemetry?.onInitialTurn?.({
      agent: opts.agent,
      attempt: 1,
      turns: 1,
    });
    let out = await (this.outputs.shift() ?? "[]");
    if (
      typeof out === "string" &&
      opts.prompt.includes("Role instructions: correctness") &&
      out.startsWith("[")
    )
      out = correctnessJson(out);
    if (out instanceof Error) throw out;
    if (typeof out !== "string") {
      if (opts.prompt.includes("Role instructions: correctness") && out.text.startsWith("["))
        return { ...out, text: correctnessJson(out.text) };
      return out;
    }
    return {
      text: out,
      tokens_est: 2,
      steps: 3,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function correctnessJson(value: string, contracts = "none", security = false): string {
  return [
    "<!-- lenses -->",
    `contracts: checked, ${contracts}`,
    "lifecycle: checked, none",
    "error flow: checked, none",
    "placeholders/drift: checked, none",
    "persistence: checked, none",
    "concurrency/ordering: checked, none",
    "inputs and boundaries: checked, none",
    ...(security ? ["security: checked, none"] : []),
    "<!-- /lenses -->",
    "```json",
    value,
    "```",
  ].join("\n");
}

describe("review core", () => {
  test("preserves nested code fences without review repair", async () => {
    for (const source of ["correctness", "guidelines"] as const) {
      const item = {
        ...finding(source),
        body: "Use this code:\n```ts\nconst x = 1;\n```",
        suggestion: "```ts\nconst x = 2;\n```",
      };
      const fenced = ["```json", json(item), "```"].join("\n");
      for (const output of source === "correctness"
        ? [correctnessJson(json(item)), `Degraded lenses\n${fenced}`]
        : [fenced]) {
        const runner = new FakeRunner([output]);
        const out = await runConfiguredReviews(input, rulesFor("a.ts"), runner, [
          { source, variant: "medium", model: "model" },
        ]);
        expect(out.findings[0]?.body).toBe(item.body);
        expect(out.findings[0]?.suggestion).toBe(item.suggestion);
        expect(out.attempts).toBe(1);
        expect(runner.calls).toHaveLength(1);
      }
    }
  });

  test("strict review fence failures retain their diagnostic", () => {
    for (const output of [
      "```json\n[]\n```\n```json\n[]\n```",
      "```json\n[]\n```\nprose",
      "```json\n[",
      "```ts\n[]\n```",
    ]) {
      expect(() => parseFindings(output, "guidelines")).toThrow(
        "expected raw JSON array or exactly one json fence",
      );
    }
    expect(parseFindings("```json []```", "guidelines")).toEqual([]);
  });
  test("enforces reviewer source", () => {
    expect(() => parseFindings(json(finding("guidelines")))).toThrow();
    expect(parseFindings(json(finding("guidelines")), "guidelines")[0]?.source).toBe("guidelines");
  });

  test("requires and strips seven correctness lenses", async () => {
    const wrapped = correctnessJson(json(finding("correctness")));
    expect(parseFindings(wrapped)).toHaveLength(1);
    expect(parseFindings(correctnessJson("[]"))).toEqual([]);
    // Raw JSON has no fenced fallback: success proves the seven-line wrapper was stripped.
    const raw = wrapped.replace("```json\n", "").replace("\n```", "");
    expect(parseFindings(raw)).toHaveLength(1);
    expect(() => parseFindings(raw.replace("inputs and boundaries: checked, none\n", ""))).toThrow();
    expect(() =>
      parseFindings(raw.replace("inputs and boundaries: checked, none", "contracts: checked, none")),
    ).toThrow();
    const runner = new FakeRunner([wrapped]);
    const out = await runCorrectnessReview(input, new Map(), runner, "model", "medium");
    expect(out.findings).toHaveLength(1);
    expect(out.attempts).toBe(1);
    expect(runner.calls[0]).toMatchObject({ agent: "reviewer", model: "model", cwd: "/r" });
    expect(runner.calls[0]?.prompt).toContain("Review focus: correctness only.");
    const shippedRole = await Bun.file(new URL("../prompts/correctness.md", import.meta.url)).text();
    const dispatchedRole = runner.calls[0]?.prompt.split("## Role instructions: correctness\n")[1];
    expect(dispatchedRole).toBe(shippedRole.trim());
    expect(dispatchedRole).toContain("compare relevant alternate entry paths");
    expect(dispatchedRole).toContain("equivalent required initialization and state setup");
    expect(dispatchedRole).toContain("nullable interpolation through the complete rendered sentence");
    expect(dispatchedRole).toContain("all/no-selection values and missing period/window inputs");
    expect(dispatchedRole).toContain("Tests asserting the current output are evidence of behavior");
    expect(dispatchedRole).toContain("first attempt that fails");
    expect(dispatchedRole).not.toMatch(/parcel_worker|sample_codec|summary-note:retry-cache|fixture-run-24/);
    expect(runner.calls[0]?.prompt).toContain("Ordinary correctness must never emit `kind`: `security`.");
    expect(runner.calls[0]?.prompt).toContain(
      "security-only issues unless the Security lens section is present",
    );
    expect(runner.calls[0]?.prompt).not.toContain("## Security lens");
    expect(runner.calls[0]?.prompt).toContain("<!-- lenses -->");
    expect(runner.calls[0]?.prompt).toContain("inputs and boundaries: checked, none|finding ids");
    expect(runner.calls[0]?.prompt).toContain(
      "Report any defect a user, caller or operator can actually hit",
    );
    expect(runner.calls[0]?.prompt).toContain("check the consumer against every shape the producer can emit");
    expect(runner.calls[0]?.prompt).not.toContain("Only report what you would block a merge for");
    expect(runner.calls[0]?.prompt).toContain("concurrency/ordering: checked, none|finding ids");
    expect(runner.calls[0]?.prompt).toContain(
      "Correctness must emit its required lenses wrapper immediately before the fence.",
    );
  });

  test("direct correctness review preserves runner error identity", async () => {
    const error = new Error("runner failure");
    await expect(
      runCorrectnessReview(input, new Map(), new FakeRunner([error]), "model", "medium"),
    ).rejects.toBe(error);
  });

  test("accepts valid correctness lens UUIDs", () => {
    const item = finding("correctness");
    expect(parseFindings(correctnessJson(json(item), item.id))).toEqual([item]);
    expect(parseFindings(correctnessJson(json(item), "00000000-0000-4000-8000-000000000000"))).toEqual([
      item,
    ]);
  });

  test("keeps parseable correctness findings when lenses degrade", async () => {
    const item = finding("correctness");
    const outputs = [
      ["```json", json(item), "```"].join("\n"),
      correctnessJson(json(item)).replace("lifecycle: checked, none", "lifecycle: unchecked"),
      correctnessJson(json(item)).replace("lifecycle: checked, none", "contracts: checked, none"),
    ];
    for (const output of outputs) {
      expect(parseFindings(output)).toEqual([item]);
      const runner = new FakeRunner([output]);
      const result = await runCorrectnessReview(input, new Map(), runner, "model", "medium");
      expect(result.findings).toEqual([item]);
      expect(result.attempts).toBe(1);
    }
  });

  test("keeps malformed-lens findings silent", () => {
    const item = finding("correctness");
    const warn = console.warn;
    let warnings = 0;
    console.warn = () => {
      warnings++;
    };
    try {
      expect(
        parseFindings(
          correctnessJson(json(item)).replace("lifecycle: checked, none", "lifecycle: unchecked"),
        ),
      ).toEqual([item]);
      expect(warnings).toBe(0);
    } finally {
      console.warn = warn;
    }
  });

  test("accepts comma-separated correctness lens UUIDs", () => {
    const first = finding("correctness");
    const second = finding("correctness");
    const findings = JSON.stringify([first, second]);
    for (const ids of [`${first.id},${second.id}`, `${first.id}, ${second.id}`])
      expect(parseFindings(correctnessJson(findings, ids))).toEqual([first, second]);
  });

  test("standard profile fan-out budgets source and test chunks separately", async () => {
    const reviewInput = {
      ...input,
      changed_files: ["src/a.ts", "test/a.test.ts"],
      hunks: [
        { file: "src/a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
        { file: "test/a.test.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const runner = new FakeRunner(["[]", "[]"]);
    await runConfiguredReviews(
      reviewInput,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "model" }],
      { classifications: { "src/a.ts": "source", "test/a.test.ts": "test" } },
      {
        profile: {
          ...profile({ chunk_max_files: 1, max_tool_reads: 25 }),
          name: "standard",
          max_tool_reads_explicit: false,
        },
      },
    );
    expect(runner.calls.find((call) => call.prompt.includes("### src/a.ts:1"))?.prompt).toContain(
      "Use at most 40 weighted read/search units.",
    );
    expect(runner.calls.find((call) => call.prompt.includes("## Compact context files"))?.prompt).toContain(
      "Use at most 25 weighted read/search units.",
    );
    const configured = new FakeRunner(["[]"]);
    await runConfiguredReviews(
      {
        ...input,
        changed_files: ["src/a.ts"],
        hunks: [reviewInput.hunks[0] as (typeof input.hunks)[number]],
      },
      new Map(),
      configured,
      [{ source: "correctness", variant: "medium", model: "model" }],
      { classifications: { "src/a.ts": "source" } },
      {
        profile: {
          ...profile({ max_tool_reads: 31 }),
          name: "standard",
          max_tool_reads_explicit: true,
        },
      },
    );
    expect(configured.calls[0]?.prompt).toContain("Use at most 31 weighted read/search units.");
  });

  test("reviewer prompt requires exact caller exploration", async () => {
    const prompt = await readFile(new URL("../agents/reviewer/prompt.md", import.meta.url), "utf8");
    expect(prompt).toContain(
      "For every changed exported symbol, search its callers once using an available read/search or GitNexus tool; supplied non-truncated Caller evidence for that symbol already counts as that search. Read callers when the change affects a contract, error behavior, or return shape.",
    );
    expect(prompt).toContain("Form hypotheses from changed behavior and contracts.");
    expect(prompt).toContain("bounded exploratory reads to form hypotheses");
    expect(prompt).toContain("consumers and producers of changed values");
    expect(prompt).toContain("lockfiles, generated files, CI configuration and mockups");
    expect(prompt).toContain("a real failure path, at any severity");
    expect(prompt).toContain("Stay within the tool-read budget.");
    expect(prompt).toContain(
      "Never edit files. Never run commands unless the message explicitly lists them as available.",
    );
    expect(loadAgentRegistry().reviewer.writes).toBe(false);
  });

  test("preserves lens markers inside legacy JSON", () => {
    const item = { ...finding("guidelines"), body: "<!-- lenses --> data <!-- /lenses -->" };
    expect(parseFindings(json(item), "guidelines")[0]?.body).toBe(item.body);
  });

  test("preserves lens markers inside correctness JSON payloads", () => {
    const item = { ...finding("correctness"), body: "<!-- lenses --> data <!-- /lenses -->" };
    expect(parseFindings(correctnessJson(json(item)))[0]?.body).toBe(item.body);
  });

  test("repairs unparseable correctness output", async () => {
    const invalid = [
      `missing lenses\n${json(finding("correctness"))}`,
      ["```json", "not json", "```"].join("\n"),
    ];
    for (const text of invalid) {
      const runner = new FakeRunner([text, correctnessJson("[]")]);
      const out = await runCorrectnessReview(input, new Map(), runner, "model", "medium");
      expect(out.attempts).toBe(2);
      expect(out.usage).toEqual({
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
        turns: 0,
      });
      expect(runner.calls[1]?.prompt).toContain("Restore the required seven-line lenses wrapper");
    }
  });

  test("security lens overlays execution and accepts only eight-line security findings", async () => {
    const lensFinding = { ...finding("correctness"), kind: "security" as const };
    const normalFinding = finding("correctness");
    const prefix = prepareInputPack(input, new Map(), {}).prefix;
    const runner = new FakeRunner([
      "invalid",
      correctnessJson(JSON.stringify([normalFinding, lensFinding]), "none", true),
    ]);
    const out = await runConfiguredReviewsRaw(
      input,
      new Map(),
      runner,
      [
        { source: "correctness", variant: "medium", model: "model", required: true },
        { source: "security", variant: "low", model: "security" },
      ],
      undefined,
      {
        profile: profile({ name: "deep" }),
        routing: { reviewTests: "full", correctnessTestsModel: "model", securityMode: "lens" },
      },
    );
    expect(out.findings).toMatchObject([
      { source: "correctness", kind: "bug", file: "a.ts" },
      { source: "security", kind: "security", file: "a.ts" },
    ]);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]?.prompt.slice(0, prefix.length)).toBe(prefix);
    expect(runner.calls[0]?.prompt).toContain("## Security lens");
    expect(runner.calls[0]?.prompt).toContain(
      "security-only issues unless the Security lens section is present",
    );
    expect(runner.calls[1]?.prompt).toContain("exact eighth line `security: checked, none|finding ids`");
    expect(await appendRoleInstructions("pack", "correctness", true)).toContain("## Security lens");
    expect(securityLensPromptDigest()).toBe(securityLensPromptDigest());
    expect(() => parseFindings(correctnessJson(json(lensFinding), "none", true))).toThrow();
    expect(() =>
      parseFindings(
        correctnessJson(json({ ...lensFinding, source: "security" }), "none", true),
        "correctness",
        false,
        true,
      ),
    ).toThrow();
    expect(
      parseFindings(correctnessJson(json(lensFinding), "none", true), "correctness", false, true),
    ).toEqual([lensFinding]);
    expect(
      parseFindings(
        correctnessJson(JSON.stringify([normalFinding, lensFinding]), "none", true),
        "correctness",
        false,
        true,
      ),
    ).toEqual([normalFinding, lensFinding]);
    expect(() => parseFindings(correctnessJson(json(lensFinding)), "correctness", false, true)).toThrow();
    expect(() => parseFindings(json(lensFinding), "correctness", false, true)).toThrow();
    expect(await appendRoleInstructions("pack", "correctness", true)).toContain("security: checked, none");
  });

  test("two-sample security lens counts normalized security findings twice", async () => {
    const emitted = { ...finding("correctness"), kind: "security" as const };
    const out = await runConfiguredReviewsRaw(
      input,
      new Map(),
      new FakeRunner([
        correctnessJson(json(emitted), "none", true),
        correctnessJson(json(emitted), "none", true),
      ]),
      [
        { source: "correctness", variant: "medium", model: "model", required: true },
        { source: "security", variant: "low", model: "security" },
      ],
      undefined,
      {
        profile: profile({ name: "deep", samples: { correctness: 2, guidelines: 1, security: 1 } }),
        routing: { ...standardRouting, securityMode: "lens" },
      },
    );
    expect(out.findings[0]).toMatchObject({
      source: "security",
      kind: "security",
      seen_in: { count: 2, total: 2 },
    });
  });

  test("merges forced security review with lensed correctness samples", async () => {
    const lensed = { ...finding("correctness"), kind: "security" as const };
    const runner = new FakeRunner([
      json({ ...lensed, source: "security" }),
      correctnessJson(json(lensed), "none", true),
      correctnessJson(json(lensed), "none", true),
    ]);
    const out = await runConfiguredReviewsRaw(
      input,
      new Map(),
      runner,
      [
        { source: "security", variant: "low", model: "security", required: true },
        { source: "correctness", variant: "medium", model: "model", required: true },
      ],
      undefined,
      {
        profile: profile({ name: "deep", samples: { correctness: 2, guidelines: 1, security: 1 } }),
        routing: { ...standardRouting, securityMode: "lens", securityPaths: new Set(["a.ts"]) },
      },
    );
    expect(runner.calls).toHaveLength(3);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]).toMatchObject({
      source: "security",
      kind: "security",
      seen_in: { count: 3, total: 3 },
    });
  });

  test("security reviewer and security lens preserve downstream parity", async () => {
    const separateFinding = { ...finding("security"), kind: "security" as const, rule_id: "security-rule" };
    const lensFinding = { ...separateFinding, source: "correctness" as const };
    const separate = await runConfiguredReviewsRaw(
      input,
      new Map(),
      new FakeRunner([json(separateFinding)]),
      [{ source: "security", variant: "low", model: "security" }],
      undefined,
      { profile: profile({ name: "deep" }), routing: { ...standardRouting, securityMode: "separate" } },
    );
    const lensed = await runConfiguredReviewsRaw(
      input,
      new Map(),
      new FakeRunner([correctnessJson(json(lensFinding), "none", true)]),
      [
        { source: "correctness", variant: "medium", model: "model", required: true },
        { source: "security", variant: "low", model: "security" },
      ],
      undefined,
      { profile: profile({ name: "deep" }), routing: { ...standardRouting, securityMode: "lens" } },
    );
    const separateResult = separate.findings[0];
    const lensResult = lensed.findings[0];
    if (!separateResult || !lensResult) throw new Error("missing parity finding");
    expect([separateResult.source, separateResult.kind]).toEqual(["security", "security"]);
    expect([lensResult.source, lensResult.kind]).toEqual(["security", "security"]);
    const fingerprint = (value: Finding) =>
      findingFingerprint({
        repo: "owner/repo",
        file: value.file,
        ...(value.rule_id ? { rule_id: value.rule_id } : {}),
        kind: value.kind,
        lineText: "x",
      });
    expect(fingerprint(lensResult)).toBe(fingerprint(separateResult));
    const summaryLine = (value: Finding) =>
      renderPrSummary({ findings: [value], inline: [value] })
        .split("\n")
        .find((line) => line.includes(value.title));
    expect(summaryLine(lensResult)).toBe(summaryLine(separateResult));
    const outcomes = new InMemoryOutcomeStore();
    const memory = new FileMemoryProvider({} as never, outcomes);
    await memory.retainOutcome("owner/repo", separateResult, "accepted");
    await memory.retainOutcome("owner/repo", lensResult, "accepted");
    const ruleTags = (await outcomes.recallOutcomes("owner/repo", ["security-rule"], 2)).map((hit) =>
      hit.tags.find((tag) => tag.startsWith("rule:")),
    );
    expect(ruleTags).toEqual(["rule:security-rule", "rule:security-rule"]);
    const golden: Golden = {
      version: GOLDEN_VERSION,
      repo: "owner/repo",
      pr: 1,
      head_sha: "a".repeat(40),
      base_sha: "b".repeat(40),
      captured_at: "2026-01-01T00:00:00.000Z",
      complete: true,
      entries: [
        {
          thread_id: "thread",
          comment_id: null,
          file: separateResult.file,
          line: separateResult.line,
          side: "RIGHT",
          original_line: null,
          original_commit: null,
          source: null,
          fingerprint: fingerprint(separateResult),
          title: separateResult.title,
          body: separateResult.body,
          source_kind: "bot",
          resolved: false,
          outdated: false,
          minimized: false,
          verdict: "real",
        },
      ],
    };
    const snapshot = (value: Finding): PredictionSnapshot => ({
      version: SNAPSHOT_VERSION,
      run_id: "run",
      repo: "owner/repo",
      pr: 1,
      head_sha: "a".repeat(40),
      tree_sha: "a".repeat(40),
      base_sha: "b".repeat(40),
      target_base_sha: "b".repeat(40),
      mode: "pr",
      scope: "full",
      captured_at: "2026-01-01T00:00:00.000Z",
      complete: true,
      completeness_reasons: [],
      predictions: [
        {
          fingerprint: fingerprint(value),
          file: value.file,
          line: value.line,
          side: "RIGHT",
          title: value.title,
          body: value.body,
        },
      ],
      golden_bytes: null,
      golden_digest: null,
    });
    expect(scoreGolden(golden, snapshot(lensResult)).pairs).toEqual(
      scoreGolden(golden, snapshot(separateResult)).pairs,
    );
  });

  test("configured security embeds static role prompt", async () => {
    const runner = new FakeRunner([json(finding("security"))]);
    await runConfiguredReviews(input, new Map(), runner, [
      { source: "security", variant: "medium", model: "model" },
    ]);
    expect(runner.calls[0]?.prompt).toContain("Review focus: security only.");
    expect(runner.calls[0]?.prompt).not.toContain("<!-- lenses -->");
  });

  test("configured guidelines passes model and context", async () => {
    const runner = new FakeRunner([json(finding("guidelines"))]);
    const out = await runConfiguredReviews(
      input,
      rulesFor("a.ts"),
      runner,
      [{ source: "guidelines", variant: "low", model: "mini" }],
      {
        risk: { status: "unavailable", summary: "risk ctx", entries: [] },
      },
    );
    expect(runner.calls[0]).toMatchObject({ agent: "reviewer", model: "mini" });
    expect(runner.calls[0]?.prompt).toContain("risk ctx");
    expect(runner.calls[0]?.prompt).toContain("Review focus: written rules only.");
    expect(runner.calls[0]?.prompt).not.toContain("<!-- lenses -->");
    expect(out.findings[0]).not.toHaveProperty("custom_agent_name");
  });

  test("configured reviews fan out disjoint chunks with a shared prepared prefix", async () => {
    const reviewInput: ReviewInput = {
      ...input,
      changed_files: ["src/a.ts", "lib/b.ts"],
      hunks: [
        { file: "src/a.ts", text: "@@ -1 +1 @@\n+source", new_start: 1, new_lines: 1, added_lines: [1] },
        { file: "lib/b.ts", text: "@@ -1 +1 @@\n+library", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const rules = new Map<string, MatchedRule[]>([
      [
        "src/a.ts",
        [
          {
            rule_id: "rule-src",
            path: "src/**",
            instructions: "src rule instruction body",
            source: "rules",
            docs: [{ path: "src.md", text: "src documentation body" }],
          },
        ],
      ],
      [
        "lib/b.ts",
        [
          {
            rule_id: "rule-lib",
            path: "lib/**",
            instructions: "lib rule instruction body",
            source: "rules",
            docs: [{ path: "lib.md", text: "lib documentation body" }],
          },
        ],
      ],
    ]);
    const runner = new FakeRunner(Array.from({ length: 8 }, () => "[]"));
    const reviewProfile = profile({
      samples: { correctness: 2, guidelines: 1, security: 2 },
      chunk_max_files: 1,
      max_parallel: 4,
    });
    const prefix = prepareInputPack(reviewInput, rules, {
      toolReadBudget: reviewProfile.max_tool_reads,
    }).prefix;

    await runConfiguredReviews(
      reviewInput,
      rules,
      runner,
      [
        { source: "correctness", variant: "medium", model: "correctness-model", required: true },
        { source: "security", variant: "medium", model: "security-model" },
      ],
      undefined,
      { profile: reviewProfile },
    );

    expect(runner.calls).toHaveLength(8);
    expect(runner.calls.map(({ agent }) => agent)).toEqual(Array(8).fill("reviewer"));
    expect(runner.calls.filter(({ model }) => model === "correctness-model")).toHaveLength(4);
    expect(runner.calls.filter(({ model }) => model === "security-model")).toHaveLength(4);
    expect(runner.calls.every(({ prompt }) => prompt.slice(0, prefix.length) === prefix)).toBe(true);

    const suffixes = runner.calls.map(({ prompt }) => prompt.slice(prefix.length));
    const srcSuffixes = suffixes.filter((suffix) => suffix.includes("### src/a.ts:1"));
    const libSuffixes = suffixes.filter((suffix) => suffix.includes("### lib/b.ts:1"));
    expect(srcSuffixes).toHaveLength(4);
    expect(libSuffixes).toHaveLength(4);
    expect(
      srcSuffixes.every((suffix) => suffix.includes('"rule-src"') && !suffix.includes('"rule-lib"')),
    ).toBe(true);
    expect(
      libSuffixes.every((suffix) => suffix.includes('"rule-lib"') && !suffix.includes('"rule-src"')),
    ).toBe(true);
    expect(srcSuffixes[0]).not.toBe(libSuffixes[0]);
    for (const suffix of suffixes) {
      expect(suffix).not.toContain("src rule instruction body");
      expect(suffix).not.toContain("lib rule instruction body");
      expect(suffix).not.toContain("src documentation body");
      expect(suffix).not.toContain("lib documentation body");
    }
  });

  test("profile instance preserves runner usage and session through persistence", async () => {
    const usage = { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 };
    const progress: ReviewProgress[] = [];
    const runner = new FakeRunner([
      {
        text: json(finding("correctness")),
        tokens_est: 7,
        steps: 1,
        usage,
        usageComplete: true,
        sessionId: "ses_review",
      },
    ]);
    const out = await runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "model" }],
      undefined,
      { profile: profile(), onProgress: (item) => progress.push(item) },
    );
    const instances = out.instances ?? [];
    expect(instances).toEqual([
      {
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        kind: "ordinary",
        chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
        task_id: "49fc683d702df05ef3da745c9ce207ae5003c07202873ff9015768eda137e43e",
        tokens_est: 7,
        model: "model",
        variant: "medium",
        classification: "source",
        classification_mix: ["source"],
        usage,
        usage_complete: true,
        cache_read_complete: false,
        session_id: "ses_review",
        provenance: {
          location: {
            file: "a.ts",
            ranges: [{ start: 1, end: 1 }],
            owned_added: [{ start: 1, end: 1 }],
          },
          attempts: [
            {
              ordinal: 1,
              purpose: "initial",
              outcome: "success",
              usage,
              usage_complete: true,
              session_id: "ses_review",
            },
          ],
        },
      },
    ]);
    expect(progress[0]?.provenance).toBe(instances[0]?.provenance);
    const db = await StateDb.open(":memory:");
    try {
      db.startRun({ id: "review-usage", repo: "owner/name", mode: "branch", instances });
      expect(db.getRun("review-usage")?.instances).toEqual(instances);
    } finally {
      db.close();
    }
  });

  test("reviewer routes survive success, format repair and fatal partials", async () => {
    const usage = { input: 7, cache_read: 2, cache_write: 0, output: 3, reasoning: 1, turns: 1 };
    const result: RunResult = {
      text: "[]",
      tokens_est: 0,
      steps: 1,
      usage,
      usageComplete: true,
      billing: "subscription",
      endpoint: "sub",
    };
    for (const responses of [
      [result],
      [{ ...result, text: "invalid" }, result],
      [
        { ...result, text: "invalid" },
        new RunFailure("exhausted", { ...result, usageComplete: false }, undefined, "exhausted"),
      ],
    ]) {
      const expectedAttempts = responses.length;
      let out: Awaited<ReturnType<typeof runConfiguredReviews>> | undefined;
      try {
        out = await runConfiguredReviews(
          input,
          new Map(),
          new FakeRunner(responses),
          [{ source: "correctness", variant: "medium", model: "model" }],
          undefined,
          { profile: profile() },
        );
      } catch (error) {
        out = partialReview(error);
        if (!out) throw error;
      }
      expect(out.instances?.[0]?.provenance?.attempts).toHaveLength(expectedAttempts);
      expect(out.instances?.[0]?.billing).toBe("subscription");
      for (const attempt of out.instances?.[0]?.provenance?.attempts ?? [])
        expect(attempt).toMatchObject({ billing: "subscription", endpoint: "sub", usage });
      expect(out.usage.input).toBe(7 * expectedAttempts);
    }
  });

  test("records invalid initial and successful repair attempt provenance", async () => {
    const usage = { input: 7, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 };
    const repaired: RunResult = {
      text: "[]",
      tokens_est: 9,
      steps: 2,
      usage,
      usageComplete: true,
      effective_effort: "low",
      variant_downgraded: true,
      sessionId: "ses-repair",
      application_prompt: { bytes: 12, sha256: "a".repeat(64) },
      first_step_usage: usage,
      tool_evidence: [
        {
          name: "read",
          status: "completed",
          input_bytes: 2,
          input_sha256: "b".repeat(64),
          input: { path: "a.ts" },
        },
      ],
      backend: "openai-compatible",
      endpoint: "https://example.test/v1",
      provider: "openai",
      cost_reported: 0.1,
      variant_ignored: true,
    };
    const invalid: RunResult = {
      text: "not-json",
      tokens_est: 1,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      usageComplete: true,
      cost_reported: 0.4,
      effective_effort: "medium",
      variant_downgraded: false,
    };
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([invalid, repaired]),
      [{ source: "correctness", variant: "medium", model: "model" }],
      undefined,
      { profile: profile() },
    );
    const attempts = out.instances?.[0]?.provenance?.attempts;
    expect(out.instances?.[0]).toMatchObject({
      backend: "openai-compatible",
      endpoint: "https://example.test/v1",
      provider: "openai",
      cost_reported: 0.5,
      variant_ignored: true,
    });
    expect(
      aggregateInstanceCosts(out.instances ?? [], {}, { model: { input: 10, output: 10 } }).cost_usd,
    ).toBe(0.5);
    expect(out).toMatchObject({
      attempts: 2,
      usage: { input: 7, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 2 },
    });
    expect(attempts).toMatchObject([
      {
        ordinal: 1,
        purpose: "initial",
        outcome: "invalid_response",
        usage: { input: 0, turns: 1 },
        cost_reported: 0.4,
      },
      {
        ordinal: 2,
        purpose: "format_repair",
        outcome: "success",
        usage,
        usage_complete: true,
        session_id: "ses-repair",
        application_prompt: { bytes: 12 },
        first_step_usage: usage,
        tool_evidence: [{ name: "read" }],
        backend: "openai-compatible",
        endpoint: "https://example.test/v1",
        provider: "openai",
        cost_reported: 0.1,
        variant_ignored: true,
      },
    ]);
    expect(attempts?.[0]).not.toHaveProperty("session_id");
    expect(
      attempts?.map(({ effective_effort, variant_downgraded }) => ({ effective_effort, variant_downgraded })),
    ).toEqual([
      { effective_effort: "medium", variant_downgraded: false },
      { effective_effort: "low", variant_downgraded: true },
    ]);
    const instance = out.instances?.[0];
    if (!instance) throw new Error("missing instance");
    expect(() =>
      validateOutputEvent({
        type: "task.completed",
        run_id: "diagnostic",
        ts: new Date().toISOString(),
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        duration_ms: 0,
        findings_n: 0,
        completed: 1,
        total: 1,
        remaining_est_ms: 0,
        provenance: instance.provenance,
      }),
    ).not.toThrow();
    const dir = await mkdtemp(join(tmpdir(), "revu-effort-provenance-"));
    const state = await StateDb.open(join(dir, "state.db"));
    try {
      state.startRun({ id: "diagnostic", repo: "owner/repo", mode: "branch" });
      state.finishRun("diagnostic", { instances: [instance] });
      expect(state.getRun("diagnostic")?.instances?.[0]?.provenance).toEqual(instance.provenance);
    } finally {
      state.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("falls back to token pricing when either repair attempt lacks reported cost", async () => {
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    for (const [firstCost, secondCost] of [
      [undefined, 0.1],
      [0.4, undefined],
    ] as const) {
      const out = await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([
          {
            text: "not-json",
            tokens_est: 1,
            steps: 1,
            usage,
            usageComplete: true,
            ...(firstCost === undefined ? {} : { cost_reported: firstCost }),
          },
          {
            text: "[]",
            tokens_est: 1,
            steps: 1,
            usage,
            usageComplete: true,
            ...(secondCost === undefined ? {} : { cost_reported: secondCost }),
          },
        ]),
        [{ source: "correctness", variant: "medium", model: "model" }],
        undefined,
        { profile: profile() },
      );
      expect(out.instances?.[0]).not.toHaveProperty("cost_reported");
      expect(
        aggregateInstanceCosts(out.instances ?? [], {}, { model: { input: 10, output: 10 } }).cost_usd,
      ).toBe(20);
    }
  });

  test("sums reported cost for failed repair only when both attempts report it", async () => {
    const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    for (const partialCost of [0.1, undefined]) {
      const out = await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([
          { text: "not-json", tokens_est: 1, steps: 1, usage, usageComplete: true, cost_reported: 0.4 },
          new RunFailure("repair failed", {
            usage,
            steps: 1,
            effective_effort: "low",
            variant_downgraded: true,
            ...(partialCost === undefined ? {} : { cost_reported: partialCost }),
          }),
        ]),
        [{ source: "correctness", variant: "medium", model: "model" }],
        undefined,
        { profile: profile() },
      );
      if (partialCost === undefined) expect(out.instances?.[0]).not.toHaveProperty("cost_reported");
      else expect(out.instances?.[0]?.cost_reported).toBe(0.5);
      expect(out.instances?.[0]?.provenance?.attempts).toMatchObject([
        { cost_reported: 0.4 },
        {
          effective_effort: "low",
          variant_downgraded: true,
          ...(partialCost === undefined ? {} : { cost_reported: partialCost }),
        },
      ]);
    }
  });

  test("repair metadata preserves initial values after a no-partial failure", async () => {
    const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([
        {
          text: "not-json",
          tokens_est: 1,
          steps: 1,
          usage,
          backend: "initial-backend",
          endpoint: "https://initial.test",
          provider: "initial-provider",
        },
        new Error("repair failed"),
      ]),
      [{ source: "correctness", variant: "medium", model: "model" }],
      undefined,
      { profile: profile() },
    );
    expect(out.instances?.[0]).toMatchObject({
      backend: "initial-backend",
      endpoint: "https://initial.test",
      provider: "initial-provider",
    });
  });

  test("sparse successful repair metadata falls back to initial values", async () => {
    const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([
        {
          text: "not-json",
          tokens_est: 1,
          steps: 1,
          usage,
          backend: "initial-backend",
          endpoint: "https://initial.test",
          provider: "initial-provider",
        },
        { text: "[]", tokens_est: 1, steps: 1, usage, endpoint: "https://repair.test" },
      ]),
      [{ source: "correctness", variant: "medium", model: "model" }],
      undefined,
      { profile: profile() },
    );
    expect(out.instances?.[0]).toMatchObject({
      backend: "initial-backend",
      endpoint: "https://repair.test",
      provider: "initial-provider",
    });
  });

  test("sparse invalid repair metadata falls back to initial values", async () => {
    const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([
        {
          text: "not-json",
          tokens_est: 1,
          steps: 1,
          usage,
          backend: "initial-backend",
          endpoint: "https://initial.test",
          provider: "initial-provider",
        },
        { text: "still-not-json", tokens_est: 1, steps: 1, usage, provider: "repair-provider" },
      ]),
      [{ source: "correctness", variant: "medium", model: "model" }],
      undefined,
      { profile: profile() },
    );
    expect(out.instances?.[0]).toMatchObject({
      backend: "initial-backend",
      endpoint: "https://initial.test",
      provider: "repair-provider",
    });
  });

  test("forwards independent configured tool budgets to reviewer calls", async () => {
    const reviewInput = {
      ...input,
      changed_files: ["source.ts", "test/sample.test.ts"],
      hunks: [
        { file: "source.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
        {
          file: "test/sample.test.ts",
          text: "@@ -1 +1 @@\n+y",
          new_start: 1,
          new_lines: 1,
          added_lines: [1],
        },
      ],
    };
    const runner = new FakeRunner(["[]", "[]"]);
    await runConfiguredReviews(
      reviewInput,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "m" }],
      { classifications: { "source.ts": "source", "test/sample.test.ts": "test" } },
      {
        profile: profile({
          max_tool_reads: 25,
          max_tool_reads_explicit: true,
          chunk_max_files: 1,
          max_parallel: 2,
        }),
      },
    );
    expect(runner.calls.map((call) => call.toolBudget)).toEqual(Array(runner.calls.length).fill(25));
  });

  test("records partial timeout, cancellation, and error attempts without retry", async () => {
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const partial = {
      usage,
      steps: 1,
      usageComplete: false,
      application_prompt: { bytes: 2, sha256: "c".repeat(64) },
      backend: "openai-compatible",
      endpoint: "https://example.test/v1",
      provider: "openai",
      cost_reported: 0.25,
      variant_ignored: true,
    };
    const runner = new FakeRunner([
      new RunFailure("opencode timed out", partial),
      new RunFailure("opencode run aborted", partial),
      new RunFailure("opencode exited 1", partial),
    ]);
    const out = await runConfiguredReviews(
      input,
      rulesFor("a.ts"),
      runner,
      [
        { source: "correctness", variant: "medium", model: "c" },
        { source: "guidelines", variant: "low", model: "g" },
        { source: "security", variant: "medium", model: "s" },
      ],
      undefined,
      { profile: profile() },
    );
    expect(runner.calls).toHaveLength(3);
    expect(out.attempts).toBe(3);
    expect(out.instances?.map((instance) => instance.provenance?.attempts?.[0]?.outcome).sort()).toEqual([
      "cancelled",
      "error",
      "timeout",
    ]);
    expect(
      out.instances?.every((instance) => instance.provenance?.attempts?.[0]?.application_prompt?.bytes === 2),
    ).toBe(true);
    expect(
      out.instances?.every((instance) => !("session_id" in (instance.provenance?.attempts?.[0] ?? {}))),
    ).toBe(true);
    expect(
      out.instances?.every(
        (instance) => instance.backend === "openai-compatible" && instance.cost_reported === 0.25,
      ),
    ).toBe(true);
    expect(
      out.instances?.every((instance) => {
        const attempt = instance.provenance?.attempts?.[0];
        return (
          attempt?.backend === "openai-compatible" &&
          attempt.endpoint === "https://example.test/v1" &&
          attempt.provider === "openai" &&
          attempt.cost_reported === 0.25 &&
          attempt.variant_ignored === true
        );
      }),
    ).toBe(true);
    expect(out.instances?.every((instance) => instance.variant_ignored === true)).toBe(true);
  });

  test("retains variant_ignored on successful instances", async () => {
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([{ text: "[]", tokens_est: 1, steps: 1, usage, variant_ignored: true }]),
      [{ source: "correctness", variant: "medium", model: "m" }],
      undefined,
      { profile: profile() },
    );
    expect(out.instances?.[0]?.variant_ignored).toBe(true);
  });

  test("omits session id when failure has no partial evidence", async () => {
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([new Error("runner unavailable")]),
      [{ source: "correctness", variant: "medium", model: "m" }],
      undefined,
      { profile: profile() },
    );
    const attempt = out.instances?.[0]?.provenance?.attempts?.[0];
    expect(attempt).toMatchObject({ outcome: "error", usage_complete: false });
    expect(attempt).not.toHaveProperty("session_id");
  });

  test("required initial failure retains its actual attempt in partial evidence", async () => {
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([new RunFailure("timed out", { usage, steps: 1 })]),
        [{ source: "correctness", variant: "medium", model: "m", required: true }],
        undefined,
        { profile: profile() },
      );
    } catch (caught) {
      error = caught;
    }
    expect(partialReview(error)?.instances?.[0]?.provenance?.attempts).toMatchObject([
      { ordinal: 1, purpose: "initial", outcome: "timeout", usage },
    ]);
    expect(partialReview(error)?.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(partialReview(error)?.complete).toBe(false);
  });

  test("actual initial cancellation retains its attempt and propagates abort", async () => {
    const controller = new AbortController();
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    let started = false;
    const runner: Runner = {
      name: "cancel-initial",
      async run(opts) {
        started = true;
        return await new Promise<RunResult>((_resolve, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => reject(new RunFailure("cancelled", { usage, steps: 1 })),
            { once: true },
          );
        });
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const pending = runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "m", required: true }],
      undefined,
      { profile: profile(), signal: controller.signal },
    );
    while (!started) await Promise.resolve();
    controller.abort(new Error("stop"));
    let error: unknown;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain("stop");
    expect(partialReview(error)?.instances?.[0]?.provenance?.attempts).toMatchObject([
      { ordinal: 1, purpose: "initial", outcome: "cancelled", usage },
    ]);
  });

  test("repair cancellation retains initial invalid and cancelled repair attempts", async () => {
    const controller = new AbortController();
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    let calls = 0;
    const runner: Runner = {
      name: "cancel-repair",
      async run(opts) {
        if (calls++ === 0) return { text: "not-json", tokens_est: 1, steps: 1, usage };
        return await new Promise<RunResult>((_resolve, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => reject(new RunFailure("cancelled", { usage, steps: 1 })),
            { once: true },
          );
        });
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const pending = runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "m", required: true }],
      undefined,
      { profile: profile(), signal: controller.signal },
    );
    while (calls < 2) await Promise.resolve();
    controller.abort(new Error("stop"));
    let error: unknown;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    expect(partialReview(error)?.instances?.[0]?.provenance?.attempts).toMatchObject([
      { ordinal: 1, purpose: "initial", outcome: "invalid_response", usage },
      { ordinal: 2, purpose: "format_repair", outcome: "cancelled", usage },
    ]);
  });

  test("pre-start abort does not invent an attempt", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    let calls = 0;
    const runner: Runner = {
      name: "pre-start",
      async run() {
        calls += 1;
        throw new Error("must not run");
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", variant: "medium", model: "m", required: true }],
        undefined,
        { profile: profile(), signal: controller.signal },
      );
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain("stop");
    expect(calls).toBe(0);
    expect(partialReview(error)?.task_counts).toEqual({ planned: 1, completed: 0, successful: 0, failed: 0 });
  });

  test("coalesces owned additions before marking location truncated", async () => {
    const location = async (added_lines: number[]) => {
      const out = await runConfiguredReviews(
        {
          ...input,
          hunks: [
            {
              file: "a.ts",
              text: "x",
              new_start: 1,
              new_lines: added_lines.at(-1) ?? 1,
              added_lines,
            },
          ],
        },
        new Map(),
        new FakeRunner(["[]"]),
        [{ source: "correctness", variant: "medium", model: "m", required: true }],
        undefined,
        { profile: profile() },
      );
      return out.instances?.[0]?.provenance?.location;
    };
    expect(await location(Array.from({ length: 300 }, (_, index) => index + 1))).toMatchObject({
      owned_added: [{ start: 1, end: 300 }],
    });
    const disjoint = await location(Array.from({ length: 129 }, (_, index) => index * 2 + 1));
    expect(disjoint?.owned_added).toHaveLength(128);
    expect(disjoint?.owned_added_truncated).toBe(true);
  });

  test("fanout is concurrent, deterministic, and isolates optional failure", async () => {
    const runner = new FakeRunner([
      json(finding("correctness")),
      new Error("boom"),
      json(finding("security")),
    ]);
    const pending = runConfiguredReviews(input, rulesFor("a.ts"), runner, [
      { source: "correctness", variant: "medium", model: "a", required: true },
      { source: "guidelines", variant: "low", model: "b" },
      { source: "security", variant: "medium", model: "c" },
    ]);
    const out = await pending;
    expect(out.findings.map((f) => f.source)).toEqual(["correctness", "security"]);
    expect(out.failures?.[0]?.source).toBe("guidelines");
    expect(out.tokens_est).toBe(4);
    expect(out.steps).toBe(6);
    expect(out.task_counts).toEqual({ planned: 3, completed: 3, successful: 2, failed: 1 });
    expect(out.complete).toBe(true);
  });

  test("successful capped finalizer keeps review cost complete and passes the cost guard", async () => {
    let now = 0;
    let calls = 0;
    const schedule = globalThis.setTimeout;
    const deadlines: number[] = [];
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === "number") deadlines.push(ms);
      return schedule(callback, ms, ...args);
    }) as typeof setTimeout);
    const runner = new DirectRunner({
      endpoints: {
        local: {
          transport: "openai-compatible",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 300_000,
          prompt_cache_key: false,
          reasoning_effort: false,
          provider_routing: false,
        },
      },
      models: [["priced", "local"]],
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
      now: () => now,
      request: async (_endpoint, _body, signal) => {
        calls++;
        if (calls === 2) {
          // Simulate a 90 s response, including the runner's deadline timer.
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 20);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("deadline aborted"));
              },
              { once: true },
            );
          });
        }
        now = calls === 1 ? 10_000 : 100_000;
        return {
          content: calls === 1 ? "" : correctnessJson("[]"),
          finish_reason: calls === 1 ? "tool_calls" : "stop",
          ...(calls === 1
            ? { tool_calls: [{ id: String(calls), function: { name: "unknown", arguments: "{}" } }] }
            : {}),
          usage: { prompt_tokens: 10, cached_tokens: 0, completion_tokens: 2, reasoning_tokens: 0 },
        };
      },
    });
    let out: Awaited<ReturnType<typeof runConfiguredReviews>>;
    try {
      out = await runConfiguredReviews({ ...input, cwd: process.cwd() }, new Map(), runner, [
        {
          source: "correctness",
          variant: "medium",
          model: "priced",
          max_turns: 1,
          task_timeout_ms: 300_000,
          required: true,
        },
      ]);
    } finally {
      timerSpy.mockRestore();
    }
    expect(deadlines).toContain(290_000);
    expect(out.instances?.[0]).toMatchObject({ finalized_after_cap: true });
    expect(out.usageComplete).toBe(true);
    const totals = aggregateRunCosts([], {}, { priced: { input: 1, output: 1 } }, [
      {
        name: "reviewer",
        model: "priced",
        usage: out.usage,
        attempts: out.attempts,
        usageComplete: out.usageComplete,
      },
    ]);
    expect(totals.cost_complete).toBe(true);
    expect(
      selectCostGuard({
        planned: 1,
        maxPlannedRuns: 40,
        estimatedCost: null,
        measuredCost: totals.cost_usd,
        measuredCostComplete: totals.cost_complete,
        maxCost: 1,
      }),
    ).toBeNull();
  });

  test("retry throw preserves partial usage", async () => {
    const runner = new FakeRunner([
      json(finding("correctness")),
      "bad",
      new RunFailure("boom", {
        usage: { input: 7, cache_read: 3, cache_write: 2, output: 4, reasoning: 1, turns: 1 },
        cached_input_tokens: 3,
        steps: 5,
      }),
    ]);
    const out = await runConfiguredReviews(input, rulesFor("a.ts"), runner, [
      { source: "correctness", variant: "medium", model: "a", required: true },
      { source: "guidelines", variant: "low", model: "b" },
    ]);
    expect(out.findings.map((f) => f.source)).toEqual(["correctness"]);
    expect(out.failures?.[0]?.source).toBe("guidelines");
    expect(out.attempts).toBe(3);
    expect(out.tokens_est).toBe(4);
    expect(out.cached_input_tokens).toBeUndefined();
    expect(out.cacheReadComplete).toBe(false);
    expect(out.steps).toBe(11);
    expect(out.usage).toMatchObject({
      input: 7,
      cache_read: 3,
      cache_write: 2,
      output: 4,
      reasoning: 1,
      turns: 1,
    });
    expect(out.usageComplete).toBe(false);
    const totals = aggregateRunCosts([], {}, { priced: { input: 1_000_000, output: 1_000_000 } }, [
      {
        name: "reviewer",
        model: "priced",
        usage: out.usage,
        attempts: out.attempts,
        usageComplete: out.usageComplete,
      },
    ]);
    expect(totals).toMatchObject({
      tokens_input: 7,
      tokens_cache_read: 3,
      tokens_cache_write: 2,
      tokens_output: 4,
      tokens_reasoning: 1,
      cost_usd: 14.3,
      cost_complete: false,
    });
  });

  test("optional two invalid texts becomes isolated failure", async () => {
    const runner = new FakeRunner([
      "bad",
      {
        text: "also bad",
        tokens_est: 5,
        cached_input_tokens: 7,
        steps: 11,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      },
    ]);
    const out = await runConfiguredReviews(input, rulesFor("a.ts"), runner, [
      { source: "guidelines", variant: "low", model: "b" },
    ]);
    expect(out.findings).toEqual([]);
    expect(out.failures?.[0]?.source).toBe("guidelines");
    expect(out.attempts).toBe(2);
    expect(out.tokens_est).toBe(7);
    expect(out.cached_input_tokens).toBeUndefined();
    expect(out.cacheReadComplete).toBe(false);
    expect(out.steps).toBe(14);
  });

  test("required invalid retry failures reject", async () => {
    await expect(
      runConfiguredReviews(input, new Map(), new FakeRunner(["bad", new Error("boom")]), [
        { source: "correctness", variant: "medium", model: "a", required: true },
      ]),
    ).rejects.toThrow("boom");
    await expect(
      runConfiguredReviews(input, new Map(), new FakeRunner(["bad", "also bad"]), [
        { source: "correctness", variant: "medium", model: "a", required: true },
      ]),
    ).rejects.toThrow();
  });

  test("required retry failure preserves usage when a sibling succeeds", async () => {
    const runner = new FakeRunner([
      {
        text: "bad",
        tokens_est: 2,
        cached_input_tokens: 0,
        steps: 1,
        usage: { input: 3, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      },
      new Error("boom"),
      json({ ...finding("correctness"), file: "b.ts" }),
    ]);
    const out = await runConfiguredReviews(
      {
        ...input,
        changed_files: ["a.ts", "b.ts"],
        hunks: [
          ...input.hunks,
          { file: "b.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      },
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "a", required: true }],
      undefined,
      {
        profile: {
          samples: { correctness: 1, guidelines: 1, security: 1 },
          chunk_max_files: 1,
          chunk_max_lines: 100,
          max_tool_reads: 1,
          max_parallel: 1,
        },
      },
    );
    const totals = aggregateRunCosts(out.instances ?? [], { correctness: "a" }, {}, []);
    expect(out.failures?.[0]?.source).toBe("correctness");
    expect(totals.tokens_input).toBe(3);
  });

  test("invalid reviewer paths retry before any file read and corrected output succeeds", async () => {
    const retry: unknown[] = [];
    const runner = new FakeRunner([
      json({ ...finding("correctness"), file: "..\\outside.ts" }),
      json(finding("correctness")),
    ]);

    const out = await runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "a", required: true }],
      undefined,
      { telemetry: { onRetry: (event) => retry.push(event) } },
    );

    expect(out.findings).toHaveLength(1);
    expect(out.attempts).toBe(2);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]?.prompt).toContain("file must be repo-relative");
    expect(retry).toHaveLength(1);
  });

  test("telemetry uses the logical reviewer source", async () => {
    const events: { agent: string }[] = [];
    let calls = 0;
    const runner: Runner = {
      name: "telemetry",
      async run(opts) {
        opts.telemetry?.onHeartbeat?.({ agent: opts.agent, attempt: ++calls, elapsed_ms: 1 });
        return {
          text: calls === 1 ? "bad" : json(finding("guidelines")),
          tokens_est: 1,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    await runConfiguredReviews(
      input,
      rulesFor("a.ts"),
      runner,
      [{ source: "guidelines", variant: "low", model: "m" }],
      undefined,
      {
        telemetry: {
          onRetry: (event) => events.push(event),
          onHeartbeat: (event) => events.push(event),
        },
      },
    );
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.agent === "guidelines")).toBe(true);
  });

  test("repo-relative parser rejects mixed traversal, drive, UNC, and tilde paths", () => {
    for (const file of [
      "src/../outside.ts",
      "src\\..\\outside.ts",
      "C:\\outside.ts",
      "\\\\server\\share\\x.ts",
      "~/x.ts",
    ]) {
      expect(() => parseFindings(correctnessJson(json({ ...finding("correctness"), file })))).toThrow(
        "file must be repo-relative",
      );
    }
  });

  test("optional repeated invalid reviewer path fails open with first attempt stats", async () => {
    const runner = new FakeRunner([
      json({ ...finding("guidelines"), file: "..\\outside.ts" }),
      json({ ...finding("guidelines"), file: "C:\\outside.ts" }),
    ]);
    const out = await runConfiguredReviews(input, rulesFor("a.ts"), runner, [
      { source: "guidelines", variant: "low", model: "b" },
    ]);

    expect(out.findings).toEqual([]);
    expect(out.failures?.[0]?.source).toBe("guidelines");
    expect(out.attempts).toBe(2);
    expect(out.tokens_est).toBe(4);
    expect(out.steps).toBe(6);
    expect(runner.calls).toHaveLength(2);
  });

  test("optional no-profile pack failure fails open without runner", async () => {
    const runner = new FakeRunner([json(finding("guidelines"))]);
    const out = await runConfiguredReviews(
      input,
      rulesFor("a.ts"),
      runner,
      [{ source: "guidelines", variant: "low", model: "b" }],
      undefined,
      {
        assemblePack: async () => {
          throw new Error("pack boom");
        },
      },
    );

    expect(out.findings).toEqual([]);
    expect(out.failures?.[0]).toMatchObject({ source: "guidelines", message: "pack boom" });
    expect(out.attempts).toBe(0);
    expect(runner.calls).toHaveLength(0);
  });

  test("required no-profile pack failure remains fatal", async () => {
    const runner = new FakeRunner([json(finding("correctness"))]);
    await expect(
      runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        {
          assemblePack: async () => {
            throw new Error("pack boom");
          },
        },
      ),
    ).rejects.toThrow("pack boom");
    expect(runner.calls).toHaveLength(0);
  });

  test("empty hunks skips runner", async () => {
    const runner = new FakeRunner([json(finding("correctness"))]);
    const out = await runConfiguredReviews({ ...input, hunks: [] }, new Map(), runner, [
      { source: "correctness", variant: "medium", model: "m" },
    ]);
    expect(out.findings).toEqual([]);
    expect(runner.calls).toHaveLength(0);
  });

  test("profile scheduler runs independent groups concurrently", async () => {
    const many = {
      ...input,
      cwd: await mkdtemp(join(tmpdir(), "revu-review-")),
      repo: "o/r",
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        { file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
        { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    try {
      await Bun.write(join(many.cwd, "a.ts"), "x\n");
      await Bun.write(join(many.cwd, "b.ts"), "y\n");
      const runner = new DeferredReviewRunner();
      const pending = runConfiguredReviews(
        many,
        rulesFor("a.ts", "b.ts"),
        runner,
        [
          { source: "correctness", variant: "medium", model: "a", required: true },
          { source: "guidelines", variant: "low", model: "b" },
        ],
        undefined,
        {
          profile: profile({ max_parallel: 2, chunk_max_files: 1 }),
          selectTask: (task) => (task.task_index === 0 ? "reuse" : "run"),
        },
      );

      await runner.waitForStarts(2);
      expect(runner.peak).toBe(2);
      runner.releaseAll();
      await runner.waitForStarts(3);
      runner.releaseAll();
      const out = await pending;
      expect(runner.peak).toBeLessThanOrEqual(2);
      expect(out.instances?.map((item) => [item.reviewer, item.chunk])).toEqual([
        ["correctness", 2],
        ["guidelines", 1],
        ["guidelines", 2],
      ]);
    } finally {
      await rm(many.cwd, { recursive: true, force: true });
    }
  });

  test("required group failure preserves later group work", async () => {
    const reviewInput = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        ...input.hunks,
        { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const runner = new DeferredReviewRunner(
      new Map([
        ["a.ts:correctness:1", new Error("warm failure")],
        ["b.ts:correctness:1", new Error("required failure")],
      ]),
    );
    const pending = runConfiguredReviews(
      reviewInput,
      rulesFor("a.ts", "b.ts"),
      runner,
      [
        { source: "correctness", variant: "medium", model: "a", required: true },
        { source: "guidelines", variant: "low", model: "b" },
      ],
      undefined,
      { profile: profile({ max_parallel: 2, chunk_max_files: 1 }) },
    );
    await runner.waitForStarts(2);
    runner.releaseAll();
    await runner.waitForStarts(4);
    runner.releaseAll();
    let error: unknown;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    const partial = partialReview(error);
    expect(String(error)).toContain("warm failure");
    expect(partial?.failures?.map((failure) => failure.source)).toEqual(["correctness", "correctness"]);
    expect(partial?.instances?.map((instance) => [instance.reviewer, instance.chunk])).toEqual([
      ["correctness", 1],
      ["correctness", 2],
      ["guidelines", 1],
      ["guidelines", 2],
    ]);
    expect(runner.peak).toBeLessThanOrEqual(2);
  });

  test("optional failed sample does not block other groups", async () => {
    const reviewInput = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        ...input.hunks,
        { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const runner = new DeferredReviewRunner(new Map([["a.ts:guidelines:1", new Error("optional failure")]]));
    const pending = runConfiguredReviews(
      reviewInput,
      rulesFor("a.ts", "b.ts"),
      runner,
      [{ source: "guidelines", variant: "low", model: "b" }],
      undefined,
      { profile: profile({ max_parallel: 2, chunk_max_files: 1 }) },
    );
    await runner.waitForStarts(2);
    runner.releaseAll();
    const out = await pending;
    expect(out.failures?.map((failure) => failure.source)).toEqual(["guidelines"]);
    expect(out.instances).toHaveLength(2);
  });

  test("guidelines without matching rules or learnings is skipped", async () => {
    const runner = new FakeRunner([json(finding("correctness"))]);
    const out = await runConfiguredReviews(input, new Map(), runner, [
      { source: "correctness", variant: "medium", model: "a", required: true },
      { source: "guidelines", variant: "low", model: "b" },
    ]);
    expect(runner.calls.map((call) => call.agent)).toEqual(["reviewer"]);
    expect(out.skipped).toEqual({ guidelines: 1 });
    expect(out.failures).toEqual([]);
  });
  test("plans runnable review tasks for AGENTS conventions", () => {
    const many = {
      ...input,
      changed_files: ["a.ts", "b.ts"],
      hunks: [
        { file: "a.ts", text: "a", new_start: 1, new_lines: 1, added_lines: [1] },
        { file: "b.ts", text: "b", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const plan = planReviewRuns(
      many,
      rulesWith("a.ts", "agents:AGENTS.md"),
      [
        { source: "correctness", variant: "medium", model: "a", required: true },
        { source: "guidelines", variant: "low", model: "b" },
        { source: "security", variant: "medium", model: "c" },
      ],
      undefined,
      {
        profile: profile({ chunk_max_files: 1, samples: { correctness: 2, guidelines: 1, security: 1 } }),
        routing: standardRouting,
      },
    );

    expect(plan.chunks).toBe(2);
    expect(plan.reviewers).toEqual(["correctness", "guidelines", "security"]);
    expect(plan.reviewRuns).toBe(7);
  });

  test("progress fires once per runnable task with deterministic ETA", async () => {
    let t = 0;
    const progress: unknown[] = [];
    const now = () => {
      t += 100;
      return t;
    };
    await runConfiguredReviews(
      {
        ...input,
        changed_files: ["a.ts", "b.ts"],
        hunks: [
          { file: "a.ts", text: "a", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "b.ts", text: "b", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      },
      rulesFor("a.ts", "b.ts"),
      new FakeRunner([
        json(finding("correctness")),
        json(finding("correctness")),
        json(finding("guidelines")),
        json(finding("guidelines")),
      ]),
      [
        { source: "correctness", variant: "medium", model: "a", required: true },
        { source: "guidelines", variant: "low", model: "b" },
      ],
      undefined,
      {
        profile: profile({ chunk_max_files: 1, max_parallel: 1 }),
        now,
        onProgress: (item) => progress.push(item),
      },
    );

    expect(progress).toMatchObject([
      { completed: 1, total: 4, reviewer: "correctness", duration_ms: 100, remaining_est_ms: 300 },
      { completed: 2, total: 4, reviewer: "correctness", duration_ms: 100, remaining_est_ms: 200 },
      { completed: 3, total: 4, reviewer: "guidelines", duration_ms: 100, remaining_est_ms: 100 },
      { completed: 4, total: 4, reviewer: "guidelines", duration_ms: 100, remaining_est_ms: 0 },
    ]);
  });

  test("matching rule or learning keeps guidelines runnable", async () => {
    const withRule = new FakeRunner([json(finding("guidelines"))]);
    await runConfiguredReviews(input, rulesWith("a.ts", "agents:a.ts"), withRule, [
      { source: "guidelines", variant: "low", model: "b" },
    ]);
    expect(withRule.calls.map((call) => call.agent)).toEqual(["reviewer"]);

    const withLearning = new FakeRunner([json(finding("guidelines"))]);
    await runConfiguredReviews(
      input,
      new Map(),
      withLearning,
      [{ source: "guidelines", variant: "low", model: "b" }],
      {
        learnings: [learning("a.ts")],
      },
    );
    expect(withLearning.calls.map((call) => call.agent)).toEqual(["reviewer"]);
  });

  test("positive learnings reach production requests for ordinary, body, and file-level tasks", async () => {
    const learnings: Learning[] = [
      {
        ...learning("*.ts"),
        id: "synthetic-positive-rule",
        kind: "rule",
        scope: "file",
        statement: "Compare synthetic fixture inputs with their documented contract.",
      },
      {
        ...learning("a.ts"),
        id: "synthetic-positive-preference",
        scope: "file",
        statement: "Inspect synthetic fixture boundary values when reviewing changes.",
      },
    ];
    const [ordinary] = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 });
    if (!ordinary) throw new Error("missing ordinary chunk");
    const variants = [
      ordinary,
      {
        ...ordinary,
        chunk: { ...ordinary.chunk, id: "synthetic-body" },
        work: {
          kind: "body" as const,
          semantic_id: "synthetic-body",
          file: "a.ts",
          file_end: 1,
          declarations: [],
          ranges: [{ start: 1, end: 1 }],
          owned_added: [{ start: 1, end: 1 }],
          header: { file: "a.ts", start: 1, end: 1, text: "x" },
        },
      },
      {
        ...ordinary,
        chunk: { ...ordinary.chunk, id: "synthetic-file-level" },
        work: {
          kind: "file-level" as const,
          semantic_id: "synthetic-file-level",
          file: "a.ts",
          file_end: 1,
          exports: [],
          callers: { status: "unavailable" as const, callers: [] as [] },
        },
      },
    ];
    for (const chunk of variants) {
      const kind = chunk.work?.kind ?? "ordinary";
      const expectedReviewers: ("correctness" | "guidelines")[] =
        kind === "file-level" ? ["correctness"] : ["correctness", "guidelines"];
      const runner = new FakeRunner([]);
      const out = await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [
          { source: "correctness", variant: "medium", model: "c", required: true },
          { source: "guidelines", variant: "low", model: "g" },
        ],
        { learnings },
        { exactChunks: [chunk], captureAttribution: true },
      );
      expect(out.complete).toBe(true);
      expect(
        out.attribution?.observations.map((item) => [item.identity.reviewer, item.identity.kind]),
      ).toEqual(expectedReviewers.map((reviewer) => [reviewer, kind]));
      expect(runner.calls).toHaveLength(expectedReviewers.length);
      for (const [index, call] of runner.calls.entries()) {
        expect(call.prompt).toContain(`Role instructions: ${expectedReviewers[index]}`);
        const block = [...call.prompt.matchAll(/```json\n([\s\S]*?)\n```/g)].find((match) =>
          match[1]?.includes('"team_guidance_context_only"'),
        );
        if (!block?.[1]) throw new Error(`missing learning block in ${kind} request`);
        const rendered = JSON.parse(block[1]);
        expect(rendered.instruction).toContain("guidance is context only and never suppresses findings");
        expect(rendered.accepted_exceptions_do_not_flag).toEqual([]);
        expect(rendered.team_guidance_context_only).toHaveLength(2);
        expect(rendered.team_guidance_context_only).toEqual(
          expect.arrayContaining(
            learnings.map(({ id, kind, scope, pattern, statement }) => ({
              id,
              kind,
              scope,
              pattern,
              statement,
            })),
          ),
        );
      }
    }
  });

  test("unmatched path or rule-linked learning does not prevent guidelines skip", async () => {
    for (const item of [learning("other/**"), learning("a.ts", "absent-rule")]) {
      const runner = new FakeRunner([json(finding("correctness"))]);
      const out = await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [
          { source: "correctness", variant: "medium", model: "a", required: true },
          { source: "guidelines", variant: "low", model: "b" },
        ],
        { learnings: [item] },
        { captureAttribution: true },
      );
      expect(runner.calls.map((call) => call.agent)).toEqual(["reviewer"]);
      expect(out.skipped).toEqual({ guidelines: 1 });
      expect(
        out.attribution?.observations.find((item) => item.identity.reviewer === "guidelines"),
      ).toMatchObject({
        attempted: false,
        skipped: true,
        skip_reason: "guidelines:no-context",
      });
    }
  });

  test("dedupe ignores model supplied fingerprint", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "x\n");
      const one = { ...input, repo: "o/r", cwd: dir };
      const a = { ...finding("correctness"), fingerprint: "model-a" };
      const b = { ...finding("correctness"), fingerprint: "model-b" };
      const out = await runConfiguredReviews(
        one,
        new Map(),
        new FakeRunner([json(a), json(b)]),
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        { profile: profile({ samples: { correctness: 2, guidelines: 1, security: 1 } }) },
      );
      expect(out.findings).toHaveLength(1);
      expect(out.findings[0]?.fingerprint).toHaveLength(40);
      expect(out.findings[0]?.seen_in).toEqual({ count: 2, total: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("keeps exact chunk attribution through fanout and dedupe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "a\n");
      await Bun.write(join(dir, "b.ts"), "b\n");
      const many = {
        ...input,
        cwd: dir,
        changed_files: ["a.ts", "b.ts"],
        hunks: [
          { file: "a.ts", text: "@@ -1 +1 @@\n+a", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "b.ts", text: "@@ -1 +1 @@\n+b", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      };
      const chunks = chunkReviewInput(many, new Map(), { maxFiles: 1, maxDiffLines: 100 });
      const out = await runConfiguredReviews(
        many,
        new Map(),
        new FakeRunner([json(finding("correctness")), json({ ...finding("correctness"), file: "b.ts" })]),
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        { profile: profile({ chunk_max_files: 1 }), exactChunks: chunks },
      );
      expect(out.findings.map((finding) => out.attributions.get(finding.id))).toEqual(
        chunks.map((chunk) => ({ chunk_id: chunk.chunk.id })),
      );

      const sampled = await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([json(finding("correctness")), json(finding("correctness"))]),
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        { profile: profile({ samples: { correctness: 2, guidelines: 1, security: 1 } }) },
      );
      expect(sampled.findings).toHaveLength(1);
      const [sampleChunk] = chunkReviewInput(input, new Map(), { maxFiles: 25, maxDiffLines: 1200 });
      if (!sampleChunk) throw new Error("missing sample chunk");
      expect(sampled.attributions.get(sampled.findings[0]?.id ?? "")).toEqual({
        chunk_id: sampleChunk.chunk.id,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fanout preserves required reviewer successes when sibling instance fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "x\n");
      const one = { ...input, repo: "o/r", cwd: dir };
      const out = await runConfiguredReviews(
        one,
        new Map(),
        new FakeRunner([
          new Error("boom"),
          json(finding("correctness")),
          json(finding("correctness")),
          json(finding("correctness")),
        ]),
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        { profile: profile({ samples: { correctness: 4, guidelines: 1, security: 1 } }) },
      );
      expect(out.findings).toHaveLength(1);
      expect(out.failures?.[0]?.message).toContain("boom");
      expect(out.instances).toHaveLength(4);
      expect(out.findings[0]?.seen_in).toEqual({ count: 3, total: 4 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fanout fails a required reviewer when reused work masks only fresh failures", async () => {
    const runner = new FakeRunner([new Error("fresh one"), new Error("fresh two")]);
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        {
          profile: profile({ samples: { correctness: 3, guidelines: 1, security: 1 } }),
          selectTask: (task) => (task.task_index === 0 ? "reuse" : "run"),
        },
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("fresh one");
    expect(partialReview(error)?.failures).toHaveLength(2);
    expect(runner.calls).toHaveLength(2);
  });

  test("required repair failure retains one logical task's combined usage", async () => {
    const usage = (input: number, first?: number) => ({
      input,
      cache_read: input + 1,
      cache_write: input + 2,
      output: input + 3,
      reasoning: input + 4,
      turns: input + 5,
      ...(first === undefined ? {} : { first_turn_cache_read: first }),
    });
    const runner = new FakeRunner([
      { text: "invalid", tokens_est: 7, steps: 2, usage: usage(1, 0) },
      { text: "still invalid", tokens_est: 11, steps: 3, usage: usage(10, 99) },
    ]);
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", variant: "medium", model: "actual", required: true }],
        undefined,
        { profile: profile() },
      );
    } catch (caught) {
      error = caught;
    }
    const partial = partialReview(error);
    expect(partial?.attempts).toBe(2);
    expect(partial?.usage).toEqual({
      input: 11,
      cache_read: 13,
      cache_write: 15,
      output: 17,
      reasoning: 19,
      turns: 21,
      first_turn_cache_read: 0,
    });
    expect(partial?.instances).toHaveLength(1);
    expect(partial?.instances?.[0]).toMatchObject({
      reviewer: "correctness",
      model: "actual",
      classification: "source",
      tokens_est: 18,
      usage: partial?.usage,
    });
  });

  test("repair cache telemetry cannot fill an absent initial measurement", async () => {
    const usage = (first?: number) => ({
      input: 1,
      cache_read: 2,
      cache_write: 3,
      output: 4,
      reasoning: 5,
      turns: 6,
      ...(first === undefined ? {} : { first_turn_cache_read: first }),
    });
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([
          { text: "invalid", tokens_est: 1, steps: 1, usage: usage() },
          { text: "invalid", tokens_est: 1, steps: 1, usage: usage(9) },
        ]),
        [{ source: "correctness", variant: "medium", model: "actual", required: true }],
        undefined,
        { profile: profile() },
      );
    } catch (caught) {
      error = caught;
    }
    expect(partialReview(error)?.usage?.first_turn_cache_read).toBeUndefined();
  });

  test("seen_in excludes unrelated ordinary chunks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "x\n");
      await Bun.write(join(dir, "b.ts"), "y\n");
      const one = {
        ...input,
        repo: "o/r",
        cwd: dir,
        changed_files: ["a.ts", "b.ts"],
        hunks: [
          { file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      };
      const out = await runConfiguredReviews(
        one,
        new Map(),
        new FakeRunner([json(finding("correctness")), json(finding("correctness"))]),
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        { profile: profile({ chunk_max_files: 1 }) },
      );
      expect(out.findings[0]?.seen_in).toEqual({ count: 1, total: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("bounds ordinary spans by distinct eligible added lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "x\ny\n");
      const run = async (added_lines: number[], end_line: number) => {
        const one = {
          ...input,
          repo: "o/r",
          cwd: dir,
          hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines }],
        };
        const [chunk] = chunkReviewInput(one, new Map(), { maxFiles: 1, maxDiffLines: 100 });
        if (!chunk) throw new Error("missing chunk");
        const chunks = [chunk, { ...chunk, chunk: { ...chunk.chunk, id: `${chunk.chunk.id}-copy` } }];
        const result = await runConfiguredReviews(
          one,
          new Map(),
          new FakeRunner([
            json({ ...finding("correctness"), end_line }),
            json({ ...finding("correctness"), end_line }),
          ]),
          [{ source: "correctness", variant: "medium", model: "a", required: true }],
          undefined,
          { profile: profile(), exactChunks: chunks },
        );
        return result.findings[0]?.seen_in?.total;
      };

      expect(await run([1], 1_000_000_000)).toBe(1);
      expect(await run([1, 1, 2], 3)).toBe(1);
      expect(await run([1, 2], 2)).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("canonical dedupe can use caller supplied repo key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "x\n");
      const one = { ...input, repo: dir, cwd: dir };
      const out = await runConfiguredReviews(
        one,
        new Map(),
        new FakeRunner([json(finding("correctness")), json(finding("correctness"))]),
        [{ source: "correctness", variant: "medium", model: "a", required: true }],
        undefined,
        {
          profile: profile({ samples: { correctness: 2, guidelines: 1, security: 1 } }),
          repoKey: "owner/name",
        },
      );
      expect(out.findings).toHaveLength(1);
      expect(out.findings[0]?.fingerprint).toHaveLength(40);
      expect(out.findings[0]?.fingerprint).not.toContain(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("abort before warm-up settlement does not release remaining tasks", async () => {
    const controller = new AbortController();
    let started = 0;
    const runner: Runner = {
      name: "abort",
      async run(opts) {
        started += 1;
        return await new Promise<RunResult>((_resolve, reject) => {
          opts.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
        });
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const pending = runConfiguredReviews(
      {
        ...input,
        changed_files: ["a.ts", "b.ts", "c.ts"],
        hunks: [
          ...input.hunks,
          { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "c.ts", text: "@@ -1 +1 @@\n+z", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      },
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "a", required: true }],
      undefined,
      { profile: profile({ chunk_max_files: 1, max_parallel: 2 }), signal: controller.signal },
    );
    while (started < 1) await Promise.resolve();
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
    expect(started).toBe(2);
  });

  test("abort after a grouped sample retains completed partial evidence", async () => {
    const controller = new AbortController();
    const usage = { input: 7, cache_read: 2, cache_write: 0, output: 3, reasoning: 1, turns: 1 };
    let calls = 0;
    const runner: Runner = {
      name: "grouped-abort",
      async run() {
        calls += 1;
        if (calls > 1) throw new Error("queued sample ran");
        return { text: correctnessJson(json(finding("correctness"))), tokens_est: 11, steps: 4, usage };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", variant: "medium", model: "m", required: true }],
        undefined,
        {
          profile: profile({ samples: { correctness: 2, guidelines: 1, security: 1 }, max_parallel: 1 }),
          signal: controller.signal,
          onProgress: () => controller.abort(new Error("stop")),
        },
      );
    } catch (caught) {
      error = caught;
    }
    const partial = partialReview(error);
    expect(String(error)).toContain("stop");
    expect(calls).toBe(1);
    expect(partial).toMatchObject({
      tokens_est: 11,
      steps: 4,
      usage,
      findings: [{ source: "correctness" }],
      instances: [{ tokens_est: 11, usage, provenance: { attempts: [{ outcome: "success" }] } }],
      task_counts: { planned: 2, completed: 1, successful: 1, failed: 0 },
    });
  });

  test("abort retains earlier terminal task accounting and interrupted usage", async () => {
    const controller = new AbortController();
    const successUsage = { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const failureUsage = { input: 2, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const interruptedUsage = { input: 3, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    let started = 0;
    const runner: Runner = {
      name: "accounting-abort",
      async run(opts) {
        switch (++started) {
          case 1:
            return {
              text: correctnessJson("[]"),
              tokens_est: 1,
              steps: 1,
              usage: successUsage,
              usageComplete: true,
            };
          case 2:
            throw new RunFailure("runner failure", { usage: failureUsage, steps: 2 });
          default:
            return await new Promise<RunResult>((_resolve, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => reject(new RunFailure("cancelled", { usage: interruptedUsage, steps: 3 })),
                { once: true },
              );
            });
        }
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const pending = runConfiguredReviews(
      {
        ...input,
        changed_files: ["a.ts", "b.ts", "c.ts"],
        hunks: [
          ...input.hunks,
          { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "c.ts", text: "@@ -1 +1 @@\n+z", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      },
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "m", required: true }],
      undefined,
      { profile: profile({ chunk_max_files: 1, max_parallel: 1 }), signal: controller.signal },
    );
    while (started < 3) await Promise.resolve();
    controller.abort(new Error("stop"));
    let error: unknown;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    const partial = partialReview(error);
    expect(String(error)).toContain("stop");
    expect(partial?.task_counts).toEqual({ planned: 3, completed: 2, successful: 1, failed: 1 });
    expect(partial?.usage).toEqual({
      input: 6,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      reasoning: 0,
      turns: 3,
    });
    expect(partial?.instances?.map((instance) => instance.provenance?.attempts?.[0]?.outcome)).toEqual([
      "success",
      "error",
      "cancelled",
    ]);
  });

  test("aborted same-lane samples drain active cleanup before rejecting", async () => {
    const controller = new AbortController();
    let started = 0;
    let settled = false;
    let releaseCleanup: () => void = () => {};
    let cleanupStarted = false;
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const runner: Runner = {
      name: "same-lane-abort",
      async run(opts) {
        const task = ++started;
        if (task === 1)
          return {
            text: "[]",
            tokens_est: 0,
            steps: 0,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
          };
        return await new Promise<RunResult>((_resolve, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => {
              cleanupStarted = true;
              void cleanup.then(() => reject(opts.signal?.reason));
            },
            { once: true },
          );
        });
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const pending = runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "a", required: true }],
      undefined,
      {
        profile: profile({ samples: { correctness: 3, guidelines: 1, security: 1 }, max_parallel: 1 }),
        signal: controller.signal,
      },
    );
    while (started < 2) await Promise.resolve();
    void pending.catch(() => {
      settled = true;
    });
    controller.abort(new Error("stop"));
    await Promise.resolve();
    expect(cleanupStarted).toBe(true);
    expect(settled).toBe(false);
    expect(started).toBe(2);
    releaseCleanup();
    await expect(pending).rejects.toThrow("stop");
  });

  test("capture attribution preserves output and maps all canonical contributors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "x\n");
      const reviewInput = { ...input, cwd: dir, repo: "o/r" };
      const reviewers = [
        { source: "correctness" as const, variant: "medium" as const, model: "c", required: true },
        { source: "guidelines" as const, variant: "low" as const, model: "g" },
      ];
      const outputs = [
        json(finding("correctness")),
        json(finding("correctness")),
        json(finding("guidelines")),
      ];
      const options = {
        profile: profile({ samples: { correctness: 2, guidelines: 1, security: 1 }, max_parallel: 1 }),
      };
      const off = await runConfiguredReviews(
        reviewInput,
        rulesFor("a.ts"),
        new FakeRunner([...outputs]),
        reviewers,
        undefined,
        options,
      );
      const on = await runConfiguredReviews(
        reviewInput,
        rulesFor("a.ts"),
        new FakeRunner([...outputs]),
        reviewers,
        undefined,
        { ...options, captureAttribution: true },
      );
      expect(on.findings.map(({ id: _id, ...value }) => value)).toEqual(
        off.findings.map(({ id: _id, ...value }) => value),
      );
      expect([on.attempts, on.tokens_est, on.steps, on.failures, on.skipped]).toEqual([
        off.attempts,
        off.tokens_est,
        off.steps,
        off.failures,
        off.skipped,
      ]);
      expect(on.findings).toHaveLength(1);
      expect(on.findings[0]?.source).toBe("correctness");
      expect(on.findings[0]?.seen_in).toEqual({ count: 1, total: 2 });
      const attribution = on.attribution;
      if (!attribution || !on.findings[0]) throw new Error("missing attribution");
      expect(
        attribution.observations.map((item) => ({
          identity: item.identity,
          attempted: item.attempted,
          skipped: item.skipped,
          successful: item.successful,
        })),
      ).toEqual([
        {
          identity: {
            reviewer: "correctness",
            model: "c",
            variant: "medium",
            chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
            chunk_index: 0,
            sample_index: 0,
            task_index: 0,
            kind: "ordinary",
            task_id: "64eeaa27831a31db297ba4e99d0d36ac54b625d8f06f80b8fb4616f151cae13a",
            classification: "source",
            classification_mix: ["source"],
          },
          attempted: true,
          skipped: false,
          successful: true,
        },
        {
          identity: {
            reviewer: "correctness",
            model: "c",
            variant: "medium",
            chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
            chunk_index: 0,
            sample_index: 1,
            task_index: 1,
            kind: "ordinary",
            task_id: "d31e4cc7852e90c94bbc3c564e0d756ce3c601967266174eb65416767810c5ce",
            classification: "source",
            classification_mix: ["source"],
          },
          attempted: true,
          skipped: false,
          successful: true,
        },
        {
          identity: {
            reviewer: "guidelines",
            model: "g",
            variant: "low",
            chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
            chunk_index: 0,
            sample_index: 0,
            task_index: 2,
            kind: "ordinary",
            task_id: "f2a8e9e9db069b7f4482126e033fd3bc327b7d2d7b415a31cccc2da5face07b9",
            classification: "source",
            classification_mix: ["source"],
          },
          attempted: true,
          skipped: false,
          successful: true,
        },
      ]);
      expect(
        attribution.contributors[on.findings[0].id]?.map((item) => [
          item.raw_id,
          item.identity.reviewer,
          item.identity.sample_index,
        ]),
      ).toEqual(
        attribution.observations.flatMap((item) =>
          item.findings.map((finding) => [finding.id, item.identity.reviewer, item.identity.sample_index]),
        ),
      );
      expect(attribution.groups).toEqual([
        {
          reviewer: "correctness",
          model: "c",
          variant: "medium",
          chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
          chunk_index: 0,
          expected_samples: 2,
          terminal_samples: 2,
          completed_samples: 2,
          successful_samples: 2,
          complete: true,
          successful: true,
        },
        {
          reviewer: "guidelines",
          model: "g",
          variant: "low",
          chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
          chunk_index: 0,
          expected_samples: 1,
          terminal_samples: 1,
          completed_samples: 1,
          successful_samples: 1,
          complete: true,
          successful: true,
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("labels only complete verified second samples", () => {
    const label = (
      first: string[],
      second: string[],
      options: {
        kinds?: Record<string, "real" | "false" | "unsure">;
        successful?: boolean;
        oneSample?: boolean;
      } = {},
    ) => {
      const ids = [...new Set([...first, ...second])];
      const raw = (sample: number, id: string) => ({ id: `${sample}:${id}` }) as Finding;
      const observations = [
        {
          identity: { reviewer: "correctness", chunk_id: "chunk", sample_index: 0 },
          attempted: true,
          skipped: false,
          successful: options.successful ?? true,
          findings: first.map((id) => raw(0, id)),
        },
        ...(options.oneSample
          ? []
          : [
              {
                identity: { reviewer: "correctness", chunk_id: "chunk", sample_index: 1 },
                attempted: true,
                skipped: false,
                successful: options.successful ?? true,
                findings: second.map((id) => raw(1, id)),
              },
            ]),
      ];
      const contributors = Object.fromEntries(
        ids.map((id) => [
          id,
          observations.flatMap((observation) =>
            observation.findings
              .filter((finding) => finding.id.endsWith(`:${id}`))
              .map((finding) => ({ raw_id: finding.id, identity: observation.identity })),
          ),
        ]),
      );
      return secondSampleTeacherLabel(
        {
          observations,
          groups: [
            {
              reviewer: "correctness",
              chunk_id: "chunk",
              expected_samples: options.oneSample ? 1 : 2,
              complete: true,
              successful: options.successful ?? true,
            },
          ],
          contributors,
        } as never,
        ids.map((id) => ({ id, fingerprint: id }) as Finding),
        Object.fromEntries(
          ids.map((id) => [
            id,
            {
              kind: options.kinds?.[id] ?? "real",
              source: "runner",
              successful: true,
              cache_eligible: false,
            },
          ]),
        ),
        "chunk",
      );
    };
    expect(label(["a"], ["b"])).toBe("true");
    expect(label(["a"], ["a"])).toBe("false");
    expect(label(["a"], ["b"], { kinds: { b: "false" } })).toBeUndefined();
    expect(label(["a"], ["a"], { kinds: { a: "unsure" } })).toBeUndefined();
    expect(label(["a"], ["a"], { successful: false })).toBeUndefined();
    expect(label(["a"], [], { oneSample: true })).toBeUndefined();
    expect(
      secondSampleTeacherLabel(
        {
          observations: [],
          groups: [
            {
              reviewer: "correctness",
              chunk_id: "chunk",
              expected_samples: 2,
              complete: false,
              successful: false,
            },
          ],
          contributors: {},
        } as never,
        [],
        {},
        "chunk",
      ),
    ).toBeUndefined();
  });
  test("capture records terminal guideline skips and unsuccessful retries", async () => {
    const skipped = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([]),
      [{ source: "guidelines", variant: "low", model: "g" }],
      undefined,
      { profile: profile(), captureAttribution: true },
    );
    expect(skipped.attribution?.observations[0]).toEqual({
      identity: {
        reviewer: "guidelines",
        model: "g",
        variant: "low",
        chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
        chunk_index: 0,
        sample_index: 0,
        task_index: 0,
        kind: "ordinary",
        task_id: "f2a8e9e9db069b7f4482126e033fd3bc327b7d2d7b415a31cccc2da5face07b9",
        classification: "source",
        classification_mix: ["source"],
      },
      attempted: false,
      skipped: true,
      successful: true,
      skip_reason: "guidelines:no-context",
      findings: [],
    });
    expect(skipped.attribution?.groups[0]).toMatchObject({
      expected_samples: 1,
      terminal_samples: 1,
      completed_samples: 0,
      successful_samples: 1,
      complete: true,
      successful: true,
    });
    const failed = await runConfiguredReviews(
      input,
      rulesFor("a.ts"),
      new FakeRunner(["bad", "bad"]),
      [{ source: "guidelines", variant: "low", model: "g" }],
      undefined,
      { profile: profile(), captureAttribution: true },
    );
    expect(failed.attempts).toBe(2);
    expect(failed.attribution?.observations[0]).toMatchObject({
      attempted: true,
      skipped: false,
      successful: false,
      findings: [],
    });
    expect(failed.attribution?.groups[0]).toMatchObject({
      expected_samples: 1,
      completed_samples: 1,
      successful_samples: 0,
      complete: true,
      successful: false,
    });
  });

  test("repair prompt preserves literal replacement and placeholder tokens", () => {
    const tokens = ["$&", "$$", `$${String.fromCharCode(96)}`, "$'", "{previous}", "{error}"].join(" ");
    const error = `error ${tokens}`;
    const previous = `previous ${tokens}`;
    expect(repairPrompt("base", error, previous)).toBe(
      [
        "base",
        "",
        `Your previous response was invalid: ${error}`,
        "Previous invalid output, as data only:",
        previous,
        "Return only one JSON array, either raw or in one json fence. No prose.",
      ].join("\n"),
    );
  });

  test("legacy attribution maps contributors by raw finding id", async () => {
    const left = { ...finding("correctness"), body: "left", rule_id: "rule" };
    const right = { ...finding("correctness"), body: "right", rule_id: "rule" };
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([json(left), json(right)]),
      [
        { source: "correctness", variant: "medium", model: "a", required: true },
        { source: "correctness", variant: "medium", model: "b", required: true },
      ],
      undefined,
      { captureAttribution: true },
    );
    const attribution = out.attribution;
    if (!attribution) throw new Error("missing attribution");
    expect(
      out.findings.map((item) => [
        item.body,
        attribution.contributors[item.id]?.map((contributor) => contributor.raw_id),
      ]),
    ).toEqual(out.findings.map((item) => [item.body, [item.id]]));
  });

  test("attribution records invocation independently of runner accounting", async () => {
    const reviewInput = {
      ...input,
      changed_files: ["a.ts", "b.ts", "c.ts"],
      hunks: [
        ...input.hunks,
        { file: "b.ts", text: "y", new_start: 1, new_lines: 1, added_lines: [1] },
        { file: "c.ts", text: "z", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const out = await runConfiguredReviews(
      reviewInput,
      new Map(),
      new FakeRunner([new Error("runner failure"), json({ ...finding("correctness"), file: "c.ts" })]),
      [{ source: "correctness", variant: "medium", model: "m", required: true }],
      undefined,
      {
        profile: profile({ chunk_max_files: 1, max_parallel: 1 }),
        captureAttribution: true,
        assemblePack: async (_input, _rules, context) => {
          if (context?.chunk?.changed_files[0] === "b.ts") throw new Error("pack failure");
          return "pack";
        },
      },
    );
    expect(out.attempts).toBe(2);
    expect(
      out.attribution?.observations.map((item) => [item.identity, item.attempted, item.successful]),
    ).toEqual([
      [
        {
          reviewer: "correctness",
          model: "m",
          variant: "medium",
          chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
          chunk_index: 0,
          sample_index: 0,
          task_index: 0,
          kind: "ordinary",
          task_id: "ba96b2290061272ed730312a7812dc80b71db60b20b6d557d93534160e32babe",
          classification: "source",
          classification_mix: ["source"],
        },
        true,
        false,
      ],
      [
        {
          reviewer: "correctness",
          model: "m",
          variant: "medium",
          chunk_id: "c3b7600f0878068296b7a942a42bb327bd1ed6415f9fbbdcc335e46b2c8e2a6d",
          chunk_index: 1,
          sample_index: 0,
          task_index: 1,
          kind: "ordinary",
          task_id: "56b770065eb2a93dad38b3d17313675f07c78006fc567f5d1b8e8b8f329f6d95",
          classification: "source",
          classification_mix: ["source"],
        },
        false,
        false,
      ],
      [
        {
          reviewer: "correctness",
          model: "m",
          variant: "medium",
          chunk_id: "a6e02b10da26e2428d62915663daa9e232f51e466217e3154362c26788167f83",
          chunk_index: 2,
          sample_index: 0,
          task_index: 2,
          kind: "ordinary",
          task_id: "414304c43a4d41a7805e2a74f25adbb1d370688160cc45a90bd3dfc0c2fa4904",
          classification: "source",
          classification_mix: ["source"],
        },
        true,
        true,
      ],
    ]);
    expect(out.attribution?.groups).toEqual([
      {
        reviewer: "correctness",
        model: "m",
        variant: "medium",
        chunk_id: "5f42fd88160212560d455fd31d0b2d8ef62e2b41a510dd777049bd1442d72635",
        chunk_index: 0,
        expected_samples: 1,
        terminal_samples: 1,
        completed_samples: 1,
        successful_samples: 0,
        complete: true,
        successful: false,
      },
      {
        reviewer: "correctness",
        model: "m",
        variant: "medium",
        chunk_id: "c3b7600f0878068296b7a942a42bb327bd1ed6415f9fbbdcc335e46b2c8e2a6d",
        chunk_index: 1,
        expected_samples: 1,
        terminal_samples: 1,
        completed_samples: 1,
        successful_samples: 0,
        complete: true,
        successful: false,
      },
      {
        reviewer: "correctness",
        model: "m",
        variant: "medium",
        chunk_id: "a6e02b10da26e2428d62915663daa9e232f51e466217e3154362c26788167f83",
        chunk_index: 2,
        expected_samples: 1,
        terminal_samples: 1,
        completed_samples: 1,
        successful_samples: 1,
        complete: true,
        successful: true,
      },
    ]);
  });

  test("selector skips cache-reused tasks without synthetic attribution", async () => {
    const runner = new FakeRunner([json(finding("correctness"))]);
    const out = await runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "c", required: true }],
      undefined,
      { profile: profile(), captureAttribution: true, selectTask: () => "reuse" },
    );
    expect(runner.calls).toHaveLength(0);
    expect(out.attribution?.observations).toEqual([]);
    expect(out.attribution?.groups[0]).toMatchObject({ complete: false, successful: false });
    expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 0 });
    expect(out.complete).toBe(true);
  });

  test("policy-skipped task is terminal without a runner success", async () => {
    const runner = new FakeRunner([json(finding("guidelines"))]);
    const out = await runConfiguredReviews(input, new Map(), runner, [
      { source: "guidelines", variant: "low", model: "g", required: true },
    ]);
    expect(runner.calls).toHaveLength(0);
    expect(out.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 0 });
    expect(out.complete).toBe(true);
  });

  test("documentation claims reach guidelines and preserve docs/config routing eligibility", async () => {
    const claim = {
      id: "docs:claim",
      base_sha: "b",
      path: "README.md",
      start: 1,
      end: 1,
      text: "a.ts must return a value.",
    };
    const documentation = {
      selector_version: "docs-drift-v1" as const,
      base_sha: "b",
      claims: [claim],
      omissions: { documents: 0, sections: 0, source_bytes: 0 },
      digest: "digest",
      block: "## Repository documentation claims (non-authoritative evidence)",
    };
    const chunk = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 })[0];
    if (!chunk) throw new Error("missing chunk");
    const documentationByChunk = new Map([
      [
        chunk.chunk.id,
        { ownedAddedByFile: new Map([["a.ts", [{ start: 1, end: 1 }]]]), projection: documentation },
      ],
    ]);
    const docsFinding = {
      ...finding("guidelines"),
      rule_id: claim.id,
      body: 'Claim: "a.ts must return a value."\nimplementation returns undefined',
      suggestion: "return value",
    };
    const runner = new FakeRunner([correctnessJson("[]"), json(docsFinding)]);
    const out = await runConfiguredReviews(
      input,
      new Map(),
      runner,
      [
        { source: "correctness", variant: "medium", model: "c", required: true },
        { source: "guidelines", variant: "low", model: "g" },
      ],
      {},
      { documentationByChunk },
    );
    expect(runner.calls).toHaveLength(2);
    expect(
      runner.calls.find((call) => call.prompt.includes("Role instructions: guidelines"))?.prompt,
    ).toContain(documentation.block);
    expect(
      runner.calls.find((call) => call.prompt.includes("Role instructions: correctness"))?.prompt,
    ).not.toContain(documentation.block);
    expect(out.findings).toMatchObject([
      { rule_id: claim.id, severity: "medium", body: expect.stringContaining("Documentation claim:") },
    ]);
    expect(out.findings[0]?.suggestion).toBeUndefined();

    for (const classification of ["docs", "config"] as const) {
      for (const reviewTests of ["cheap", "skip"] as const) {
        for (const contextKind of [
          "none",
          "unmatched-learning",
          "rule",
          "learning",
          "documentation",
        ] as const) {
          const file = classification === "docs" ? "README.md" : "settings.toml";
          const reviewInput = {
            ...input,
            changed_files: [file],
            hunks: input.hunks.map((hunk) => ({ ...hunk, file })),
          };
          const rules = contextKind === "rule" ? rulesFor(file) : new Map<string, MatchedRule[]>();
          const [base] = chunkReviewInput(reviewInput, rules, { maxFiles: 12, maxDiffLines: 800 });
          if (!base) throw new Error("missing docs/config chunk");
          const exactChunk = {
            ...base,
            chunk: { ...base.chunk, classification, classification_mix: [classification] },
          };
          const docs =
            contextKind === "documentation"
              ? new Map([
                  [
                    base.chunk.id,
                    {
                      ownedAddedByFile: new Map([[file, [{ start: 1, end: 1 }]]]),
                      projection: documentation,
                    },
                  ],
                ])
              : undefined;
          const hasContext = contextKind !== "none" && contextKind !== "unmatched-learning";
          const runner = new FakeRunner([]);
          const result = await runConfiguredReviewsRaw(
            reviewInput,
            rules,
            runner,
            [
              { source: "correctness", variant: "medium", model: "c", required: true },
              { source: "guidelines", variant: "low", model: "g" },
            ],
            {
              learnings:
                contextKind === "learning"
                  ? [learning(file)]
                  : contextKind === "unmatched-learning"
                    ? [learning("other/**")]
                    : [],
            },
            {
              exactChunks: [exactChunk],
              routing: { reviewTests, correctnessTestsModel: "cheap-c" },
              ...(docs ? { documentationByChunk: docs } : {}),
              captureAttribution: true,
            },
          );
          expect(result.complete).toBe(true);
          expect(
            result.attribution?.observations.map((item) => [
              item.identity.reviewer,
              item.attempted,
              item.skipped,
              item.skip_reason,
            ]),
          ).toEqual([
            ["correctness", false, true, "policy:docs-config"],
            ["guidelines", hasContext, !hasContext, hasContext ? undefined : "guidelines:no-context"],
          ]);
          expect(runner.calls).toHaveLength(hasContext ? 1 : 0);
          if (hasContext) {
            expect(runner.calls[0]?.prompt).toContain("Role instructions: guidelines");
            if (docs) expect(runner.calls[0]?.prompt).toContain(documentation.block);
          }
        }
      }
    }
  });

  test("isolates custom review execution from documentation projections", async () => {
    const claim = {
      id: "docs:claim",
      base_sha: "b",
      path: "README.md",
      start: 1,
      end: 1,
      text: "a.ts must return a value.",
    };
    const documentation = {
      selector_version: "docs-drift-v1" as const,
      base_sha: "b",
      claims: [claim],
      omissions: { documents: 0, sections: 0, source_bytes: 0 },
      digest: "digest",
      block: "## Repository documentation claims (non-authoritative evidence)",
    };
    const chunks = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 });
    const chunk = chunks[0];
    if (!chunk) throw new Error("missing chunk");
    const documentationByChunk = new Map([
      [
        chunk.chunk.id,
        { ownedAddedByFile: new Map([["a.ts", [{ start: 1, end: 1 }]]]), projection: documentation },
      ],
    ]);
    const agent = customAgent("custom", ["a.ts"], "custom instructions");
    const customAgents = {
      agents: [agent],
      reviewer: { source: "guidelines" as const, model: "g", variant: "low" as const },
    };
    const reviewers = [{ source: "guidelines" as const, variant: "low" as const, model: "g" }];
    const plan = planReviewTaskRouting({
      chunks,
      reviewers,
      rules: new Map(),
      documentationByChunk,
      customAgents,
      ...standardRouting,
    });
    const withoutDocumentation = planReviewTaskRouting({
      chunks,
      reviewers,
      rules: new Map(),
      customAgents,
      ...standardRouting,
    });
    const builtIn = plan.runnable.find((task) => !task.custom_agent_identity);
    const custom = plan.runnable.find((task) => task.custom_agent_identity === agent.identity);
    const customWithoutDocumentation = withoutDocumentation.runnable.find(
      (task) => task.custom_agent_identity === agent.identity,
    );
    if (!builtIn || !custom || !customWithoutDocumentation) throw new Error("missing planned task");
    expect(builtIn.task_id).not.toBe(
      withoutDocumentation.runnable.find((task) => !task.custom_agent_identity)?.task_id,
    );
    expect(custom.task_id).toBe(customWithoutDocumentation.task_id);
    expect(custom.task_id).not.toBe(builtIn.task_id);
    expect(custom.sample_index).toBe(0);
    const customFinding = json({ ...finding("guidelines"), rule_id: "docs:foreign" });
    const runner = new FakeRunner([customFinding, customFinding]);
    const out = await runConfiguredReviewsRaw(
      input,
      new Map(),
      runner,
      reviewers,
      {},
      {
        exactChunks: chunks,
        routingPlan: plan,
        routing: standardRouting,
        documentationByChunk,
        customAgents,
        captureAttribution: true,
      },
    );
    const builtInCall = runner.calls.find((call) => !call.prompt.includes("custom instructions"));
    const customCall = runner.calls.find((call) => call.prompt.includes("custom instructions"));
    expect(builtInCall?.prompt).toContain(documentation.block);
    expect(customCall).toMatchObject({ agent: "reviewer", model: "g" });
    expect(customCall?.prompt).toContain("custom instructions");
    expect(customCall?.prompt).not.toContain(documentation.block);
    expect(customCall?.prompt).not.toContain(claim.text);
    expect(out.findings.find((entry) => entry.custom_agent_name === "custom")).toMatchObject({
      rule_id: "docs:foreign",
      custom_agent_name: "custom",
    });
    const observations = out.attribution?.observations ?? [];
    expect(observations.map((observation) => observation.identity.task_id)).toEqual(
      plan.runnable.map((task) => task.task_id),
    );
    expect(
      observations.find((observation) => observation.identity.custom_agent_identity)?.identity,
    ).toMatchObject({
      custom_agent_identity: agent.identity,
      sample_index: 0,
      reviewer: "guidelines",
    });
  });

  test("keeps custom-agent lanes distinct in canonical attribution", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "x\n");
      const reviewInput = {
        ...input,
        cwd: dir,
        repo: "o/r",
        hunks: [{ file: "a.ts", text: "@@ -0,0 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
      };
      const chunks = chunkReviewInput(reviewInput, rulesFor("a.ts"), { maxFiles: 12, maxDiffLines: 800 });
      const customAgents = {
        agents: [customAgent("a", ["a.ts"]), customAgent("b", ["a.ts"])],
        reviewer: { source: "guidelines" as const, model: "g", variant: "low" as const },
      };
      const reviewers = [{ source: "guidelines" as const, model: "g", variant: "low" as const }];
      const run = async (
        exactChunks: ReturnType<typeof chunkReviewInput>,
        agents: typeof customAgents | undefined,
      ) => {
        const plan = planReviewTaskRouting({
          chunks: exactChunks,
          reviewers,
          rules: rulesFor("a.ts"),
          ...(agents ? { customAgents: agents } : {}),
          ...standardRouting,
        });
        const out = await runConfiguredReviewsRaw(
          reviewInput,
          rulesFor("a.ts"),
          new FakeRunner([
            json(finding("guidelines")),
            json(finding("guidelines")),
            json(finding("guidelines")),
          ]),
          reviewers,
          undefined,
          {
            profile: profile(),
            exactChunks,
            routingPlan: plan,
            routing: standardRouting,
            ...(agents ? { customAgents: agents } : {}),
            captureAttribution: true,
          },
        );
        return { out, plan };
      };
      const { out, plan } = await run(chunks, customAgents);
      expect(out.findings).toHaveLength(3);
      expect(new Set(out.findings.map((finding) => finding.fingerprint)).size).toBe(1);
      expect(out.findings.map((finding) => finding.seen_in)).toEqual([
        { count: 1, total: 1 },
        { count: 1, total: 1 },
        { count: 1, total: 1 },
      ]);
      const attribution = out.attribution;
      if (!attribution) throw new Error("missing attribution");
      expect(attribution.observations.map((item) => item.identity.task_id)).toEqual(
        plan.runnable.map((task) => task.task_id),
      );
      expect(attribution.groups.map((group) => group.custom_agent_identity ?? "built-in").sort()).toEqual([
        "built-in",
        "custom-agent:a",
        "custom-agent:b",
      ]);
      expect(out.findings.map((finding) => attribution.contributors[finding.id]?.length).sort()).toEqual([
        1, 1, 1,
      ]);
      expect(out.findings.map((finding) => finding.custom_agent_name ?? "built-in").sort()).toEqual([
        "a",
        "b",
        "built-in",
      ]);
      const contributorLanes = out.findings.map(
        (finding) => attribution.contributors[finding.id]?.[0]?.identity.custom_agent_identity ?? "built-in",
      );
      expect(contributorLanes.sort()).toEqual(["built-in", "custom-agent:a", "custom-agent:b"]);

      const [chunk] = chunks;
      if (!chunk) throw new Error("missing chunk");
      const body = {
        ...chunk,
        work: {
          kind: "body" as const,
          semantic_id: "body",
          file: "a.ts",
          file_end: 1,
          declarations: [],
          ranges: [{ start: 1, end: 1 }],
          owned_added: [{ start: 1, end: 1 }],
          header: { file: "a.ts", start: 1, end: 1, text: "x" },
        },
      };
      expect((await run([body], customAgents)).out.findings.map((finding) => finding.seen_in)).toEqual([
        { count: 1, total: 1 },
        { count: 1, total: 1 },
        { count: 1, total: 1 },
      ]);
      expect((await run(chunks, undefined)).out.findings[0]?.seen_in).toEqual({ count: 1, total: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("guidelines prompt excludes absence, future docs, and unchanged behavior", async () => {
    const prompt = await readFile(new URL("../prompts/guidelines.md", import.meta.url), "utf8");
    expect(prompt).toContain("introduced, observable contradiction on owned changed implementation");
    expect(prompt).toContain("missing implementation/absence, aspirational/planned/future documentation");
    expect(prompt).toContain("unchanged preexisting behavior");
    expect(prompt).toContain("Explicit higher-authority rules and conventions win");
  });

  test("documentation gate rejects invalid and foreign claims", async () => {
    const claim = { id: "docs:claim", base_sha: "b", path: "README.md", start: 1, end: 1, text: "claim" };
    const documentation = {
      selector_version: "docs-drift-v1" as const,
      base_sha: "b",
      claims: [claim],
      omissions: { documents: 0, sections: 0, source_bytes: 0 },
      digest: "digest",
      block: "claims",
    };
    const chunk = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 })[0];
    if (!chunk) throw new Error("missing chunk");
    const documentationByChunk = new Map([
      [
        chunk.chunk.id,
        { ownedAddedByFile: new Map([["a.ts", [{ start: 1, end: 1 }]]]), projection: documentation },
      ],
    ]);
    const base = { ...finding("guidelines"), body: 'Claim: "missing"\nconflict' };
    const runner = new FakeRunner([
      JSON.stringify([
        { ...base, rule_id: "docs:foreign" },
        { ...base, rule_id: claim.id },
      ]),
    ]);
    const out = await runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "guidelines", variant: "low", model: "g" }],
      {},
      { documentationByChunk },
    );
    expect(runner.calls).toHaveLength(1);
    expect(out.findings).toEqual([]);
  });

  test("planner preserves required-first order and guideline skips", () => {
    const chunks = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 });
    const plan = planReviewTasks(
      chunks,
      [
        { source: "guidelines", variant: "low", model: "g" },
        { source: "security", variant: "medium", model: "s", required: true },
      ],
      new Map(),
      undefined,
      profile(),
      standardRouting,
    );
    expect(plan.tasks.map((task) => task.reviewer)).toEqual(["security", "guidelines"]);
    expect(plan.runnable.map((task) => task.reviewer)).toEqual(["security"]);
    expect(plan.skippedTaskIds).toEqual([1]);
  });

  test("routing planner applies the settled classification matrix", () => {
    const reviewers = [
      { source: "correctness" as const, variant: "medium" as const, model: "normal-c", required: true },
      { source: "guidelines" as const, variant: "low" as const, model: "normal-g" },
      { source: "security" as const, variant: "medium" as const, model: "normal-s" },
    ];
    const cases = [
      [
        "source",
        ["source"],
        "full",
        ["correctness", "guidelines", "security"],
        ["normal-c", "normal-g", "normal-s"],
      ],
      [
        "source",
        ["source"],
        "cheap",
        ["correctness", "guidelines", "security"],
        ["normal-c", "normal-g", "normal-s"],
      ],
      [
        "source",
        ["source"],
        "skip",
        ["correctness", "guidelines", "security"],
        ["normal-c", "normal-g", "normal-s"],
      ],
      [
        "test",
        ["test"],
        "full",
        ["correctness", "guidelines", "security"],
        ["normal-c", "normal-g", "normal-s"],
      ],
      [
        "test",
        ["test"],
        "cheap",
        ["correctness", "guidelines", "security"],
        ["cheap-c", "normal-g", "normal-s"],
      ],
      ["test", ["test"], "skip", ["guidelines"], ["normal-g"]],
      [
        "docs",
        ["docs"],
        "full",
        ["correctness", "guidelines", "security"],
        ["normal-c", "normal-g", "normal-s"],
      ],
      ["docs", ["docs"], "cheap", ["guidelines"], ["normal-g"]],
      ["docs", ["docs"], "skip", ["guidelines"], ["normal-g"]],
      [
        "config",
        ["config"],
        "full",
        ["correctness", "guidelines", "security"],
        ["normal-c", "normal-g", "normal-s"],
      ],
      ["config", ["config"], "cheap", ["guidelines"], ["normal-g"]],
      ["config", ["config"], "skip", ["guidelines"], ["normal-g"]],
      [
        "mixed",
        ["test", "docs"],
        "skip",
        ["correctness", "guidelines", "security"],
        ["normal-c", "normal-g", "normal-s"],
      ],
    ] as const;
    for (const [classification, mix, reviewTests, expectedReviewers, expectedModels] of cases) {
      const plan = planReviewTaskRouting({
        chunks: routingChunks(classification, mix),
        reviewers,
        rules: rulesFor("a.ts"),
        profile: profile(),
        reviewTests,
        correctnessTestsModel: "cheap-c",
      });
      expect(plan.tasks).toHaveLength(plan.runnable.length + plan.skipped.length);
      expect(plan.runnableRuns).toBe(plan.runnable.length);
      expect(plan.runnable.map((task) => task.reviewer)).toEqual([...expectedReviewers]);
      expect(plan.runnable.map((task) => task.model)).toEqual([...expectedModels]);
      expect(plan.tasks.map((task) => task.classification_mix)).toEqual(plan.tasks.map(() => [...mix]));
    }
  });

  test("routing APIs share task identities, models, and denominators", async () => {
    const chunks = routingChunks("test", ["test"]);
    const reviewers = [
      { source: "correctness" as const, variant: "medium" as const, model: "normal-c", required: true },
      { source: "guidelines" as const, variant: "low" as const, model: "normal-g" },
      { source: "security" as const, variant: "medium" as const, model: "normal-s" },
    ];
    const activeProfile = profile({ samples: { correctness: 2, guidelines: 2, security: 2 } });
    for (const reviewTests of ["full", "cheap", "skip"] as const) {
      const routing = { reviewTests, correctnessTestsModel: "cheap-c" };
      const authoritative = planReviewTaskRouting({
        chunks,
        reviewers,
        rules: rulesFor("a.ts"),
        profile: activeProfile,
        ...routing,
      });
      const projected = planReviewTasks(
        chunks,
        reviewers,
        rulesFor("a.ts"),
        undefined,
        activeProfile,
        routing,
      );
      const plan = planReviewRuns(input, rulesFor("a.ts"), reviewers, undefined, {
        exactChunks: chunks,
        profile: activeProfile,
        routing,
      });
      const runner = new FakeRunner(Array.from({ length: authoritative.runnableRuns }, () => "[]"));
      const result = await runConfiguredReviewsRaw(input, rulesFor("a.ts"), runner, reviewers, undefined, {
        exactChunks: chunks,
        profile: activeProfile,
        routing,
      });
      expect(projected.tasks).toEqual(
        authoritative.tasks.map(({ runnable: _runnable, skip_reason: _skipReason, ...task }) => task),
      );
      expect(projected.runnable).toEqual(
        authoritative.runnable.map(({ runnable: _runnable, skip_reason: _skipReason, ...task }) => task),
      );
      expect(plan.reviewRuns).toBe(authoritative.runnableRuns);
      expect(result.skipped ?? {}).toEqual(authoritative.skippedByReviewer);
      expect(runner.calls.map((call) => call.model).sort()).toEqual(
        authoritative.runnable.map((task) => task.model).sort(),
      );
    }
  });

  test("routing planner preserves configured subsets, context, and sample denominators", () => {
    const chunks = routingChunks("test", ["test"]);
    for (const reviewers of [
      [{ source: "correctness" as const, variant: "medium" as const, model: "normal-c" }],
      [{ source: "guidelines" as const, variant: "low" as const, model: "normal-g" }],
      [{ source: "security" as const, variant: "medium" as const, model: "normal-s" }],
      [
        { source: "correctness" as const, variant: "medium" as const, model: "normal-c" },
        { source: "security" as const, variant: "medium" as const, model: "normal-s" },
      ],
    ]) {
      const plan = planReviewTaskRouting({
        chunks,
        reviewers,
        rules: rulesFor("a.ts"),
        reviewTests: "cheap",
        correctnessTestsModel: "cheap-c",
      });
      expect(new Set(plan.tasks.map((task) => task.reviewer))).toEqual(
        new Set(reviewers.map((reviewer) => reviewer.source)),
      );
    }
    const sampled = planReviewTaskRouting({
      chunks,
      reviewers: [{ source: "correctness", variant: "medium", model: "normal-c" }],
      rules: new Map(),
      profile: profile({ samples: { correctness: 2, guidelines: 1, security: 1 } }),
      reviewTests: "cheap",
      correctnessTestsModel: "cheap-c",
    });
    expect(sampled.runnable.map((task) => [task.model, task.sample_index])).toEqual([
      ["cheap-c", 0],
      ["cheap-c", 1],
    ]);
    expect(sampled.logicalRuns).toBe(2);
    const plan = planReviewTaskRouting({
      chunks,
      reviewers: [
        { source: "correctness", variant: "medium", model: "normal-c", required: true },
        { source: "guidelines", variant: "low", model: "normal-g" },
        { source: "security", variant: "medium", model: "normal-s" },
      ],
      rules: new Map(),
      profile: profile({ samples: { correctness: 2, guidelines: 3, security: 2 } }),
      reviewTests: "skip",
      correctnessTestsModel: "cheap-c",
    });
    expect(plan.runnable).toEqual([]);
    expect(plan.skipped.map((task) => [task.reviewer, task.sample_index, task.skip_reason])).toEqual([
      ["correctness", 0, "policy:test"],
      ["guidelines", 0, "guidelines:no-context"],
      ["security", 0, "policy:test"],
    ]);
    expect(plan.logicalRuns).toBe(3);
    expect(plan.skippedByReviewer).toEqual({ correctness: 1, guidelines: 1, security: 1 });
  });

  test("singleSampleCorrectness reduces only implicit standard source tasks", () => {
    const correctness = { source: "correctness" as const, variant: "medium" as const, model: "c" };
    const plan = (
      chunks: ReturnType<typeof routingChunks>,
      profileOverride = profile({ name: "standard" }),
      singleSampleCorrectness = false,
      reviewers: Parameters<typeof planReviewTaskRouting>[0]["reviewers"] = [correctness],
    ) =>
      planReviewTaskRouting({
        chunks,
        reviewers,
        rules: rulesFor("a.ts"),
        profile: profileOverride,
        ...standardRouting,
        singleSampleCorrectness,
      });
    const sourceChunks = routingChunks("source", ["source"]);
    const small = plan(sourceChunks);
    expect(small.runnable.map((task) => task.sample_index)).toEqual([0, 1]);
    expect(small.logicalRuns).toBe(2);
    expect(small.tasks).toHaveLength(2);
    for (const [classification, mix] of [
      ["test", ["test"]],
      ["docs", ["docs"]],
      ["config", ["config"]],
      ["unknown", ["unknown"]],
    ] as const) {
      const chunks = routingChunks(
        classification as unknown as FileClassification,
        mix as unknown as FileClassification[],
      );
      expect(plan(chunks, profile({ name: "standard" }), true).tasks).toEqual(plan(chunks).tasks);
    }
    const reviewers = [
      correctness,
      { source: "guidelines" as const, variant: "medium" as const, model: "g" },
      { source: "security" as const, variant: "medium" as const, model: "s" },
    ];
    const standard = profile({ name: "standard" });
    const nonCorrectness = (singleSampleCorrectness: boolean) =>
      plan(sourceChunks, standard, singleSampleCorrectness, reviewers)
        .tasks.filter((task) => task.reviewer !== "correctness")
        .map(({ task_index: _taskIndex, ...task }) => task);
    expect(nonCorrectness(true)).toEqual(nonCorrectness(false));
    const [source] = sourceChunks;
    if (!source) throw new Error("missing source chunk");
    const file = {
      ...source,
      work: {
        kind: "file-level" as const,
        semantic_id: "file",
        file: "a.ts",
        file_end: 1,
        exports: [],
        callers: { status: "unavailable" as const, callers: [] as [] },
      },
    };
    expect(plan([file], standard, true).runnable).toHaveLength(1);
    const ordinary = { ...source, work: { kind: "ordinary" as const, semantic_id: "ordinary" } };
    const { work: _work, ...missingWork } = ordinary;
    expect(plan([ordinary], standard, true).runnable).toHaveLength(1);
    expect(plan([missingWork], standard, true).runnable).toHaveLength(1);
    expect(plan([missingWork], standard, false).runnable).toHaveLength(2);
    const body = {
      ...source,
      work: {
        kind: "body" as const,
        semantic_id: "body",
        file: "a.ts",
        file_end: 1,
        declarations: [],
        ranges: [{ start: 1, end: 1 }],
        owned_added: [{ start: 1, end: 1 }],
        header: { file: "a.ts", start: 1, end: 1, text: "a" },
      },
    };
    expect(plan([body], standard, true).runnable).toHaveLength(2);
    expect(plan([body], standard, false).runnable).toHaveLength(2);
    expect(
      plan(
        sourceChunks,
        profile({
          name: "standard",
          samples_explicit: true,
          samples: { correctness: 3, guidelines: 1, security: 1 },
        }),
        true,
      ).runnable,
    ).toHaveLength(3);
    expect(
      plan(
        sourceChunks,
        profile({ name: "deep", samples: { correctness: 3, guidelines: 1, security: 1 } }),
        true,
      ).runnable,
    ).toHaveLength(3);
    const large = plan(sourceChunks, standard, true);
    expect(large.runnable.map((task) => task.sample_index)).toEqual([0]);
    expect(large.logicalRuns).toBe(1);
    expect(large.tasks).toHaveLength(1);
    expect(large.tasks[0]).toMatchObject({
      sample_index: 0,
      task_index: 0,
      task_id: small.tasks[0]?.task_id,
    });
  });

  test("mixed source chunks share source sampling and second-sample candidacy", async () => {
    const chunks = routingChunks("mixed", ["source", "test"]);
    const options = {
      chunks,
      reviewers: [{ source: "correctness" as const, model: "c", variant: "medium" as const }],
      rules: new Map(),
      profile: profile({ name: "standard" }),
      ...standardRouting,
    };
    const small = planReviewTaskRouting(options);
    expect(small.runnable.map((task) => task.sample_index)).toEqual([0, 1]);
    expect(small.logicalRuns).toBe(2);
    expect(small.runnableRuns).toBe(2);
    expect(planReviewTaskRouting({ ...options, singleSampleCorrectness: true }).runnableRuns).toBe(1);
    const decisions = await prefetchSecondSampleDecisions(
      { ask: async () => ({ mode: "active" as const, answer: { p_true: 0.1 }, rowId: "mixed" }) },
      options,
    );
    expect(decisions.size).toBe(1);
    expect(
      planReviewTaskRouting({
        ...options,
        secondSampleDecisions: decisions,
        secondSampleThreshold: 0.3,
      }).runnableRuns,
    ).toBe(1);
  });

  test("routes second samples by explicit precedence and risk", () => {
    const correctness = { source: "correctness" as const, variant: "medium" as const, model: "c" };
    const [source] = routingChunks("source", ["source"]);
    if (!source) throw new Error("missing source chunk");
    const plan = (overrides: Partial<Parameters<typeof planReviewTaskRouting>[0]> = {}) =>
      planReviewTaskRouting({
        chunks: [source],
        reviewers: [correctness],
        rules: rulesFor("a.ts"),
        profile: profile({ name: "standard" }),
        ...standardRouting,
        ...overrides,
      });
    const count = (overrides?: Partial<Parameters<typeof planReviewTaskRouting>[0]>) =>
      plan(overrides).runnable.length;

    expect(
      count({
        chunks: [
          {
            ...source,
            work: {
              kind: "file-level",
              semantic_id: "file",
              file: "a.ts",
              file_end: 1,
              exports: [],
              callers: { status: "unavailable", callers: [] },
            },
          },
        ],
        profile: profile({
          name: "standard",
          samples_explicit: true,
          samples: { correctness: 3, guidelines: 1, security: 1 },
        }),
        singleSampleCorrectness: true,
        secondSample: "risk",
        risk: { status: "partial", entries: [], summary: "partial" },
      }),
    ).toBe(1);
    expect(
      count({
        profile: profile({
          name: "standard",
          samples_explicit: true,
          samples: { correctness: 3, guidelines: 1, security: 1 },
        }),
        singleSampleCorrectness: true,
        secondSample: "risk",
        risk: { status: "partial", entries: [], summary: "partial" },
      }),
    ).toBe(3);
    const light = { ...source, chunk: { ...source.chunk, gate_treatment: "light" as const } };
    expect(
      count({
        chunks: [light],
        profile: profile({
          name: "standard",
          samples_explicit: true,
          samples: { correctness: 3, guidelines: 1, security: 1 },
        }),
        singleSampleCorrectness: true,
      }),
    ).toBe(3);
    expect(
      count({
        chunks: [light],
        reviewers: [{ source: "guidelines", variant: "medium", model: "g" }],
        profile: profile({
          name: "standard",
          samples_explicit: true,
          samples: { correctness: 1, guidelines: 2, security: 1 },
        }),
      }),
    ).toBe(2);
    expect(
      count({ profile: profile({ name: "deep", samples: { correctness: 3, guidelines: 1, security: 1 } }) }),
    ).toBe(3);
    expect(count({ singleSampleCorrectness: true })).toBe(1);
    expect(
      count({ secondSample: "risk", risk: { status: "partial", entries: [], summary: "partial" } }),
    ).toBe(2);
    expect(count({ secondSample: "risk" })).toBe(2);
    expect(
      count({
        secondSample: "risk",
        risk: {
          status: "ok",
          entries: [{ file: "a.ts", symbol: "a", fan_in: 0, flows: [], has_test: "yes", priority: "medium" }],
          summary: "ok",
        },
      }),
    ).toBe(2);
    expect(
      count({
        secondSample: "risk",
        risk: { status: "ok", entries: [], summary: "ok" },
        securityPaths: new Set(["a.ts"]),
      }),
    ).toBe(2);
    expect(
      count({
        secondSample: "risk",
        risk: {
          status: "ok",
          entries: [{ file: "a.ts", symbol: "a", fan_in: 0, flows: [], has_test: "yes", priority: "low" }],
          summary: "ok",
        },
      }),
    ).toBe(1);
    expect(count({ risk: { status: "ok", entries: [], summary: "ok" } })).toBe(2);
    const key = secondSampleDecisionKey(source);
    const decision = (p_true: number | null, mode: "active" | "shadow" = "active") =>
      new Map([[key, { answer: p_true === null ? null : { p_true }, mode, rowId: "row" }]]);
    for (const status of ["unavailable", "partial"] as const)
      for (const [p_true, expectedRuns] of [
        [0.1, 1],
        [0.9, 2],
        [null, 2],
      ] as const) {
        const routed = plan({
          risk: { status, entries: [], summary: status },
          secondSampleDecisions: decision(p_true),
          secondSampleThreshold: 0.3,
        });
        expect(routed).toMatchObject({
          logicalRuns: expectedRuns,
          runnableRuns: expectedRuns,
        });
        expect(routed.runnable).toHaveLength(expectedRuns);
      }
    expect(
      count({
        risk: { status: "partial", entries: [], summary: "partial" },
        secondSampleDecisions: decision(0.1, "shadow"),
        secondSampleThreshold: 0.3,
      }),
    ).toBe(2);
    const lowRisk = {
      status: "ok" as const,
      entries: [
        {
          file: "a.ts",
          symbol: "a",
          fan_in: 0,
          flows: [],
          has_test: "yes" as const,
          priority: "low" as const,
        },
      ],
      summary: "ok",
    };
    expect(
      count({
        secondSample: "risk",
        risk: lowRisk,
        secondSampleDecisions: decision(0.9),
        secondSampleThreshold: 0.3,
      }),
    ).toBe(2);
    expect(
      count({
        secondSample: "risk",
        risk: lowRisk,
        secondSampleDecisions: decision(0.1),
        secondSampleThreshold: 0.3,
      }),
    ).toBe(1);
  });

  test("marks only active eligible second-sample decisions used", () => {
    const correctness = { source: "correctness" as const, variant: "medium" as const, model: "c" };
    const [source] = routingChunks("source", ["source"]);
    if (!source) throw new Error("missing source chunk");
    const key = secondSampleDecisionKey(source);
    const lowRisk = {
      status: "ok" as const,
      entries: [
        {
          file: "a.ts",
          symbol: "a",
          fan_in: 0,
          flows: [],
          has_test: "yes" as const,
          priority: "low" as const,
        },
      ],
      summary: "ok",
    };
    const route = (p_true: number, mode: "active" | "shadow", overrides = {}) => {
      const used: string[] = [];
      const result = planReviewTaskRouting({
        chunks: [source],
        reviewers: [correctness],
        rules: rulesFor("a.ts"),
        profile: profile({ name: "standard" }),
        ...standardRouting,
        secondSample: "risk",
        risk: lowRisk,
        secondSampleDecisions: new Map([[key, { answer: { p_true }, mode, rowId: "row" }]]),
        secondSampleThreshold: 0.3,
        onSecondSampleUsed: (rowId) => {
          if (rowId) used.push(rowId);
        },
        ...overrides,
      });
      return { count: result.runnable.length, used };
    };

    expect(route(0.1, "active")).toEqual({ count: 1, used: [] });
    expect(route(0.9, "active")).toEqual({ count: 2, used: ["row"] });
    expect(route(0.9, "shadow")).toEqual({ count: 1, used: [] });
    expect(route(0.9, "active", { secondSample: "all" })).toEqual({ count: 2, used: [] });
    expect(
      route(0.9, "active", {
        profile: profile({
          name: "standard",
          samples_explicit: true,
          samples: { correctness: 2, guidelines: 1, security: 1 },
        }),
      }),
    ).toEqual({ count: 2, used: [] });
  });

  test("marks rule-5 decisions used only when active answers reduce samples", () => {
    const correctness = { source: "correctness" as const, variant: "medium" as const, model: "c" };
    const [source] = routingChunks("source", ["source"]);
    if (!source) throw new Error("missing source chunk");
    const route = (p_true: number | null, mode: "active" | "shadow" = "active") => {
      const used: string[] = [];
      const routed = planReviewTaskRouting({
        chunks: [source],
        reviewers: [correctness],
        rules: rulesFor("a.ts"),
        profile: profile({ name: "standard" }),
        ...standardRouting,
        secondSample: "risk",
        risk: { status: "partial", entries: [], summary: "partial" },
        secondSampleDecisions: new Map([
          [
            secondSampleDecisionKey(source),
            { answer: p_true === null ? null : { p_true }, mode, rowId: "row" },
          ],
        ]),
        secondSampleThreshold: 0.3,
        onSecondSampleUsed: (rowId) => {
          if (rowId) used.push(rowId);
        },
      });
      return { count: routed.runnable.length, used };
    };
    expect(route(0.1)).toEqual({ count: 1, used: ["row"] });
    expect(route(0.3)).toEqual({ count: 2, used: [] });
    expect(route(0.9)).toEqual({ count: 2, used: [] });
    expect(route(null)).toEqual({ count: 2, used: [] });
    expect(route(Number.NaN)).toEqual({ count: 2, used: [] });
    expect(route(-0.1)).toEqual({ count: 2, used: [] });
    expect(route(1.1)).toEqual({ count: 2, used: [] });
    expect(route(0.1, "shadow")).toEqual({ count: 2, used: [] });
  });

  test("semantic chunk identities isolate prefetched second-sample decisions", async () => {
    const correctness = { source: "correctness" as const, variant: "medium" as const, model: "c" };
    const [source] = routingChunks("source", ["source"]);
    if (!source) throw new Error("missing source chunk");
    const chunks = ["first", "second"].map((semantic_id) => ({
      ...source,
      work: { kind: "ordinary" as const, semantic_id },
    }));
    const keys = chunks.map(secondSampleDecisionKey);
    const subjects: string[] = [];
    const decisions = await prefetchSecondSampleDecisions(
      {
        ask: async (_question, subject) => {
          subjects.push(subject);
          return {
            mode: "active" as const,
            answer: { p_true: subject === keys[0] ? 0.1 : 0.9 },
            rowId: subject,
          };
        },
      },
      {
        chunks,
        reviewers: [correctness],
        rules: rulesFor("a.ts"),
        profile: profile({ name: "standard" }),
        ...standardRouting,
        secondSample: "risk",
        risk: {
          status: "ok",
          entries: [{ file: "a.ts", symbol: "a", fan_in: 0, flows: [], has_test: "yes", priority: "low" }],
          summary: "ok",
        },
      },
    );

    expect([...decisions.keys()].sort()).toEqual([...keys].sort());
    expect([...subjects].sort()).toEqual([...keys].sort());
    const routed = planReviewTaskRouting({
      chunks,
      reviewers: [correctness],
      rules: rulesFor("a.ts"),
      profile: profile({ name: "standard" }),
      ...standardRouting,
      secondSample: "risk",
      risk: {
        status: "ok",
        entries: [{ file: "a.ts", symbol: "a", fan_in: 0, flows: [], has_test: "yes", priority: "low" }],
        summary: "ok",
      },
      secondSampleDecisions: decisions,
      secondSampleThreshold: 0.3,
    });
    expect(routed.runnable.map((task) => task.sample_index)).toEqual([0, 0, 1]);
  });

  test("review prompt digest is deterministic", () => {
    expect(reviewPromptDigest()).toBe(reviewPromptDigest());
  });

  test("routing skips policy and context tasks as one logical run without progress", async () => {
    const chunks = routingChunks("test", ["test"]);
    const reviewers = [
      { source: "correctness" as const, variant: "medium" as const, model: "normal-c", required: true },
      { source: "guidelines" as const, variant: "low" as const, model: "normal-g" },
      { source: "security" as const, variant: "medium" as const, model: "normal-s" },
    ];
    const routingPlan = planReviewTaskRouting({
      chunks,
      reviewers,
      rules: new Map(),
      profile: profile({ samples: { correctness: 3, guidelines: 2, security: 2 } }),
      reviewTests: "skip",
      correctnessTestsModel: "cheap-c",
    });
    const progress: unknown[] = [];
    const out = await runConfiguredReviewsRaw(input, new Map(), new FakeRunner([]), reviewers, undefined, {
      profile: profile({ samples: { correctness: 3, guidelines: 2, security: 2 } }),
      exactChunks: chunks,
      routingPlan,
      captureAttribution: true,
      onProgress: (item) => progress.push(item),
    });

    expect(routingPlan.tasks.map((task) => [task.task_index, task.sample_index, task.skip_reason])).toEqual([
      [0, 0, "policy:test"],
      [1, 0, "guidelines:no-context"],
      [2, 0, "policy:test"],
    ]);
    expect(routingPlan).toMatchObject({ logicalRuns: 3, runnableRuns: 0 });
    expect(out).toMatchObject({ findings: [], skipped: { correctness: 1, guidelines: 1, security: 1 } });
    expect(progress).toEqual([]);
    expect(out.attribution?.contributors).toEqual({});
    expect(out.attribution?.observations.map((item) => item.identity.task_index)).toEqual([0, 1, 2]);
  });

  test("routed fresh subset keeps eligible sample attribution and seen_in", async () => {
    const routingPlan = planReviewTaskRouting({
      chunks: routingChunks("source", ["source"]),
      reviewers: [{ source: "correctness", variant: "medium", model: "normal-c", required: true }],
      rules: new Map(),
      profile: profile({ samples: { correctness: 3, guidelines: 1, security: 1 } }),
      ...standardRouting,
    });
    const out = await runConfiguredReviews(
      input,
      new Map(),
      new FakeRunner([json(finding("correctness")), json(finding("correctness"))]),
      [{ source: "correctness", variant: "medium", model: "normal-c", required: true }],
      undefined,
      {
        profile: profile({ samples: { correctness: 3, guidelines: 1, security: 1 } }),
        exactChunks: routingChunks("source", ["source"]),
        routingPlan,
        selectTask: (task) => (task.task_index === 0 ? "reuse" : "run"),
        captureAttribution: true,
      },
    );

    expect(out.findings[0]?.seen_in).toEqual({ count: 2, total: 2 });
    expect(out.attribution?.observations.map((item) => item.identity.task_index)).toEqual([1, 2]);
    expect(out.attribution?.groups[0]).toMatchObject({
      expected_samples: 3,
      terminal_samples: 2,
      completed_samples: 2,
      successful_samples: 2,
      complete: false,
      successful: false,
    });
  });

  test("routed cheap required failure retains scheduled model identity and runs optional task", async () => {
    const chunks = routingChunks("test", ["test"]);
    const reviewers = [
      { source: "correctness" as const, variant: "medium" as const, model: "normal-c", required: true },
      { source: "guidelines" as const, variant: "low" as const, model: "normal-g" },
    ];
    const progress: unknown[] = [];
    let error: unknown;
    try {
      await runConfiguredReviewsRaw(
        input,
        rulesFor("a.ts"),
        new FakeRunner([new Error("cheap required"), new Error("optional scheduled")]),
        reviewers,
        undefined,
        {
          profile: profile(),
          exactChunks: chunks,
          routing: { reviewTests: "cheap", correctnessTestsModel: "cheap-c" },
          captureAttribution: true,
          onProgress: (item) => progress.push(item),
        },
      );
    } catch (caught) {
      error = caught;
    }

    const partial = partialReview(error);
    expect(String(error)).toContain("cheap required");
    expect(partial?.instances?.map((item) => [item.reviewer, item.model, item.classification])).toEqual([
      ["correctness", "cheap-c", "test"],
      ["guidelines", "normal-g", "test"],
    ]);
    expect(partial?.failures?.map((item) => item.source)).toEqual(["correctness", "guidelines"]);
    expect(progress).toMatchObject([
      { completed: 1, total: 2, reviewer: "correctness", model: "cheap-c", classification: "test" },
      { completed: 2, total: 2, reviewer: "guidelines", model: "normal-g", classification: "test" },
    ]);
  });

  test("scoped exact chunks exclude unrelated ordinary task denominator", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "a\n");
      await Bun.write(join(dir, "b.test.ts"), "b\n");
      const reviewInput = {
        ...input,
        cwd: dir,
        changed_files: ["a.ts", "b.test.ts"],
        hunks: [
          { file: "a.ts", text: "@@ -0,0 +1 @@\n+a", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "b.test.ts", text: "@@ -0,0 +1 @@\n+b", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      };
      const [a, b] = chunkReviewInput(reviewInput, new Map(), { maxFiles: 1, maxDiffLines: 100 });
      if (!a || !b) throw new Error("missing chunks");
      const scoped = [
        {
          ...a,
          chunk: {
            ...a.chunk,
            id: "body",
            classification: "source" as const,
            classification_mix: ["source"] as "source"[],
          },
          work: {
            kind: "body" as const,
            semantic_id: "body",
            file: "a.ts",
            file_end: 1,
            declarations: [],
            ranges: [{ start: 1, end: 1 }],
            owned_added: [{ start: 1, end: 1 }],
            header: { file: "a.ts", start: 1, end: 1, text: "a" },
          },
        },
        {
          ...a,
          chunk: {
            ...a.chunk,
            id: "file",
            classification: "source" as const,
            classification_mix: ["source"] as "source"[],
          },
          work: {
            kind: "file-level" as const,
            semantic_id: "file",
            file: "a.ts",
            file_end: 1,
            exports: [],
            callers: { status: "unavailable" as const, callers: [] as [] },
          },
        },
        {
          ...b,
          chunk: {
            ...b.chunk,
            id: "ordinary",
            classification: "test" as const,
            classification_mix: ["test"] as "test"[],
          },
          work: { kind: "ordinary" as const, semantic_id: "ordinary" },
        },
      ];
      for (const chunks of [scoped, [...scoped].reverse()]) {
        const outputs = chunks.flatMap((chunk) =>
          chunk.work?.kind === "ordinary"
            ? ["[]", "[]"]
            : [json({ ...finding("correctness"), body: chunk.work?.kind })],
        );
        const out = await runConfiguredReviews(
          reviewInput,
          new Map(),
          new FakeRunner(outputs),
          [{ source: "correctness", variant: "medium", model: "normal", required: true }],
          undefined,
          {
            profile: profile({
              max_parallel: 1,
              samples: { correctness: 2, guidelines: 1, security: 1 },
            }),
            exactChunks: chunks,
            routing: { reviewTests: "cheap", correctnessTestsModel: "cheap" },
            selectTask: (task) => (task.kind === "body" && task.sample_index === 1 ? "reuse" : "run"),
            captureAttribution: true,
          },
        );
        expect(out.findings).toHaveLength(1);
        expect(["body", "file-level"]).toContain(out.findings[0]?.body ?? "");
        expect(out.findings[0]?.seen_in?.total).toBe(1);
        expect(out.attribution?.contributors[out.findings[0]?.id ?? ""]).toHaveLength(2);
        expect(
          out.instances
            ?.filter((instance) => instance.kind === "body" || instance.kind === "file-level")
            .map((instance) => [instance.kind, instance.provenance?.location])
            .sort(),
        ).toEqual([
          [
            "body",
            {
              file: "a.ts",
              ranges: [{ start: 1, end: 1 }],
              owned_added: [{ start: 1, end: 1 }],
            },
          ],
          [
            "file-level",
            {
              file: "a.ts",
              ranges: [{ start: 1, end: 1 }],
              owned_added: [{ start: 1, end: 1 }],
            },
          ],
        ]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("no-profile scoped overlap leaves ordinary findings untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-review-"));
    try {
      await Bun.write(join(dir, "a.ts"), "a\n");
      await Bun.write(join(dir, "b.ts"), "b\n");
      await Bun.write(join(dir, "c.ts"), "c\n");
      const reviewInput = {
        ...input,
        cwd: dir,
        changed_files: ["a.ts", "b.ts", "c.ts"],
        hunks: [
          { file: "a.ts", text: "@@ -0,0 +1 @@\n+a", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "b.ts", text: "@@ -0,0 +1 @@\n+b", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "c.ts", text: "@@ -0,0 +1 @@\n+c", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      };
      const [a, b, c] = chunkReviewInput(reviewInput, new Map(), { maxFiles: 1, maxDiffLines: 100 });
      if (!a || !b || !c) throw new Error("missing chunks");
      const scoped = [
        {
          ...b,
          chunk: { ...b.chunk, id: "ordinary-one" },
          work: { kind: "ordinary" as const, semantic_id: "ordinary-one" },
        },
        {
          ...b,
          chunk: { ...b.chunk, id: "ordinary-two" },
          work: { kind: "ordinary" as const, semantic_id: "ordinary-two" },
        },
        {
          ...a,
          chunk: { ...a.chunk, id: "body" },
          work: {
            kind: "body" as const,
            semantic_id: "body",
            file: "a.ts",
            file_end: 1,
            declarations: [],
            ranges: [{ start: 1, end: 1 }],
            owned_added: [{ start: 1, end: 1 }],
            header: { file: "a.ts", start: 1, end: 1, text: "a" },
          },
        },
        {
          ...a,
          chunk: { ...a.chunk, id: "file" },
          work: {
            kind: "file-level" as const,
            semantic_id: "file",
            file: "a.ts",
            file_end: 1,
            exports: [],
            callers: { status: "unavailable" as const, callers: [] as [] },
          },
        },
        {
          ...c,
          chunk: { ...c.chunk, id: "file-only" },
          work: {
            kind: "file-level" as const,
            semantic_id: "file-only",
            file: "c.ts",
            file_end: 1,
            exports: [],
            callers: { status: "unavailable" as const, callers: [] as [] },
          },
        },
      ];
      for (const captureAttribution of [false, true]) {
        for (const chunks of [scoped, [...scoped].reverse()]) {
          const ordinaryChunks = chunks.filter((chunk) => chunk.work?.kind === "ordinary");
          const out = await runConfiguredReviews(
            reviewInput,
            new Map(),
            new FakeRunner(
              chunks.map((chunk) => {
                const kind = chunk.work?.kind;
                if (kind === "ordinary")
                  return json({
                    ...finding("correctness"),
                    file: "b.ts",
                    body: chunk.work?.semantic_id,
                  });
                if (kind === "file-level" && chunk.work.file === "c.ts")
                  return json({ ...finding("correctness"), file: "c.ts", body: "file-only" });
                return json({ ...finding("correctness"), file: "a.ts", body: kind });
              }),
            ),
            [{ source: "correctness", variant: "medium", model: "normal", required: true }],
            undefined,
            { exactChunks: chunks, captureAttribution },
          );
          const ordinary = out.findings.filter((finding) => finding.file === "b.ts");
          expect(ordinary.map((finding) => finding.body)).toEqual(
            ordinaryChunks.map((chunk) => chunk.work?.semantic_id),
          );
          expect(ordinary.every((finding) => finding.seen_in === undefined)).toBe(true);
          const shared = out.findings.filter((finding) => finding.file === "a.ts");
          expect(shared).toHaveLength(1);
          expect(shared[0]?.body).toBe("body");
          const fileOnly = out.findings.find((finding) => finding.file === "c.ts");
          expect(fileOnly?.body).toBe("file-only");
          if (!captureAttribution) {
            expect(out.attribution).toBeUndefined();
            continue;
          }
          const attribution = out.attribution;
          if (!attribution || !shared[0] || !fileOnly) throw new Error("missing attribution");
          const contributors = attribution.contributors;
          const ordinaryIds = ordinary.map((finding) => finding.id);
          const actualOrdinary = ordinaryIds.map((id) => contributors[id]?.[0]?.identity.chunk_id);
          const expectedOrdinary = ordinaryChunks.map((chunk) => chunk.chunk.id);
          const sharedKinds = (contributors[shared[0].id] ?? []).map((item) => item.identity.kind).sort();
          const fileOnlyKinds = (contributors[fileOnly.id] ?? []).map((item) => item.identity.kind);

          expect(actualOrdinary).toEqual(expectedOrdinary);
          expect(sharedKinds).toEqual(["body", "file-level"]);
          expect(fileOnlyKinds).toEqual(["file-level"]);
        }
      }

      const skippedChunks = scoped.map((chunk) =>
        chunk.work?.kind === "ordinary"
          ? chunk
          : {
              ...chunk,
              chunk: {
                ...chunk.chunk,
                classification: "test" as const,
                classification_mix: ["test" as FileClassification],
              },
            },
      );
      const skippedPlan = planReviewTaskRouting({
        chunks: skippedChunks,
        reviewers: [{ source: "correctness", variant: "medium", model: "normal", required: true }],
        rules: new Map(),
        reviewTests: "skip",
        correctnessTestsModel: "normal",
      });
      for (const [routingPlan, selectTask] of [
        [skippedPlan, undefined],
        [undefined, (task: { kind: string }) => (task.kind === "ordinary" ? "run" : "reuse")],
      ] as const) {
        for (const captureAttribution of [false, true]) {
          const out = await runConfiguredReviewsRaw(
            reviewInput,
            new Map(),
            new FakeRunner([
              json({ ...finding("correctness"), file: "b.ts", body: "ordinary-one" }),
              json({ ...finding("correctness"), file: "b.ts", body: "ordinary-two" }),
            ]),
            [{ source: "correctness", variant: "medium", model: "normal", required: true }],
            undefined,
            {
              exactChunks: skippedPlan ? skippedChunks : scoped,
              routing: standardRouting,
              ...(routingPlan ? { routingPlan } : {}),
              ...(selectTask ? { selectTask } : {}),
              captureAttribution,
            },
          );
          expect(out.findings.map((finding) => [finding.body, finding.seen_in])).toEqual([
            ["ordinary-one", undefined],
            ["ordinary-two", undefined],
          ]);
          if (!captureAttribution) continue;
          expect(out.attribution?.contributors).toEqual(
            expect.objectContaining({
              [out.findings[0]?.id ?? ""]: expect.any(Array),
              [out.findings[1]?.id ?? ""]: expect.any(Array),
            }),
          );
          if (routingPlan) {
            const skipReasons = out.attribution?.observations
              .filter((item) => item.skipped)
              .map((item) => item.skip_reason);
            expect(skipReasons).toEqual(["policy:test", "policy:test", "policy:test"]);
          } else expect(out.attribution?.observations).toHaveLength(2);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("file-level routing and filtering retain only eligible contributors", async () => {
    const reviewInput = {
      ...input,
      hunks: [
        {
          file: "a.ts",
          text: "@@ -0,0 +1,2 @@\n+ineligible\n+eligible",
          new_start: 1,
          new_lines: 2,
          added_lines: [2],
        },
      ],
    };
    const [base] = chunkReviewInput(reviewInput, new Map(), { maxFiles: 1, maxDiffLines: 10 });
    if (!base) throw new Error("missing chunk");
    const file = {
      ...base,
      chunk: {
        ...base.chunk,
        id: "file",
        classification: "test" as const,
        classification_mix: ["test" as FileClassification],
      },
      work: {
        kind: "file-level" as const,
        semantic_id: "file",
        file: "a.ts",
        file_end: 2,
        exports: [],
        callers: { status: "unavailable" as const, callers: [] as [] },
      },
    };
    const reviewers = [
      { source: "correctness" as const, variant: "medium" as const, model: "c", required: true },
      { source: "guidelines" as const, variant: "low" as const, model: "g" },
      { source: "security" as const, variant: "medium" as const, model: "s" },
    ];
    const correctness = reviewers[0];
    if (!correctness) throw new Error("missing reviewer");
    const skipped = planReviewTaskRouting({
      chunks: [file],
      reviewers,
      profile: profile({ samples: { correctness: 3, guidelines: 2, security: 2 } }),
      rules: new Map(),
      reviewTests: "skip",
      correctnessTestsModel: "cheap",
    });
    expect(skipped.tasks).toHaveLength(1);
    expect(skipped.tasks[0]).toMatchObject({
      reviewer: "correctness",
      kind: "file-level",
      sample_index: 0,
      skip_reason: "policy:test",
    });
    expect(skipped.tasks[0]?.task_id).toBe(
      planReviewTasks([file], reviewers, new Map(), undefined, profile(), {
        reviewTests: "skip",
        correctnessTestsModel: "cheap",
      }).tasks[0]?.task_id,
    );
    const out = await runConfiguredReviewsRaw(
      reviewInput,
      new Map(),
      new FakeRunner([JSON.stringify([finding("correctness"), { ...finding("correctness"), line: 2 }])]),
      [correctness],
      undefined,
      { exactChunks: [file], routing: standardRouting, captureAttribution: true },
    );
    const visible = out.findings[0];
    if (!visible || !out.attribution) throw new Error("missing visible finding");
    expect(out.findings).toHaveLength(1);
    expect(visible.line).toBe(2);
    expect(out.attribution.observations).toHaveLength(1);
    expect(out.attribution.observations[0]?.findings.map((finding) => finding.id)).toEqual([visible.id]);
    expect(out.attribution.contributors[visible.id]?.map((item) => item.raw_id)).toEqual([visible.id]);
  });

  test("repair usage completeness requires every attempted result", async () => {
    for (const [firstComplete, secondComplete, expected] of [
      [false, true, false],
      [undefined, true, false],
      [true, undefined, false],
      [true, true, true],
    ] as const) {
      const out = await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([
          {
            text: "invalid",
            tokens_est: 1,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            ...(firstComplete === undefined ? {} : { usageComplete: firstComplete }),
          },
          {
            text: correctnessJson("[]"),
            tokens_est: 1,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            ...(secondComplete === undefined ? {} : { usageComplete: secondComplete }),
          },
        ]),
        [{ source: "correctness", variant: "medium", model: "actual", required: true }],
        undefined,
        { profile: profile() },
      );
      expect(out.usageComplete).toBe(expected);
    }
  });

  test("double-invalid repair preserves incomplete usage", async () => {
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([
          {
            text: "invalid",
            tokens_est: 1,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            usageComplete: true,
          },
          {
            text: "still invalid",
            tokens_est: 1,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            usageComplete: false,
          },
        ]),
        [{ source: "correctness", variant: "medium", model: "actual", required: true }],
        undefined,
        { profile: profile() },
      );
    } catch (caught) {
      error = caught;
    }
    expect(partialReview(error)?.usageComplete).toBe(false);
  });

  test("task ranges coalesce before the provenance cap", async () => {
    const [base] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 10 });
    if (!base) throw new Error("missing chunk");
    for (const [ranges, expected] of [
      [
        Array.from({ length: 129 }, (_, index) => ({ start: index * 2 + 1, end: index * 2 + 1 })),
        { length: 128, truncated: true },
      ],
      [
        Array.from({ length: 129 }, (_, index) => ({ start: index + 1, end: index + 1 })),
        { length: 1, truncated: false },
      ],
    ] as const) {
      const out = await runConfiguredReviews(
        input,
        new Map(),
        new FakeRunner([correctnessJson("[]")]),
        [{ source: "correctness", variant: "medium", model: "actual", required: true }],
        undefined,
        {
          profile: profile(),
          exactChunks: [
            {
              ...base,
              work: {
                kind: "body" as const,
                semantic_id: "body",
                file: "a.ts",
                file_end: 258,
                declarations: [],
                ranges,
                owned_added: [{ start: 1, end: 1 }],
                header: { file: "a.ts", start: 1, end: 1, text: "a" },
              },
            },
          ],
        },
      );
      const location = out.instances?.[0]?.provenance?.location;
      expect(location?.ranges).toHaveLength(expected.length);
      expect(location?.ranges_truncated).toBe(expected.truncated || undefined);
    }
  });

  test("passes task limits derived from each effective tool budget", async () => {
    const reviewInput = {
      ...input,
      changed_files: ["src/a.ts", "test/a.test.ts"],
      hunks: [
        { file: "src/a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
        { file: "test/a.test.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const runner = new FakeRunner(["[]", "[]"]);
    await runConfiguredReviews(
      reviewInput,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "model" }],
      { classifications: { "src/a.ts": "source", "test/a.test.ts": "test" } },
      {
        profile: {
          ...profile({ chunk_max_files: 1, max_tool_reads: 25 }),
          name: "standard",
          max_tool_reads_explicit: false,
        },
      },
    );
    expect(runner.calls.map((call) => call.maxTurns).sort()).toEqual([30, 45, 45]);
  });

  test("passes engine and reviewer task limit overrides without affecting siblings", async () => {
    const runner = new FakeRunner(["[]", "[]"]);
    await runConfiguredReviews(
      input,
      rulesFor("a.ts"),
      runner,
      [
        { source: "correctness", variant: "medium", model: "model", task_timeout_ms: 456, max_turns: 23 },
        { source: "guidelines", variant: "low", model: "model" },
      ],
      undefined,
      {
        profile: profile({
          task_timeout_ms: { correctness: 123, guidelines: 123, security: 123 },
          max_turns: { correctness: 17, guidelines: 17, security: 17 },
        }),
      },
    );
    expect(runner.calls.map((call) => [call.timeoutMs, call.maxTurns])).toEqual([
      [456, 23],
      [123, 17],
    ]);
  });

  test("records run flags and partial failure accounting per instance", async () => {
    const progress: Array<{ timed_out?: boolean; finalized_after_cap?: boolean }> = [];
    const success = new FakeRunner([
      {
        text: "[]",
        tokens_est: 2,
        steps: 3,
        timed_out: true,
        finalized_after_cap: true,
        usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
      },
    ]);
    const completed = await runConfiguredReviews(
      input,
      new Map(),
      success,
      [{ source: "correctness", variant: "medium", model: "model" }],
      undefined,
      { onProgress: (item) => progress.push(item) },
    );
    expect(completed.instances?.[0]).toMatchObject({ timed_out: true, finalized_after_cap: true });
    expect(progress[0]).toMatchObject({ timed_out: true, finalized_after_cap: true });
    const failed = new FakeRunner([
      new RunFailure("timed out", {
        usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
        steps: 7,
        timed_out: true,
        finalized_after_cap: true,
      }),
    ]);
    const partial = await runConfiguredReviews(input, new Map(), failed, [
      { source: "correctness", variant: "medium", model: "model" },
    ]);
    expect(partial.instances?.[0]).toMatchObject({
      timed_out: true,
      finalized_after_cap: true,
      usage: { turns: 6 },
    });
  });

  test("initial-turn progress stays task-scoped across concurrent reviews", async () => {
    const progress: { task_id: string; current_turns: number; max_turns: number }[] = [];
    await runConfiguredReviews(
      {
        ...input,
        changed_files: ["a.ts", "b.ts", "c.ts"],
        hunks: [
          { file: "a.ts", text: "+a", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "b.ts", text: "+b", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "c.ts", text: "+c", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
      },
      new Map(),
      new FakeRunner(["[]", "[]", "[]"]),
      [{ source: "correctness", variant: "medium", model: "model" }],
      undefined,
      {
        maxParallel: 3,
        profile: profile({ chunk_max_files: 1, max_turns: { correctness: 12 } }),
        onInitialTurnProgress: (item) => progress.push(item),
      },
    );
    expect(progress).toHaveLength(3);
    expect(new Set(progress.map((item) => item.task_id)).size).toBe(3);
    expect(progress.map((item) => [item.current_turns, item.max_turns])).toEqual([
      [1, 12],
      [1, 12],
      [1, 12],
    ]);
  });
  test("derives and forwards run cache affinity keys through repair only when runId exists", async () => {
    expect(cacheAffinityKey("run-1", "openai/gpt-5.6-terra", "high")).toBe(
      "2bbfeaad1bfde1fcbe55ab6a9e128cc1",
    );
    expect(cacheAffinityKey("run-1", "m", "v")).toBe(cacheAffinityKey("run-1", "m", "v"));
    expect(cacheAffinityKey("run-2", "m", "v")).not.toBe(cacheAffinityKey("run-1", "m", "v"));
    expect(cacheAffinityKey("run-1", "n", "v")).not.toBe(cacheAffinityKey("run-1", "m", "v"));
    expect(cacheAffinityKey("run-1", "m", "w")).not.toBe(cacheAffinityKey("run-1", "m", "v"));
    const runner = new FakeRunner(["not-json", correctnessJson("[]")]);
    await runConfiguredReviews(
      input,
      new Map(),
      runner,
      [{ source: "correctness", variant: "medium", model: "m" }],
      undefined,
      { runId: "run-1" },
    );
    expect(runner.calls.map((call) => call.cacheKey)).toEqual([
      cacheAffinityKey("run-1", "m", "medium"),
      cacheAffinityKey("run-1", "m", "medium"),
    ]);
    const withoutRun = new FakeRunner(["[]"]);
    await runConfiguredReviews(input, new Map(), withoutRun, [
      { source: "correctness", variant: "medium", model: "m" },
    ]);
    expect(withoutRun.calls[0]?.cacheKey).toBeUndefined();
  });

  test("observer faults preserve terminal review accounting", async () => {
    const item = finding("correctness");
    const runner = new FakeRunner([
      {
        text: json(item),
        tokens_est: 7,
        steps: 1,
        usage: { input: 3, cache_read: 2, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
        usageComplete: true,
      },
    ]);
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", variant: "medium", model: "m", required: true }],
        undefined,
        {
          onProgress: () => {
            throw new Error("progress observer failed");
          },
        },
      );
    } catch (caught) {
      error = caught;
    }
    const partial = partialReview(error);
    expect(runner.calls).toHaveLength(1);
    expect(partial).toMatchObject({
      findings: [expect.objectContaining({ title: item.title })],
      usage: { input: 3, cache_read: 2, output: 1, turns: 1 },
      task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
      complete: false,
      infrastructureErrors: [{ message: "progress observer failed" }],
    });
    expect(partial?.instances).toHaveLength(1);
    expect(partial?.failures).toEqual([]);
    expect(partial?.infrastructureErrors?.[0]?.task_ids).toEqual([expect.any(String)]);
  });

  test("observer preserves falsy causes", async () => {
    for (const cause of [undefined, null, false, ""] as const) {
      const runner = new FakeRunner([
        {
          text: "[]",
          tokens_est: 2,
          steps: 1,
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        },
      ]);
      let error: unknown;
      try {
        await runConfiguredReviews(
          input,
          new Map(),
          runner,
          [{ source: "correctness", variant: "medium", model: "m", required: true }],
          undefined,
          {
            onProgress: () => {
              throw cause;
            },
          },
        );
      } catch (caught) {
        error = caught;
      }
      const partial = partialReview(error);
      const taskId = partial?.instances?.[0]?.task_id;
      if (!taskId) throw new Error("missing task id");
      expect((error as { cause?: unknown }).cause).toBe(cause);
      expect(partial).toMatchObject({
        findings: [],
        usage: { input: 1, turns: 1 },
        task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
        complete: false,
        infrastructureErrors: [{ task_ids: [taskId], message: String(cause) }],
      });
    }
  });

  test("repair and observer faults retain both attempt usage", async () => {
    const usage = { input: 2, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
    const retryError = new Error("observer failed");
    const progressError = new Error("observer failed");
    const runner = new FakeRunner([
      { text: "invalid", tokens_est: 3, steps: 1, usage },
      { text: "[]", tokens_est: 5, steps: 1, usage },
    ]);
    let error: unknown;
    try {
      await runConfiguredReviews(
        input,
        new Map(),
        runner,
        [{ source: "correctness", variant: "medium", model: "m", required: true }],
        undefined,
        {
          telemetry: {
            onRetry: () => {
              throw retryError;
            },
          },
          onProgress: () => {
            throw progressError;
          },
        },
      );
    } catch (caught) {
      error = caught;
    }
    const partial = partialReview(error);
    expect(runner.calls).toHaveLength(2);
    expect(partial).toMatchObject({
      attempts: 2,
      usage: { input: 4, output: 2, turns: 2 },
      task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
      complete: false,
    });
    expect(partial?.failures).toEqual([]);
    const taskId = partial?.instances?.[0]?.task_id;
    if (!taskId) throw new Error("missing task id");
    expect(partial?.infrastructureErrors).toEqual([
      { task_ids: [taskId], message: "observer failed" },
      { task_ids: [taskId], message: "observer failed" },
    ]);
    expect((error as { cause?: unknown }).cause).toBe(retryError);
  });

  test("all-but-one mixed cache counts only fresh terminal work", async () => {
    const files = Array.from({ length: 19 }, (_, index) => `f${index + 1}.ts`);
    const reviewInput = {
      ...input,
      changed_files: files,
      hunks: files.map((file) => ({ file, text: "+x", new_start: 1, new_lines: 1, added_lines: [1] })),
    };
    const rules = rulesFor(...files);
    const chunks = chunkReviewInput(reviewInput, rules, { maxFiles: 1, maxDiffLines: 10 });
    const reviewers = [
      { source: "correctness" as const, variant: "medium" as const, model: "c", required: true },
      { source: "guidelines" as const, variant: "low" as const, model: "g" },
    ];
    const routing = planReviewTaskRouting({ chunks, reviewers, rules, ...standardRouting });
    const fresh = routing.tasks.filter((task) => task.chunk_index === 8);
    const runner: Runner & { calls: RunOptions[] } = {
      name: "mixed-cache",
      calls: [],
      async run(opts) {
        this.calls.push(opts);
        const source = opts.prompt.includes("Role instructions: guidelines") ? "guidelines" : "correctness";
        return {
          text:
            source === "correctness"
              ? correctnessJson(json({ ...finding(source), file: "f9.ts" }))
              : json({ ...finding(source), file: "f9.ts" }),
          tokens_est: 5,
          steps: 1,
          usage: { input: 2, cache_read: 1, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
          usageComplete: true,
        };
      },
      async check() {
        return { ok: true, detail: "ok" };
      },
    };
    const out = await runConfiguredReviews(reviewInput, rules, runner, reviewers, undefined, {
      exactChunks: chunks,
      selectTask: (task) => (task.chunk_index === 8 ? "run" : "reuse"),
    });
    expect(runner.calls).toHaveLength(2);
    expect(new Set(out.instances?.map((item) => item.task_id))).toEqual(
      new Set(fresh.map((task) => task.task_id)),
    );
    expect(out).toMatchObject({
      task_counts: { planned: 38, completed: 38, successful: 2, failed: 0 },
      complete: true,
      usage: { input: 4, cache_read: 2, output: 2, turns: 2 },
    });
    expect(out.findings).toHaveLength(2);
    expect(out.instances).toHaveLength(2);
    expect(out.failures).toEqual([]);
    expect(out.infrastructureErrors).toBeUndefined();
  });

  test("routes custom agents in configured order and bypasses guideline context", () => {
    const reviewInput = {
      ...input,
      changed_files: ["a.ts", "b.md"],
      hunks: [
        input.hunks[0] as (typeof input.hunks)[number],
        { file: "b.md", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
      ],
    };
    const chunks = chunkReviewInput(reviewInput, new Map(), { maxFiles: 1, maxDiffLines: 10 });
    const agents = [customAgent("all-ts", ["**/*.ts"]), customAgent("a-only", ["a.ts"])];
    const customAgents = {
      agents,
      reviewer: { source: "guidelines" as const, model: "g", variant: "low" as const },
    };
    const plan = planReviewTaskRouting({
      chunks,
      reviewers: [],
      rules: new Map(),
      customAgents,
      ...standardRouting,
    });

    expect(
      plan.runnable.map((task) => [
        task.custom_agent_name,
        task.reviewer,
        task.model,
        task.variant,
        task.sample_index,
      ]),
    ).toEqual([
      ["all-ts", "guidelines", "g", "low", 0],
      ["a-only", "guidelines", "g", "low", 0],
    ]);
    expect(plan.runnable.map((task) => task.custom_agent_identity)).toEqual(
      agents.map((agent) => agent.identity),
    );
    expect(plan.runnable.map((task) => task.task_index)).toEqual([0, 1]);
    expect(
      planReviewRuns(reviewInput, new Map(), [], undefined, {
        exactChunks: chunks,
        customAgents,
        routing: standardRouting,
      }).reviewRuns,
    ).toBe(2);
    expect(
      planReviewTaskRouting({
        chunks,
        reviewers: [],
        rules: new Map(),
        customAgents: { ...customAgents, agents: [customAgent("none", ["docs/**"])] },
        ...standardRouting,
      }).tasks,
    ).toEqual([]);
    expect(() =>
      planReviewTaskRouting({
        chunks,
        reviewers: [],
        rules: new Map(),
        customAgents: { ...customAgents, reviewer: { ...customAgents.reviewer, source: "security" } },
        ...standardRouting,
      }),
    ).toThrow("custom agent reviewer must be guidelines");
  });

  test("runs custom-only work with generic guidelines reviewer and preserves custom attribution", async () => {
    const agent = customAgent("custom", ["a.ts"], "first instructions");
    const customAgents = {
      agents: [agent],
      reviewer: { source: "guidelines" as const, model: "g", variant: "low" as const },
    };
    const runner = new FakeRunner([json(finding("guidelines"))]);
    const out = await runConfiguredReviewsRaw(input, new Map(), runner, [], undefined, {
      customAgents,
      captureAttribution: true,
      routing: standardRouting,
    });

    expect(runner.calls[0]).toMatchObject({ agent: "reviewer", model: "g" });
    expect(runner.calls[0]?.prompt).toContain("first instructions");
    const changedRunner = new FakeRunner(["[]"]);
    await runConfiguredReviewsRaw(input, new Map(), changedRunner, [], undefined, {
      customAgents: {
        ...customAgents,
        agents: [customAgent("custom", ["a.ts"], "second instructions")],
      },
      routing: standardRouting,
    });
    expect(changedRunner.calls[0]?.prompt).toContain("second instructions");
    expect(changedRunner.calls[0]?.prompt).not.toBe(runner.calls[0]?.prompt);
    expect(out.findings[0]?.source).toBe("guidelines");
    expect(out.findings[0]).toMatchObject({ custom_agent_name: "custom", source: "guidelines" });
    const named = out.findings[0];
    if (!named) throw new Error("expected custom finding");
    const { custom_agent_name: _customAgentName, ...unnamed } = named;
    expect(findingFingerprint({ ...named, repo: "owner/repo", lineText: "x" })).toBe(
      findingFingerprint({ ...unnamed, repo: "owner/repo", lineText: "x" }),
    );
    expect(out.attribution?.observations[0]?.identity).toMatchObject({
      custom_agent_identity: agent.identity,
      custom_agent_name: "custom",
    });
    await expect(
      runConfiguredReviewsRaw(input, new Map(), new FakeRunner([]), [], undefined, {
        routingPlan: planReviewTaskRouting({
          chunks: chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 10 }),
          reviewers: [],
          rules: new Map(),
          customAgents,
          ...standardRouting,
        }),
        routing: standardRouting,
      }),
    ).rejects.toThrow("invalid review routing plan");
  });
  test("security lens routes only eligible deep correctness tasks", () => {
    const reviewers = [
      { source: "correctness" as const, variant: "medium" as const, model: "correctness", required: true },
      { source: "security" as const, variant: "low" as const, model: "security" },
    ];
    const chunks = routingChunks("source", ["source"]);
    const routing = { ...standardRouting, securityMode: "lens" as const, securityPaths: new Set<string>() };
    const separate = planReviewTaskRouting({
      chunks,
      reviewers,
      rules: new Map(),
      profile: profile({ name: "deep", samples: { correctness: 2, guidelines: 1, security: 1 } }),
      ...standardRouting,
    });
    const explicitSeparate = planReviewTaskRouting({
      chunks,
      reviewers,
      rules: new Map(),
      profile: profile({ name: "deep", samples: { correctness: 2, guidelines: 1, security: 1 } }),
      ...standardRouting,
      securityMode: "separate",
    });
    const lensed = planReviewTaskRouting({
      chunks,
      reviewers,
      rules: new Map(),
      profile: profile({ name: "deep", samples: { correctness: 2, guidelines: 1, security: 1 } }),
      ...routing,
    });
    expect(explicitSeparate.tasks).toEqual(separate.tasks);
    expect(lensed.runnable.map((task) => task.reviewer)).toEqual(["correctness", "correctness"]);
    expect(lensed.tasks.map((task) => task.task_index)).toEqual([0, 1]);
    expect(lensed.tasks.every((task) => task.security_lens === true)).toBe(true);
    expect(lensed.tasks.map((task) => task.task_id)).not.toEqual(
      separate.tasks.slice(0, 2).map((task) => task.task_id),
    );

    const securityPath = planReviewTaskRouting({
      chunks,
      reviewers,
      rules: new Map(),
      profile: profile({ name: "deep", samples: { correctness: 2, guidelines: 1, security: 1 } }),
      ...routing,
      securityPaths: new Set(["a.ts"]),
    });
    expect(securityPath.runnable.map((task) => task.reviewer)).toEqual([
      "correctness",
      "correctness",
      "security",
    ]);
    expect(securityPath.tasks.filter((task) => task.security_lens).map((task) => task.reviewer)).toEqual([
      "correctness",
      "correctness",
    ]);

    const [source] = chunks;
    if (!source) throw new Error("missing source chunk");
    const fileLevel = {
      ...source,
      work: {
        kind: "file-level" as const,
        semantic_id: "file",
        file: "a.ts",
        file_end: 1,
        exports: [],
        callers: { status: "unavailable" as const, callers: [] as [] },
      },
    };
    expect(
      planReviewTaskRouting({
        chunks: [fileLevel],
        reviewers,
        rules: new Map(),
        profile: profile({ name: "deep" }),
        ...routing,
      }).tasks[0]?.security_lens,
    ).toBeUndefined();

    const cheap = planReviewTaskRouting({
      chunks: routingChunks("test", ["test"]),
      reviewers,
      rules: new Map(),
      profile: profile({ name: "deep", samples: { correctness: 2, guidelines: 1, security: 1 } }),
      ...routing,
      reviewTests: "cheap",
      correctnessTestsModel: "cheap",
    });
    expect(cheap.runnable.map((task) => task.reviewer)).toEqual(["correctness", "correctness", "security"]);
    expect(cheap.tasks.some((task) => task.security_lens)).toBe(false);

    for (const options of [
      { profile: undefined },
      { profile: profile({ name: "standard" }) },
      { profile: profile({ name: "deep" }), reviewers: [reviewers[0] as (typeof reviewers)[number]] },
    ]) {
      const plan = planReviewTaskRouting({ chunks, reviewers, rules: new Map(), ...routing, ...options });
      expect(plan.tasks.some((task) => task.security_lens)).toBe(false);
      expect(plan.tasks.map((task) => task.task_index)).toEqual(plan.tasks.map((_task, index) => index));
    }
  });
});

function routingChunks(
  classification: NonNullable<ReturnType<typeof chunkReviewInput>[number]["chunk"]["classification"]>,
  mix: readonly NonNullable<
    ReturnType<typeof chunkReviewInput>[number]["chunk"]["classification_mix"]
  >[number][],
) {
  return chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 }).map((item) => ({
    ...item,
    chunk: { ...item.chunk, classification, classification_mix: [...mix] },
  }));
}

function customAgent(name: string, include: string[], instructions = "instructions"): ResolvedCustomAgent {
  return {
    name,
    identity: `custom-agent:${name}` as ResolvedCustomAgent["identity"],
    instructions,
    include,
    exclude: [],
    custom_agents_hash: `${name}:${instructions}`,
  };
}

function finding(source: Finding["source"]): Finding {
  return {
    id: randomUUID(),
    source,
    kind: source === "security" ? "security" : "bug",
    severity: "high",
    file: "a.ts",
    line: 1,
    title: "T",
    body: "B",
    confidence: 0.9,
    verdict: "n/a",
  };
}
function json(finding: Finding): string {
  return JSON.stringify([finding]);
}

function rulesFor(...files: string[]): Map<string, MatchedRule[]> {
  return new Map(
    files.map((file) => [
      file,
      [
        {
          rule_id: file.startsWith("agents:") ? file : `coderabbit:${file}#rule`,
          path: file,
          instructions: "rule",
          source: ".coderabbit.yaml",
          docs: [],
        },
      ],
    ]),
  );
}

function rulesWith(file: string, rule_id: string): Map<string, MatchedRule[]> {
  return new Map([[file, [{ rule_id, path: file, instructions: "rule", source: "AGENTS.md", docs: [] }]]]);
}

function learning(pattern: string, rule_id?: string): Learning {
  return {
    id: randomUUID(),
    kind: "preference",
    scope: "path",
    pattern,
    ...(rule_id ? { rule_id } : {}),
    statement: "learned",
    source: { pr: 1, thread: "t", author: "u" },
    hits: 0,
    last_hit: null,
    created: new Date(0).toISOString(),
  };
}

class DeferredReviewRunner implements Runner {
  readonly name = "deferred";
  calls: RunOptions[] = [];
  active = 0;
  peak = 0;
  settledKeys: string[] = [];
  private pending = new Map<string, () => void>();
  private waiters: (() => void)[] = [];
  private settledWaiters: (() => void)[] = [];
  constructor(private failures = new Map<string, Error>()) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    this.wake();
    const key = callKey(opts, this.calls);
    await new Promise<void>((resolve) => this.pending.set(key, resolve));
    this.pending.delete(key);
    this.active--;
    this.settledKeys.push(key);
    this.wakeSettled();
    if (this.failures.has(key)) throw this.failures.get(key);
    const [file, source] = key.split(":") as [string, Finding["source"], string];
    if (source === "guidelines")
      return {
        text: "[]",
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    return {
      text:
        source === "correctness"
          ? correctnessJson(json({ ...finding(source), file }))
          : json({ ...finding(source), file }),
      tokens_est: 1,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }
  startedKeys() {
    return this.calls.map((_, index) =>
      callKey(this.calls[index] as RunOptions, this.calls.slice(0, index + 1)),
    );
  }
  release(key: string) {
    this.pending.get(key)?.();
  }
  releaseAll() {
    for (const release of this.pending.values()) release();
  }
  async waitForStarts(count: number) {
    while (this.calls.length < count) await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  async waitForSettlements(count: number) {
    while (this.settledKeys.length < count)
      await new Promise<void>((resolve) => this.settledWaiters.push(resolve));
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
  private wake() {
    for (const resolve of this.waiters.splice(0)) resolve();
  }
  private wakeSettled() {
    for (const resolve of this.settledWaiters.splice(0)) resolve();
  }
}
function callKey(opts: RunOptions, calls: RunOptions[]) {
  const prefix = callKeyPrefix(opts);
  const same = calls.filter((call) => callKeyPrefix(call) === prefix).length;
  return `${prefix}:${same}`;
}
function callKeyPrefix(opts: RunOptions) {
  const file = opts.prompt.match(/## Diff hunks in scope[\s\S]*?### ([^:]+)/)?.[1] ?? "a.ts";
  const source = opts.prompt.match(/## Role instructions: (correctness|guidelines|security)/)?.[1];
  return `${file}:${source}`;
}
function profile(
  overrides: Partial<NonNullable<Parameters<typeof runConfiguredReviews>[5]>["profile"]> = {},
) {
  return {
    samples: { correctness: 1, guidelines: 1, security: 1 },
    chunk_max_files: 12,
    chunk_max_lines: 800,
    max_tool_reads: 7,
    max_parallel: 3,
    ...overrides,
  };
}

// biome-ignore format: direct Lever A task-provenance regression vector.
test("records caller evidence only for eligible review tasks and counts repair searches", async () => {
  const evidence = {
    status: "unavailable" as const,
    symbols: [
      { file: "a.ts", symbol: "covered", sites: [{ file: "caller.ts", line: 1, excerpt: "covered()" }], truncated: false, missing: false },
      { file: "a.ts", symbol: "missing", sites: [{ file: "caller.ts", line: 2, excerpt: "missing()" }], truncated: false, missing: true },
      { file: "a.ts", symbol: "truncated", sites: [{ file: "caller.ts", line: 3, excerpt: "truncated()" }], truncated: true, missing: false },
    ],
  };
  const [baseChunk] = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  if (!baseChunk) throw new Error("missing chunk");
  const chunk = { ...baseChunk, caller_evidence: evidence };
  const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const tool = (symbol: string, path?: string, name = "grep") => ({ name, status: "completed" as const, input_bytes: 1, input_sha256: "a".repeat(64), ...(path || symbol ? { input: { symbol, ...(path ? { path } : {}) } } : { input_omitted: true }) });
  const target = (path?: string, symbol?: string, name = "grep") => ({ name, ...(path ? { path } : {}), ...(symbol ? { symbol } : {}) });
  const repaired = { text: "[]", tokens_est: 1, steps: 1, usage, usageComplete: true, tool_evidence: [tool("covered", "caller.ts"), tool("covered"), tool("covered", "wrong.ts"), tool("covered", "a.ts", "gitnexus_context"), tool("covered", undefined, "gitnexus_impact"), tool("missing", "caller.ts"), tool("truncated", "caller.ts"), tool("other", "caller.ts"), tool("", undefined)], tool_targets: [target("caller.ts", "covered"), target(undefined, "covered"), target("wrong.ts", "covered"), target("a.ts", "covered", "gitnexus_context"), target(undefined, "covered", "gitnexus_impact"), target("caller.ts", "missing"), target("caller.ts", "truncated"), target("caller.ts", "other"), target()] };
  const correctness = await runConfiguredReviews(input, new Map(), new FakeRunner(["not-json", repaired]), [{ source: "correctness", model: "m", variant: "medium" }], undefined, { profile: profile(), exactChunks: [chunk] });
  expect(correctness.instances?.[0]).toMatchObject({
    evidence: { status: "unavailable", symbols: 3, sites: 3, truncated: 1, missing: 1 },
    redundant_searches: 4,
    read_targets: { caller: 8, other_changed: 0, chunk: 0, unrelated: 0, unknown: 1 },
    read_targets_incomplete: true,
  });
  expect(correctness.instances?.[0]?.provenance?.attempts).toHaveLength(2);
  const security = await runConfiguredReviews(input, new Map(), new FakeRunner([{ text: "[]", tokens_est: 1, steps: 1, usage }]), [{ source: "security", model: "m", variant: "medium" }], undefined, { profile: profile(), exactChunks: [chunk] });
  expect(security.instances?.[0]?.evidence?.status).toBe("unavailable");
  expect(security.instances?.[0]?.redundant_searches).toBe(0);
  const guidelines = await runConfiguredReviews(input, new Map(), new FakeRunner(["[]"]), [{ source: "guidelines", model: "m", variant: "medium" }], undefined, { profile: profile(), exactChunks: [chunk] });
  expect(guidelines.instances?.[0]).not.toHaveProperty("evidence");
  expect(guidelines.instances?.[0]).not.toHaveProperty("redundant_searches");
  expect(guidelines.instances?.[0]).not.toHaveProperty("read_targets");
  const noEvidence = await runConfiguredReviews(input, new Map(), new FakeRunner(["[]"]), [{ source: "correctness", model: "m", variant: "medium" }], undefined, { profile: profile() });
  expect(noEvidence.instances?.[0]).not.toHaveProperty("evidence");
  expect(noEvidence.instances?.[0]).not.toHaveProperty("redundant_searches");
  expect(noEvidence.instances?.[0]).not.toHaveProperty("read_targets");
});

test("classifies read targets with precedence and marks truncated evidence incomplete", async () => {
  const reviewInput = {
    ...input,
    changed_files: ["a.ts", "b.ts"],
    hunks: [
      { file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
      { file: "b.ts", text: "@@ -1 +1 @@\n+y", new_start: 1, new_lines: 1, added_lines: [1] },
    ],
  };
  const [baseChunk] = chunkReviewInput(reviewInput, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  if (!baseChunk) throw new Error("missing chunk");
  const chunk = {
    ...baseChunk,
    caller_evidence: {
      status: "ok" as const,
      symbols: [
        {
          file: "a.ts",
          symbol: "caller",
          sites: [{ file: "caller.ts", line: 1, excerpt: "caller()" }],
          truncated: false,
          missing: false,
        },
      ],
    },
  };
  const event = (path?: string, symbol?: string, status: "completed" | "error" = "completed") => ({
    name: symbol ? "grep" : "read",
    status,
    input_bytes: 1,
    input_sha256: "a".repeat(64),
    ...(path || symbol
      ? { input: { ...(path ? { path } : {}), ...(symbol ? { symbol } : {}) } }
      : { input_omitted: true }),
  });
  const result = {
    text: "[]",
    tokens_est: 1,
    steps: 1,
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
    tool_evidence: [
      event("caller.ts"),
      event("b.ts"),
      event("a.ts"),
      event("unrelated.ts", undefined, "error"),
      event(),
      event("b.ts", "caller"),
    ],
    tool_evidence_truncated: true,
    tool_targets: [
      { name: "read", path: "caller.ts" },
      { name: "read", path: "b.ts" },
      { name: "read", path: "a.ts" },
      { name: "read", path: "unrelated.ts" },
      { name: "read" },
      { name: "grep", path: "b.ts", symbol: "caller" },
    ],
    tool_targets_truncated: true,
  };
  const review = await runConfiguredReviews(
    reviewInput,
    new Map(),
    new FakeRunner([result]),
    [{ source: "correctness", model: "m", variant: "medium" }],
    undefined,
    { profile: profile(), exactChunks: [chunk] },
  );
  expect(review.instances?.[0]).toMatchObject({
    read_targets: { caller: 2, other_changed: 1, chunk: 1, unrelated: 1, unknown: 1 },
    read_targets_incomplete: true,
  });
  const uncapped = await runConfiguredReviews(
    reviewInput,
    new Map(),
    new FakeRunner([
      {
        ...result,
        tool_targets: Array.from({ length: 21 }, () => ({ name: "read", path: "caller.ts" })),
        tool_targets_truncated: false,
      },
    ]),
    [{ source: "correctness", model: "m", variant: "medium" }],
    undefined,
    { profile: profile(), exactChunks: [chunk] },
  );
  expect(uncapped.instances?.[0]).toMatchObject({
    read_targets: { caller: 21, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
  });
  expect(uncapped.instances?.[0]).not.toHaveProperty("read_targets_incomplete");
  expect(JSON.stringify(uncapped.instances)).not.toContain("tool_targets");
  const failed = await runConfiguredReviews(
    reviewInput,
    new Map(),
    new FakeRunner([
      { ...result, text: "invalid", tool_targets: [], tool_targets_truncated: false },
      new RunFailure("runner failure", {
        usage: result.usage,
        steps: 1,
        tool_targets: [{ name: "read", path: "caller.ts" }],
      }),
    ]),
    [{ source: "correctness", model: "m", variant: "medium" }],
    undefined,
    { profile: profile(), exactChunks: [chunk] },
  );
  expect(failed.instances?.[0]).toMatchObject({
    read_targets: { caller: 1, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
    read_targets_incomplete: true,
  });
});
