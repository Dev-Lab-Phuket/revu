import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { ConfigSchema } from "../src/config.ts";
import { RunFailure, type RunOptions, type RunResult, type Runner } from "../src/runner/runner.ts";
import { parseFindings, runCorrectnessReview } from "../src/stages/review.ts";
import { StateDb } from "../src/state/db.ts";

const finding = {
  id: randomUUID(),
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "a.ts",
  line: 1,
  title: "Bug",
  body: "Body",
  confidence: 0.9,
  verdict: "n/a",
};
const json = JSON.stringify([finding]);
const localJson = JSON.stringify([{ ...finding, line: 2 }]);
const guidelineJson = JSON.stringify([{ ...finding, source: "guidelines", kind: "rule-violation" }]);

class FakeRunner implements Runner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  constructor(private outputs: (string | Error)[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    const inventory = opts.agent === "verifier" && opts.prompt.startsWith("# Documentation inventory");
    const verifier = opts.agent === "verifier";
    const out = inventory
      ? inventoryOutput(opts.prompt)
      : verifier
        ? verifierOutput(opts.prompt)
        : (this.outputs.shift() ?? "[]");
    if (out instanceof Error) throw out;
    return {
      text: verifier ? out : correctnessOutput(opts.prompt, out),
      tokens_est: 1,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      usageComplete: true,
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

class InventoryFailureRunner extends FakeRunner {
  private inventoryCalls = 0;
  override async run(opts: RunOptions): Promise<RunResult> {
    if (
      opts.agent === "verifier" &&
      opts.prompt.startsWith("# Documentation inventory") &&
      ++this.inventoryCalls === 1
    ) {
      this.calls.push(opts);
      throw new RunFailure("inventory failed", {
        usage: { input: 3, cache_read: 0, cache_write: 0, output: 2, reasoning: 0, turns: 1 },
        steps: 1,
        usageComplete: true,
      });
    }
    return super.run(opts);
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

function inventoryOutput(prompt: string): string {
  return JSON.stringify(
    [...new Set(prompt.match(/documentation-\d+/g) ?? [])].map((candidate_id) => ({
      candidate_id,
      classification: "repository_only",
      claims: [],
    })),
  );
}

function verifierOutput(prompt: string): string {
  const ids = [...new Set(prompt.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) ?? [])];
  const documentation = documentationCandidates(prompt);
  return JSON.stringify(
    ids.map((id, index) => {
      const candidate = documentation[index];
      return {
        id,
        verdict: "real",
        line: 2,
        reason: "verified",
        ...(candidate
          ? {
              reason_source: candidate.classification === "repository_only" ? "repository" : "documentation",
              evidence_claims: [],
              documentation: { ...candidate, claims: [] },
            }
          : {}),
      };
    }),
  );
}

function documentationCandidates(
  prompt: string,
): { candidate_id: string; group_id: string; classification: string }[] {
  const candidates = [...prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)].filter((match) =>
    /^documentation-\d+$/.test(match[1] ?? ""),
  );
  const groups = [...prompt.matchAll(/"group_id"\s*:\s*"([^"\n]+)/g)].map((match) => match[1]);
  return candidates.flatMap((match, index) => {
    const candidate_id = match[1] ?? "";
    const group_id = groups[index];
    const classification =
      prompt
        .slice(match.index ?? 0, (match.index ?? 0) + 300)
        .match(/"classification"\s*:\s*"([^"]+)/)?.[1] ?? "unknown";
    return group_id ? [{ candidate_id, group_id, classification }] : [];
  });
}

describe("phase 1C finding parser", () => {
  test("parses raw and fenced arrays", () => {
    expect(parseFindings(correctnessOutput("## Role instructions: correctness", json))).toHaveLength(1);
    expect(
      parseFindings(
        correctnessOutput("## Role instructions: correctness", `${tick()}json\n${json}\n${tick()}`),
      ),
    ).toHaveLength(1);
  });
  test("rejects prose, multiple fences, schema, path, line, confidence, source errors", () => {
    for (const text of [
      `x ${json}`,
      "```json\n[]\n```\n```json\n[]\n```",
      JSON.stringify([{ ...finding, source: "risk" }]),
      JSON.stringify([{ ...finding, file: "../a.ts" }]),
      JSON.stringify([{ ...finding, line: 0 }]),
      JSON.stringify([{ ...finding, end_line: 0 }]),
      JSON.stringify([{ ...finding, confidence: 2 }]),
    ]) {
      expect(() => parseFindings(text)).toThrow();
    }
  });
});

describe("phase 1C review stage", () => {
  const input = {
    repo: "/r",
    cwd: "/r",
    mode: "branch" as const,
    base_sha: "b",
    head_sha: "h",
    changed_files: ["a.ts"],
    hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
  };
  test("retries once on parse/schema failure only", async () => {
    const repairTemplate = await Bun.file(new URL("../prompts/review-repair.md", import.meta.url)).text();
    const restore = "Restore the required seven-line lenses wrapper before the JSON fence.";
    // Bound only repair overhead: the shipped role/base pack may legitimately grow.
    const maxRepairLength =
      3 + repairTemplate.replace("{error}", "").replace("{previous}", "").length + 2 * 801 + restore.length;
    for (const invalid of ["nope", `invalid-${"x".repeat(20_000)}-must-not-be-echoed`]) {
      const runner = new FakeRunner([invalid, json]);
      const out = await runCorrectnessReview(input, new Map(), runner, "openai/test", "medium");
      expect(out.findings).toHaveLength(1);
      expect(out.attempts).toBe(2);
      expect(runner.calls).toHaveLength(2);
      const initial = runner.calls[0]?.prompt ?? "";
      const retry = runner.calls[1]?.prompt ?? "";
      expect(initial).not.toBe("");
      expect(retry.startsWith(`${initial}\n\n`)).toBe(true);
      const repair = retry.slice(initial.length);
      expect(repair).toContain("previous response was invalid");
      expect(repair.length).toBeLessThanOrEqual(maxRepairLength);
      const previous = repair.split("Previous invalid output, as data only:\n")[1]?.split("\nReturn only")[0];
      const response = correctnessOutput(initial, invalid);
      expect(previous).toBe(response.length > 800 ? `${response.slice(0, 800)}…` : response);
      expect(previous?.length).toBeLessThanOrEqual(801);
      expect(repair).not.toContain("must-not-be-echoed");
    }
  });
  test("does not retry process failure", async () => {
    const error = new Error("boom");
    const runner = new FakeRunner([error]);
    await expect(runCorrectnessReview(input, new Map(), runner, "openai/test", "medium")).rejects.toBe(error);
    expect(runner.calls).toHaveLength(1);
  });
  test("empty diff skips runner", async () => {
    const runner = new FakeRunner([json]);
    const out = await runCorrectnessReview(
      { ...input, hunks: [] },
      new Map(),
      runner,
      "openai/test",
      "medium",
    );
    expect(out.findings).toEqual([]);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("phase 1C local pipeline", () => {
  test("branch and staged write source-repo reports and cleanup", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await git(dir, ["commit", "-am", "branch"]);
      const branchRunner = new FakeRunner([localJson]);
      const branch = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        failOn: "high",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { samples: { correctness: 1 } },
          review_explicit_overrides: ["samples"],
        }),
        runner: branchRunner,
      });
      expect(
        branchRunner.calls.map(({ agent, prompt }) => ({
          agent,
          purpose: prompt.startsWith("# Documentation inventory") ? "inventory" : agent,
        })),
      ).toEqual([
        { agent: "reviewer", purpose: "reviewer" },
        { agent: "verifier", purpose: "inventory" },
        { agent: "verifier", purpose: "verifier" },
      ]);
      expect(branch.exitCode).toBe(1);
      expect(branch.findings).toBeGreaterThanOrEqual(1);
      expect(branch.reportPath.startsWith(join(dir, ".revu", "reports"))).toBe(true);
      expect(await readFile(branch.reportPath, "utf8")).toContain("revu branch report");
      expect(await readFile(branch.reportPath, "utf8")).toContain("Bug");
      expect(await readFile(join(dir, ".revu", ".gitignore"), "utf8")).toBe("reports/\n");
      await writeFile(
        join(dir, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: a.ts\n      instructions: staged rule\n",
      );
      await git(dir, ["add", ".coderabbit.yaml"]);
      const runner = new FakeRunner([localJson]);
      const staged = await runLocalReview({
        mode: "staged",
        repo: dir,
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner,
      });
      expect(staged.exitCode).toBe(0);
      expect(runner.calls[0]?.prompt).toContain("Role instructions: correctness");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("triage preserves ordinary findings without verifier documentation", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await git(dir, ["commit", "-am", "branch"]);
      const runner = new FakeRunner([localJson]);
      const result = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        profile: "triage",
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner,
      });
      expect(result.findings).toBeGreaterThanOrEqual(1);
      expect(runner.calls.map((call) => call.agent)).toEqual(["reviewer"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("runtime-only revu shadow preserves AGENTS guidelines; no-source skips and logs", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "AGENTS.md"), "Review changed files for local conventions.\n");
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: standard\n");
      await git(dir, ["add", "AGENTS.md", ".revu.yaml"]);
      await git(dir, ["commit", "-m", "agents"]);
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await git(dir, ["commit", "-am", "branch"]);
      const withAgents = new FakeRunner([json, guidelineJson]);
      await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { samples: { correctness: 1 } },
          review_explicit_overrides: ["samples"],
        }),
        runner: withAgents,
      });
      expect(withAgents.calls.filter((call) => call.agent !== "verifier").map((call) => call.agent)).toEqual([
        "reviewer",
        "reviewer",
      ]);
      expect(withAgents.calls[1]?.prompt).toContain("Role instructions: guidelines");
      const logs: string[] = [];
      const withoutAgents = new FakeRunner([json]);
      await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { agents_md_rules: false, samples: { correctness: 1 } },
          review_explicit_overrides: ["samples"],
        }),
        runner: withoutAgents,
        stdout: (line) => logs.push(line),
      });
      expect(
        withoutAgents.calls.filter((call) => call.agent !== "verifier").map((call) => call.agent),
      ).toEqual(["reviewer"]);
      expect(logs).toContain("Reviewer guidelines skipped: 1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("non-abort runner failure resolves partial and cleans worktree", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await git(dir, ["commit", "-am", "branch"]);
      const result = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { samples: { correctness: 1 } },
          review_explicit_overrides: ["samples"],
        }),
        runner: new FakeRunner([new Error("boom")]),
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect((await gitOut(dir, ["worktree", "list"])).split(/\r?\n/)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  for (const classification of ["unknown", "external"]) {
    test(`${classification} documentation inventory completes local review without qualifying the candidate`, async () => {
      const dir = await repo();
      const state = await StateDb.open(":memory:");
      const events: string[] = [];
      class UnknownInventoryRunner extends FakeRunner {
        override async run(opts: RunOptions): Promise<RunResult> {
          const result = await super.run(opts);
          if (opts.agent === "verifier" && opts.prompt.startsWith("# Documentation inventory")) {
            result.text = JSON.stringify(
              JSON.parse(result.text).map((item: { candidate_id: string }) => ({
                ...item,
                classification,
                claims:
                  classification === "external"
                    ? [
                        {
                          field: "body",
                          start: 0,
                          end: 1,
                          assertion: "B",
                          library: "zod",
                          api: "parse",
                        },
                      ]
                    : [],
              })),
            );
          }
          return result;
        }
      }
      try {
        await writeFile(join(dir, "a.ts"), "one\ntwo\n");
        await git(dir, ["commit", "-am", "branch"]);
        const result = await runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo: dir,
          runId: "local-documentation-unknown",
          outputFormat: "stream-json",
          stdout: (line) => events.push(line),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            documentation: { enabled: true },
            review: { reviewers: ["correctness"], samples: { correctness: 1 } },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner: new UnknownInventoryRunner([localJson]),
          state,
        });
        const humanLines: string[] = [];
        await runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo: dir,
          runId: "local-documentation-unknown-text",
          outputFormat: "text",
          stderr: (line) => humanLines.push(line),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            documentation: { enabled: true },
            review: { reviewers: ["correctness"], samples: { correctness: 1 } },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner: new UnknownInventoryRunner([localJson]),
          state,
          fresh: true,
        });
        expect(
          humanLines.some(
            (line) =>
              line ===
              `Documentation qualification suppressed 1 candidate finding(s): ${classification === "external" ? "package_not_approved" : "unknown"}.`,
          ),
        ).toBeTrue();
        expect(result.exitCode).toBe(0);
        expect(state.getRun("local-documentation-unknown")).toMatchObject({ status: "completed", failed: 0 });
        const updates = events
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "documentation.updated");
        expect(updates.at(-1)?.documentation.diagnostics).toMatchObject({
          inventory_complete: false,
          task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
          candidates: { unknown: 1 },
          suppressed_candidates: 1,
        });
        expect(JSON.parse(events.at(-1) ?? "{}")).toMatchObject({
          type: "run.completed",
          exit_code: 0,
        });
      } finally {
        state.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  test("failed documentation inventory makes local completion partial", async () => {
    const dir = await repo();
    const state = await StateDb.open(":memory:");
    const events: string[] = [];
    try {
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await git(dir, ["commit", "-am", "branch"]);
      const result = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        runId: "local-documentation-failure",
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          github: { approve: "shadow" },
          documentation: { enabled: true },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new InventoryFailureRunner([localJson]),
        state,
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial", findings: 1 });
      expect(state.getRun("local-documentation-failure")).toMatchObject({
        status: "partial",
        planned: 3,
        completed: 3,
        successful: 2,
        failed: 1,
        tokens_input: 3,
        tokens_output: 2,
      });
      expect(JSON.parse(events.at(-1) ?? "{}")).toMatchObject({
        type: "run.completed",
        status: "partial",
        exit_code: 2,
        stats: {
          task_counts: { planned: 3, completed: 3, successful: 2, failed: 1 },
          tokens_input: 3,
          tokens_output: 2,
          approval: {
            mode: "shadow",
            decision: "not_eligible",
            reason: "run_partial",
            blocking: 0,
          },
        },
      });
    } finally {
      state.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("empty diff writes empty report", async () => {
    const dir = await repo();
    try {
      const result = await runLocalReview({
        mode: "branch",
        ref: "HEAD",
        repo: dir,
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner: new FakeRunner([json]),
      });
      expect(result.findings).toBe(0);
      expect(await readFile(result.reportPath, "utf8")).toContain("No findings.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("JSON marks files without selected hunks as nothing reviewed", async () => {
    const dir = await repo();
    const output: string[] = [];
    const runner = new FakeRunner([]);
    try {
      const input = { ...preparedInput(dir, dir), base_sha: "HEAD", head_sha: "HEAD", hunks: [] };
      expect(input.changed_files).toEqual(["a.ts"]);
      const result = await runLocalReview({
        mode: "branch",
        repo: dir,
        preparedInput: input,
        outputFormat: "json",
        stdout: (line) => output.push(line),
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner,
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(output[0] ?? "{}")).toMatchObject({
        reviewed_files: 0,
        nothing_reviewed: true,
        findings: [],
      });
      expect(runner.calls).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const refused of [false, true]) {
    test(`JSON with selected hunks preserves coverage fields absent (${refused ? "refused" : "completed"})`, async () => {
      const dir = await repo();
      const output: string[] = [];
      const runner = new FakeRunner([]);
      try {
        await writeFile(join(dir, "a.ts"), "one\ntwo\n");
        await git(dir, ["commit", "-am", "branch"]);
        const result = await runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo: dir,
          outputFormat: "json",
          stdout: (line) => output.push(line),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            review: {
              reviewers: ["correctness"],
              samples: { correctness: 2 },
              max_planned_runs: refused ? 1 : 40,
            },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner,
          context: {
            name: "fake",
            toolHints: () => "",
            riskReport: async () => ({ status: "ok", summary: "", entries: [] }),
            excerpt: async () => "",
            check: async () => ({ ok: true, detail: "ok" }),
          },
        });
        expect(result.exitCode).toBe(refused ? 2 : 0);
        const final = JSON.parse(output[0] ?? "{}");
        expect(final.findings).toEqual([]);
        expect(final).not.toHaveProperty("reviewed_files");
        expect(final).not.toHaveProperty("nothing_reviewed");
        if (refused) expect(runner.calls).toHaveLength(0);
        else expect(runner.calls.some((call) => call.agent === "reviewer")).toBeTrue();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
  test("report preserves markdown body and keeps reports ignored once", async () => {
    const dir = await repo();
    const body = "Line 1\n\t- **markdown** stays";
    try {
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await git(dir, ["commit", "-am", "branch"]);
      const first = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner: new FakeRunner([JSON.stringify([{ ...finding, line: 2, body }]), "[]"]),
      });
      const second = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner: new FakeRunner([JSON.stringify([{ ...finding, line: 2, body }]), "[]"]),
      });
      expect(await readFile(first.reportPath, "utf8")).toContain(body);
      expect(await readFile(join(dir, ".revu", ".gitignore"), "utf8")).toBe("reports/\n");
      expect(second.reportPath).toContain(".revu/reports");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("local static stage projects default checks without OSV network", async () => {
  const dir = await repo();
  try {
    const output: string[] = [];
    let network = 0;
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      ref: "HEAD",
      outputFormat: "json",
      stdout: (line) => output.push(line),
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      runner: new FakeRunner([]),
      staticOptions: {
        osvTransport: async () => {
          network++;
          return new Response("{}");
        },
      },
    });
    const final = JSON.parse(output.at(-1) ?? "{}") as { stats?: { static_checks?: unknown[] } };
    expect(result.exitCode).toBe(0);
    expect(network).toBe(0);
    expect(final.stats?.static_checks).toEqual(expect.any(Array));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an oversized migration snapshot does not make a successful local branch review partial", async () => {
  const dir = await repo();
  try {
    await mkdir(join(dir, "migrations"));
    const snapshot = "migrations/.snapshot-axis.json";
    await writeFile(join(dir, snapshot), JSON.stringify({ schema: "x".repeat(2 * 1024 * 1024) }));
    await writeFile(join(dir, "a.ts"), "one\ntwo\n");
    await git(dir, ["add", "a.ts", snapshot]);
    await git(dir, ["commit", "-m", "change source and regenerate snapshot"]);
    const runner = new FakeRunner([]);
    const output: string[] = [];
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      ref: "HEAD~1",
      outputFormat: "stream-json",
      stdout: (line) => output.push(line),
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      runner,
    });
    const completed = output
      .map((line) => JSON.parse(line) as { type: string; stats?: { static_checks?: unknown[] } })
      .find((event) => event.type === "run.completed");
    expect(result.exitCode).toBe(0);
    expect(result.runStatus).not.toBe("partial");
    expect(completed?.stats?.static_checks).toContainEqual({
      tool: "config-syntax",
      status: "skipped",
      detail: "no supported changed files; coverage exclusions: generated=1",
      findings_n: 0,
    });
    const reviewers = runner.calls.filter((call) => call.agent === "reviewer");
    expect(reviewers.length).toBeGreaterThan(0);
    expect(reviewers.every((call) => !call.prompt.includes(snapshot))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("local OSV static check emits bounded coverage without model work", async () => {
  const dir = await repo();
  try {
    await writeFile(join(dir, "package-lock.json"), lockfile());
    await git(dir, ["add", "package-lock.json"]);
    await git(dir, ["commit", "-m", "lock"]);
    const output: string[] = [];
    const calls: { url: string; body?: string }[] = [];
    const runner = new FakeRunner([]);
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      ref: "HEAD~1",
      outputFormat: "stream-json",
      stdout: (line) => output.push(line),
      runner,
      config: ConfigSchema.parse({ hindsight: { enabled: false }, checks: { osv_packages: ["pkg"] } }),
      staticOptions: {
        osvTransport: async (url, init) => {
          const body = typeof init?.body === "string" ? init.body : undefined;
          calls.push({ url: String(url), ...(body ? { body } : {}) });
          return String(url).endsWith("querybatch")
            ? new Response(JSON.stringify({ results: [{ vulns: [{ id: "OSV-1" }] }] }))
            : new Response(JSON.stringify({ id: "OSV-1" }));
        },
      },
    });
    const events = output.map(
      (line) =>
        JSON.parse(line) as {
          type: string;
          stats?: {
            static_checks?: Array<{ tool: string; status: string; findings_n: number }>;
            tokens_est?: number;
            cost_usd?: number;
          };
        },
    );
    const completed = events.find((event) => event.type === "run.completed");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toContain("/v1/querybatch");
    expect(calls[1]?.url).toContain("/v1/vulns/OSV-1");
    expect(
      calls.every(
        (call) => !JSON.stringify(call).includes(dir) && !JSON.stringify(call).includes("package-lock"),
      ),
    ).toBe(true);
    expect(completed?.stats?.static_checks?.find((check) => check.tool === "osv")).toMatchObject({
      status: "ok",
      findings_n: 1,
    });
    expect(completed?.stats?.tokens_est).toBe(0);
    expect(completed?.stats?.cost_usd).toBe(0);
    expect(runner.calls).toHaveLength(0);
    expect(await readFile(result.reportPath, "utf8")).toContain("## Static checks");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed OSV coverage makes a dependency-only local review partial", async () => {
  const dir = await repo();
  try {
    await writeFile(join(dir, "package-lock.json"), lockfile());
    await git(dir, ["add", "package-lock.json"]);
    await git(dir, ["commit", "-m", "lock"]);
    const output: string[] = [];
    const runner = new FakeRunner([]);
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      ref: "HEAD~1",
      outputFormat: "stream-json",
      stdout: (line) => output.push(line),
      runner,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        github: { approve: "live" },
        checks: { osv_packages: ["pkg"] },
      }),
      staticOptions: { osvTransport: async () => new Response("{}") },
    });
    const completed = output
      .map(
        (line) =>
          JSON.parse(line) as {
            type: string;
            status?: string;
            stats?: {
              approval?: { mode: string; decision: string; reason: string; blocking: number };
              static_checks?: Array<{ tool: string; status: string }>;
            };
          },
      )
      .find((event) => event.type === "run.completed");
    expect(result.exitCode).toBe(2);
    expect(result.runStatus).toBe("partial");
    expect(completed?.status).toBe("partial");
    expect(completed?.stats?.static_checks?.find((check) => check.tool === "osv")?.status).toBe("failed");
    expect(completed?.stats?.approval).toEqual({
      mode: "live",
      decision: "live_blocked",
      reason: "live_unsupported",
      blocking: 0,
    });
    expect(runner.calls).toHaveLength(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("custom agents resolve from prepared input, route independently, and guard runs", async () => {
  const dir = await repo();
  const prepared = await mkdtemp(join(tmpdir(), "revu-prepared-"));
  try {
    await writeFile(
      join(dir, ".revu.yaml"),
      "revu:\n  agents:\n    - name: Prepared\n      file: agent.md\n    - name: Missing\n      file: missing.md\n",
    );
    await writeFile(join(dir, "agent.md"), "caller instructions");
    await writeFile(join(prepared, "agent.md"), "prepared instructions");
    await writeFile(join(prepared, "a.ts"), "one\ntwo\n");
    const input = preparedInput(dir, prepared);
    const runner = new FakeRunner([guidelineJson]);
    const customOnlyConfig = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], max_planned_runs: 4 },
      review_explicit_overrides: ["reviewers"],
    });
    customOnlyConfig.review.reviewers = [];
    const result = await runLocalReview({
      mode: "branch",
      repo: dir,
      preparedInput: input,
      config: customOnlyConfig,
      runner,
    });
    const reviewCalls = runner.calls.filter((call) => call.agent === "reviewer");
    expect(reviewCalls).toHaveLength(1);
    expect(reviewCalls[0]?.prompt).toContain("## Custom agent instructions");
    expect(reviewCalls[0]?.prompt).toContain("prepared instructions");
    expect(reviewCalls[0]?.prompt).not.toContain("caller instructions");
    expect(await readFile(result.reportPath, "utf8")).toContain("guidelines");

    const logs: string[] = [];
    await runLocalReview({
      mode: "branch",
      repo: dir,
      preparedInput: input,
      config: customOnlyConfig,
      runner: new FakeRunner([guidelineJson]),
      stdout: (line) => logs.push(line),
    });
    expect(logs).toContain("Custom agent Missing skipped: agent file is missing");

    await writeFile(
      join(dir, ".revu.yaml"),
      "revu:\n  agents:\n    - name: One\n      instructions: first\n    - name: Two\n      instructions: second\n",
    );
    const refusedRunner = new FakeRunner([]);
    const guardConfig = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], max_planned_runs: 1 },
      review_explicit_overrides: ["reviewers"],
    });
    guardConfig.review.reviewers = [];
    const refused = await runLocalReview({
      mode: "branch",
      repo: dir,
      preparedInput: input,
      config: guardConfig,
      runner: refusedRunner,
    });
    expect(refused).toMatchObject({ exitCode: 2, plannedRuns: 4, maxPlannedRuns: 1 });
    expect(refusedRunner.calls).toHaveLength(0);

    await writeFile(join(dir, ".revu.yaml"), "revu: {}\n");
    const absentRunner = new FakeRunner([json]);
    await runLocalReview({
      mode: "branch",
      profile: "triage",
      repo: dir,
      preparedInput: input,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"], max_planned_runs: 4 },
        review_explicit_overrides: ["reviewers"],
      }),
      runner: absentRunner,
    });
    expect(absentRunner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
  } finally {
    await rm(prepared, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

function lockfile(): string {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": {},
      "node_modules/pkg": {
        version: "1.2.3",
        resolved: "https://registry.npmjs.org/pkg/-/pkg-1.2.3.tgz",
      },
    },
  });
}

test.skipIf(Bun.env.REVU_LIVE !== "1")(
  "live isolated correctness smoke",
  async () => {
    const dir = await repo();
    try {
      await writeFile(
        join(dir, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: a.ts\n      instructions: >-\n        You must report the seeded bug: isAdult returns age < 18, reversed from its name.\n",
      );
      await git(dir, ["add", ".coderabbit.yaml"]);
      await git(dir, ["commit", "-m", "rules"]);
      await writeFile(join(dir, "a.ts"), "export function isAdult(age: number) { return age < 18; }\n");
      await git(dir, ["commit", "-am", "bug"]);
      const result = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: dir,
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      });
      expect(result.reportPath).toContain(".revu/reports");
      expect(result.findings).toBeGreaterThan(0);
      await access(result.reportPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  120_000,
);

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "revu-1c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@example.com"]);
  await git(dir, ["config", "user.name", "A"]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}

function preparedInput(repo: string, cwd: string) {
  return {
    repo,
    cwd,
    mode: "branch" as const,
    base_sha: "base",
    head_sha: "head",
    changed_files: ["a.ts"],
    hunks: [
      { file: "a.ts", text: "@@ -1 +1,2 @@\n+one\n+two", new_start: 1, new_lines: 2, added_lines: [1, 2] },
    ],
    cleanup: async () => {},
  };
}
async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(stderr);
}

async function gitOut(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trimEnd();
}

function tick() {
  return String.fromCharCode(96).repeat(3);
}
