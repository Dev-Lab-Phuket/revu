import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { planText, runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { chunkReviewInput } from "../src/input/chunk.ts";
import { git, prepareBranchInput } from "../src/input/git.ts";
import type { PreparedPrInput } from "../src/input/pr.ts";
import type { Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";

const context: ContextProvider = {
  name: "offline",
  toolHints: () => "",
  riskReport: async () => ({ status: "unavailable", summary: "unavailable", entries: [] }),
  excerpt: async () => "",
  check: async () => ({ ok: true, detail: "offline" }),
};
const runner: Runner = {
  name: "offline",
  signature: async () => "b".repeat(64),
  check: async () => ({ ok: true, detail: "offline" }),
  run: async () => ({
    text: "```json\n[]\n```",
    tokens_est: 0,
    steps: 1,
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
  }),
};

for (const [mode, classification] of [
  ["branch", "source"],
  ["branch", "mixed"],
  ["pr", "source"],
  ["pr", "mixed"],
] as const) {
  test(`${mode} human ${classification} plan counts routed tasks without changing protocol plan bytes`, async () => {
    const repo = await mkdtemp(join(tmpdir(), "revu-plan-text-"));
    const state = await StateDb.open(":memory:");
    try {
      await git(repo, ["init", "-b", "main"]);
      await git(repo, ["config", "user.email", "test@example.invalid"]);
      await git(repo, ["config", "user.name", "Test"]);
      await git(repo, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
      const files = classification === "mixed" ? ["a.ts", "a.test.ts"] : ["a.ts"];
      for (const file of files) await Bun.write(join(repo, file), "export const value = 1;\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "base"]);
      for (const file of files) await Bun.write(join(repo, file), "export const value = 2;\n");
      await git(repo, ["commit", "-am", "head"]);
      const input = await prepareBranchInput(repo, "HEAD~1");
      const chunks = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 1200 });
      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.chunk.classification).toBe(classification);
      const human: string[] = [];
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        documentation: { enabled: false },
        review: { gate: "off", walkthrough: false, second_sample: "risk" },
      });
      const common = {
        repo,
        state,
        runner,
        context,
        config,
        noCache: true,
        runId: `plan-text-${mode}-${classification}`,
        stderr: (line: string) => human.push(line),
      };
      if (mode === "branch") {
        await runLocalReview({ ...common, mode, preparedInput: input, exactChunks: chunks });
      } else {
        const preparedInput: PreparedPrInput = {
          ...input,
          mode: "pr",
          pr: 1,
          scope: "full",
          full_added_lines: new Map(input.hunks.map((hunk) => [hunk.file, hunk.added_lines ?? []])),
          target_base_sha: input.base_sha,
        };
        await runPrReview({
          ...common,
          number: 1,
          dryRun: true,
          preparedInput,
          exactChunks: chunks,
          provider: { name: "offline" } as VcsProvider,
        });
      }
      const text = human.find((line) => line.startsWith("Plan: profile"));
      expect(text).toContain("routed tasks: correctness 2");
      expect(text).not.toContain("sample(s)");
      expect(text).toContain("→ 2 review runs + verify");
      expect(state.getRun(`plan-text-${mode}-${classification}`)).toMatchObject({
        status: "completed",
        successful: 2,
        failed: 0,
      });
      const started = state
        .listOutputEvents(`plan-text-${mode}-${classification}`)
        .map(({ event }) => event)
        .find((event) => event.type === "run.started");
      expect(started?.type).toBe("run.started");
      if (started?.type !== "run.started") throw new Error("missing run.started");
      expect(JSON.stringify(started.plan)).toBe(
        JSON.stringify({
          chunks: 1,
          reviewers: ["correctness"],
          samples: { correctness: 1, guidelines: 1, security: 1 },
          review_runs: 2,
        }),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
}

test("human plan counts each routed reviewer independently, not profile samples or guard reservations", () => {
  expect(
    planText(
      "standard",
      "default",
      {
        chunks: 3,
        reviewers: ["correctness", "guidelines"],
        reviewRuns: 8,
        runnable: [
          ...Array.from({ length: 5 }, () => ({ reviewer: "correctness" })),
          { reviewer: "guidelines" },
        ],
      },
      undefined,
    ),
  ).toBe(
    "Plan: profile standard (default), 3 chunks, 2 reviewers, routed tasks: correctness 5, guidelines 1, cap: varies → 8 review runs + verify",
  );
});

test("PR final human plan has an empty reviewer roster for a trivial dependency-only PR", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-empty-plan-"));
  const state = await StateDb.open(":memory:");
  try {
    await git(repo, ["init", "-b", "main"]);
    await git(repo, ["config", "user.email", "test@example.invalid"]);
    await git(repo, ["config", "user.name", "Test"]);
    await git(repo, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
    await Bun.write(
      join(repo, "package.json"),
      JSON.stringify({ dependencies: { example: "1.0.0" } }, null, 2),
    );
    await Bun.write(join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }, null, 2));
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "base"]);
    await Bun.write(
      join(repo, "package.json"),
      JSON.stringify({ dependencies: { example: "1.0.1" } }, null, 2),
    );
    await Bun.write(
      join(repo, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2),
    );
    await git(repo, ["commit", "-am", "head"]);
    const input = await prepareBranchInput(repo, "HEAD~1");
    const preparedInput: PreparedPrInput = {
      ...input,
      mode: "pr",
      pr: 1,
      scope: "full",
      full_added_lines: new Map(input.hunks.map((hunk) => [hunk.file, hunk.added_lines ?? []])),
      target_base_sha: input.base_sha,
    };
    const human: string[] = [];
    await runPrReview({
      repo,
      state,
      runner,
      context,
      number: 1,
      dryRun: true,
      noCache: true,
      runId: "empty-plan",
      preparedInput,
      provider: { name: "offline" } as VcsProvider,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        documentation: { enabled: false },
        review: { reviewers: ["correctness"], escalate_on_risk: false, gate: "off", walkthrough: false },
      }),
      stderr: (line) => human.push(line),
    });
    expect(human.find((line) => line.startsWith("Plan: profile"))).toBe(
      "Plan: profile standard (selected by global: standard; high risk entries: 0), scope full (unknown): 1 of 1 files, 0 chunks, 0 reviewers, routed tasks: none, cap: 45 turns / 300 s → 0 review runs + verify",
    );
    const started = state
      .listOutputEvents("empty-plan")
      .map(({ event }) => event)
      .find((event) => event.type === "run.started");
    expect(started?.type).toBe("run.started");
    if (started?.type !== "run.started") throw new Error("missing run.started");
    expect(JSON.stringify(started.plan)).toBe(
      JSON.stringify({
        chunks: 0,
        reviewers: ["correctness"],
        samples: { correctness: 1, guidelines: 1, security: 1 },
        review_runs: 0,
      }),
    );
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);
