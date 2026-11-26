import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { runRunsInspectCommand } from "../src/cli/runs-inspect.ts";
import { ConfigSchema } from "../src/config.ts";
import { LearningStore } from "../src/memory/learnings.ts";
import {
  DEBUG_ARTIFACT_WARNING,
  DEBUG_PROMPT_MAX_BYTES,
  DEBUG_RUN_MAX_BYTES,
  createDebugArtifactSink,
} from "../src/output/debug-artifacts.ts";
import type { RunOptions, Runner } from "../src/runner/runner.ts";
import { appendRoleInstructions, cacheAffinityKey, runConfiguredReviews } from "../src/stages/review.ts";
import { StateDb } from "../src/state/db.ts";
import type { ReviewInput } from "../src/types.ts";

const source: ReviewInput = {
  repo: "/r",
  cwd: "/r",
  mode: "branch",
  base_sha: "b",
  head_sha: "h",
  changed_files: ["a.ts"],
  hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
};
const routing = { reviewTests: "full" as const, correctnessTestsModel: "m" };
const valid = [
  "<!-- lenses -->",
  ...[
    "contracts",
    "lifecycle",
    "error flow",
    "placeholders/drift",
    "persistence",
    "concurrency/ordering",
    "inputs and boundaries",
  ].map((lens) => `${lens}: checked, none`),
  "<!-- /lenses -->",
  "[]",
].join("\n");

test("passive sink captures dispatched role-appended initial and repair prompts; opt-out is identical", async () => {
  const execute = async (capture?: (item: { task_id: string; attempt: number; prompt: string }) => void) => {
    const calls: RunOptions[] = [];
    let promptWarnings = 0;
    let outputWarnings = 0;
    const runner: Runner = {
      name: "fake",
      async check() {
        return { ok: true, detail: "offline" };
      },
      async run(options) {
        calls.push(options);
        return {
          text: calls.length === 1 ? "invalid" : valid,
          tokens_est: 1,
          steps: 1,
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
        };
      },
    };
    const out = await runConfiguredReviews(
      source,
      new Map(),
      runner,
      [{ source: "correctness", model: "m", variant: "high", required: true }],
      undefined,
      {
        routing,
        assemblePack: async () => "PACK",
        onApplicationPromptWarning: () => {
          promptWarnings++;
        },
        onReviewerOutputWarning: () => {
          outputWarnings++;
        },
        ...(capture ? { onApplicationPrompt: capture } : {}),
      },
    );
    return { calls, out, promptWarnings, outputWarnings };
  };
  const baseline = await execute();
  const captured: { task_id: string; attempt: number; prompt: string }[] = [];
  const enabled = await execute((item) => captured.push(item));
  expect(captured.map((item) => item.attempt)).toEqual([1, 2]);
  expect(captured[0]?.prompt).toBe(await appendRoleInstructions("PACK", "correctness"));
  expect(captured.map((item) => item.prompt)).toEqual(enabled.calls.map((item) => item.prompt));
  const stable = (calls: RunOptions[]) =>
    calls.map(({ signal: _signal, telemetry: _telemetry, ...options }) => options);
  expect(stable(enabled.calls)).toEqual(stable(baseline.calls));
  const failed = await execute(() => {
    throw new Error("secret exception");
  });
  expect(failed.promptWarnings).toBe(2);
  expect(failed.outputWarnings).toBe(0);
  expect(failed.out.complete).toBe(baseline.out.complete);
  expect(failed.out.task_counts).toEqual(baseline.out.task_counts);
  expect(failed.out.usage).toEqual(baseline.out.usage);
  expect(failed.out.findings).toEqual(baseline.out.findings);
});

test("private artifacts are lazy, redacted, byte bounded, exclusive and permission restricted", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "revu-diag-")));
  const warnings: string[] = [];
  try {
    const sink = createDebugArtifactSink({
      statePath: join(dir, "state.db"),
      runId: "run",
      warn: (text) => warnings.push(text),
    });
    expect(existsSync(sink.path)).toBe(false);
    sink.capture({ task_id: "task", attempt: 1, prompt: `Bearer secret-token ${"😀".repeat(400000)}` });
    const files = readdirSync(sink.path);
    const manifest = JSON.parse(
      readFileSync(
        join(sink.path, files.find((file) => file.endsWith(".json")) ?? "missing-manifest"),
        "utf8",
      ),
    );
    const artifact = readFileSync(join(sink.path, manifest.basename), "utf8");
    expect(artifact).not.toContain("secret-token");
    expect(manifest).toMatchObject({ redacted: true, truncated: true, exact: false, status: "captured" });
    expect(manifest.original_application_digest).not.toBe(manifest.artifact_digest);
    expect(Buffer.byteLength(artifact)).toBeLessThanOrEqual(DEBUG_PROMPT_MAX_BYTES);
    expect(artifact).not.toContain("�");
    expect(statSync(sink.path).mode & 0o777).toBe(0o700);
    for (const file of files) expect(statSync(join(sink.path, file)).mode & 0o777).toBe(0o600);
    const prior = artifact;
    sink.capture({ task_id: "task", attempt: 1, prompt: "overwrite" });
    expect(readFileSync(join(sink.path, manifest.basename), "utf8")).toBe(prior);
    expect(warnings).toEqual([DEBUG_ARTIFACT_WARNING]);
    const another = createDebugArtifactSink({
      statePath: join(dir, "state.db"),
      runId: "run",
      warn: (text) => warnings.push(text),
    });
    another.capture({ task_id: "other", attempt: 1, prompt: "no" });
    expect(readdirSync(sink.path)).toEqual(files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aggregate limit and unsafe destinations fail safely without exception contents", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "revu-diag-")));
  const warnings: string[] = [];
  try {
    const sink = createDebugArtifactSink({ statePath: join(dir, "state.db"), runId: "budget" });
    for (let i = 0; i < 20; i++)
      sink.capture({ task_id: `task${i}`, attempt: 1, prompt: "x".repeat(DEBUG_PROMPT_MAX_BYTES + 1) });
    expect(
      readdirSync(sink.path).reduce((sum, file) => sum + statSync(join(sink.path, file)).size, 0),
    ).toBeLessThanOrEqual(DEBUG_RUN_MAX_BYTES);
    const manifests = readdirSync(sink.path)
      .filter((file) => file.endsWith(".json"))
      .map((file) => JSON.parse(readFileSync(join(sink.path, file), "utf8")));
    expect(manifests.some((item) => item.status === "omitted")).toBe(true);
    const bad = createDebugArtifactSink({
      statePath: join(dir, "state.db"),
      runId: "../escape",
      warn: (text) => warnings.push(text),
    });
    bad.capture({ task_id: "task", attempt: 1, prompt: "secret" });
    symlinkSync(dir, join(dir, "link"));
    createDebugArtifactSink({
      statePath: join(dir, "link", "state.db"),
      runId: "linked",
      warn: (text) => warnings.push(text),
    }).capture({ task_id: "task", attempt: 1, prompt: "secret" });
    expect(warnings).toEqual([DEBUG_ARTIFACT_WARNING, DEBUG_ARTIFACT_WARNING]);
    expect(existsSync(join(dir, "diagnostics", "linked"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspection is metadata-only by default and explicitly includes existing capped responses", async () => {
  const state = await StateDb.open(":memory:");
  const text: string[] = [];
  try {
    state.startRun({ id: "inspect", repo: "owner/repo", mode: "branch" });
    state.putReviewerOutput("inspect", "task", {
      text: `PRIVATE RESPONSE ${"x".repeat(20000)}`,
      candidate_count: 0,
    });
    await runRunsInspectCommand({ state, runId: "inspect", stdout: (value) => text.push(value) });
    expect(text[0]).not.toContain("PRIVATE RESPONSE");
    expect(text[0]).toContain("input-not-recorded");
    await runRunsInspectCommand({
      state,
      runId: "inspect",
      includeOutput: true,
      stdout: (value) => text.push(value),
    });
    const output = JSON.parse(text[1] ?? "null");
    expect(output.reviewer_outputs.rows[0]).toMatchObject({
      task_id: "task",
      candidate_count: 0,
      truncated: true,
    });
    expect(output.reviewer_outputs.rows[0].text).toContain("PRIVATE RESPONSE");
    expect(
      (await runRunsInspectCommand({ state, runId: "missing", stdout: (value) => text.push(value) }))
        .exitCode,
    ).toBe(1);
    expect(text[2]).toContain("run-not-found");
  } finally {
    state.close();
  }
});

test("exact application artifact stays exact only when no redaction or omission occurred", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "revu-diag-")));
  try {
    const sink = createDebugArtifactSink({ statePath: join(dir, "state.db"), runId: "exact" });
    const prompt = "application prompt 😀";
    sink.capture({ task_id: "task", attempt: 2, prompt });
    const manifestFile = readdirSync(sink.path).find((file) => file.endsWith(".json")) ?? "missing-manifest";
    const manifest = JSON.parse(readFileSync(join(sink.path, manifestFile), "utf8"));
    expect(manifest).toMatchObject({ exact: true, redacted: false, truncated: false, attempt: 2 });
    expect(manifest.original_application_digest).toBe(manifest.artifact_digest);
    expect(readFileSync(join(sink.path, manifest.basename), "utf8")).toBe(prompt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("planted prompt leaf symlink is refused without touching target or writing manifest", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "revu-diag-")));
  try {
    const warnings: string[] = [];
    const sink = createDebugArtifactSink({
      statePath: join(dir, "state.db"),
      runId: "leaf",
      warn: (text) => warnings.push(text),
    });
    sink.capture({ task_id: "first", attempt: 1, prompt: "original" });
    const first = JSON.parse(
      readFileSync(
        join(sink.path, readdirSync(sink.path).find((file) => file.endsWith(".json")) ?? "missing-manifest"),
        "utf8",
      ),
    );
    const key = new Bun.CryptoHasher("sha256").update("planted").digest("hex");
    symlinkSync(join(sink.path, first.basename), join(sink.path, `${key}-1.prompt.txt`));
    sink.capture({ task_id: "planted", attempt: 1, prompt: "overwrite" });
    expect(readFileSync(join(sink.path, first.basename), "utf8")).toBe("original");
    expect(existsSync(join(sink.path, `${key}-1.json`))).toBe(false);
    expect(warnings).toEqual([DEBUG_ARTIFACT_WARNING]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture rejects attempts beyond the shared application attempt cap", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "revu-diag-")));
  try {
    const warnings: string[] = [];
    const sink = createDebugArtifactSink({
      statePath: join(dir, "state.db"),
      runId: "attempts",
      warn: (text) => warnings.push(text),
    });
    sink.capture({ task_id: "task", attempt: 3, prompt: "not a provider retry" });
    expect(existsSync(sink.path)).toBe(false);
    expect(warnings).toEqual([DEBUG_ARTIFACT_WARNING]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local application capture is opt-in, contains rendered positive learnings and preserves execution", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "revu-local-diag-")));
  const previousStatePath = process.env.REVU_STATE_PATH;
  const repo = join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "a.ts"), "one\ntwo\n");
  process.env.REVU_STATE_PATH = join(dir, "state.db");
  try {
    const learningStore = new LearningStore(join(dir, "learnings.yaml"));
    const learning = await learningStore.addLearning({
      kind: "rule",
      scope: "repo",
      pattern: "**",
      statement: "Report stale resource ownership after a replacement is installed.",
      source: { pr: 0, thread: "synthetic-positive-rule", author: "offline-test" },
    });
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "offline" },
      prices: { offline: { input: 1, output: 1 } },
      review: { reviewers: ["correctness"], samples: 1, gate: "off", walkthrough: false },
      review_explicit_overrides: ["reviewers", "samples"],
      profiles: { diagnostic: { reviewers: ["correctness"], samples: 1, verify: false } },
    });
    const finding = {
      id: "11111111-1111-4111-8111-111111111111",
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "a.ts",
      line: 2,
      title: "Stale resource owner",
      body: "The replaced resource still owns the active callback.",
      confidence: 1,
      verdict: "n/a",
    };
    class FakeRunner implements Runner {
      readonly name = "fake";
      readonly calls: RunOptions[] = [];
      async check() {
        return { ok: true, detail: "offline" };
      }
      async run(options: RunOptions) {
        this.calls.push(options);
        return {
          text: valid.replace(/\[\]$/, JSON.stringify([finding])),
          tokens_est: 2,
          steps: 1,
          usage: { input: 3, cache_read: 0, cache_write: 0, output: 2, reasoning: 0, turns: 1 },
          usageComplete: true,
        };
      }
    }
    const execute = async (runId: string, debugArtifacts?: boolean) => {
      const state = await StateDb.open(join(dir, `${runId}.db`));
      const runner = new FakeRunner();
      const warnings: string[] = [];
      try {
        const result = await runLocalReview({
          mode: "branch",
          repo,
          config,
          configDir: join(dir, "config"),
          profile: "diagnostic",
          runId,
          noCache: true,
          state,
          runner,
          learningStore,
          ...(debugArtifacts === undefined ? {} : { debugArtifacts }),
          preparedInput: {
            repo: "local/test",
            cwd: repo,
            mode: "branch",
            base_sha: "base",
            head_sha: "head",
            changed_files: ["a.ts"],
            hunks: [
              {
                file: "a.ts",
                text: readFileSync(new URL("./fixtures/local-cache.diff", import.meta.url), "utf8").trimEnd(),
                new_start: 1,
                new_lines: 2,
                added_lines: [2],
              },
            ],
            cleanup: async () => undefined,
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
          staticRunner: () => ({
            kind: "host",
            run: async () => ({ tool: "none", status: "skipped", findings: [] }),
          }),
          stdout: () => undefined,
          stderr: (text) => warnings.push(text),
          outputFormat: "json",
        });
        return { result, calls: runner.calls, run: state.getRun(runId), warnings };
      } finally {
        state.close();
      }
    };
    const baseline = await execute("default-off");
    const disabled = await execute("explicit-off", false);
    expect(existsSync(join(dir, "diagnostics"))).toBe(false);
    process.env.REVU_STATE_PATH = "relative-private-state.db";
    const unavailable = await execute("unavailable", true);
    expect(unavailable.warnings).toContain(DEBUG_ARTIFACT_WARNING);
    expect(unavailable.warnings.join("\n")).not.toContain("REVU_STATE_PATH");
    expect(unavailable.warnings.join("\n")).not.toContain("relative-private-state.db");
    expect(existsSync(join(dir, "diagnostics"))).toBe(false);
    process.env.REVU_STATE_PATH = join(dir, "state.db");
    const invalidId = await execute("invalid.id", true);
    expect(invalidId.warnings).toContain(DEBUG_ARTIFACT_WARNING);
    expect(existsSync(join(dir, "diagnostics"))).toBe(false);
    const enabled = await execute("enabled", true);
    const artifactPath = join(dir, "diagnostics", "enabled");
    const manifests = readdirSync(artifactPath)
      .filter((file) => file.endsWith(".json"))
      .map((file) => JSON.parse(readFileSync(join(artifactPath, file), "utf8")));
    expect(enabled.calls).toHaveLength(1);
    expect(manifests).toHaveLength(enabled.calls.length);
    expect(manifests[0]).toMatchObject({ run_id: "enabled", attempt: 1, exact: true, status: "captured" });
    const prompt = readFileSync(join(artifactPath, manifests[0].basename), "utf8");
    const dispatched = enabled.calls[0];
    if (!dispatched || typeof dispatched.prompt !== "string")
      throw new Error("Expected a dispatched reviewer application prompt");
    expect(prompt).toBe(dispatched.prompt);
    expect(prompt).toContain(`"id": "${learning.id}"`);
    expect(prompt).toContain(`"statement": "${learning.statement}"`);
    expect(prompt).toContain("team_guidance_context_only");
    expect(prompt).toContain("## Role instructions: correctness");
    expect(enabled.warnings).toContain(
      `Private debug artifacts (sensitive; capture may be unavailable): ${artifactPath}`,
    );
    expect(baseline.warnings).not.toContain(DEBUG_ARTIFACT_WARNING);
    expect(disabled.warnings).toEqual(baseline.warnings);
    // Fresh run IDs intentionally change cache affinity, not any other request field.
    const requests = (calls: RunOptions[], runId: string) =>
      calls.map(({ signal: _signal, telemetry: _telemetry, cacheKey, ...request }) => {
        expect(cacheKey).toBe(cacheAffinityKey(runId, request.model, request.variant));
        return request;
      });
    for (const [runId, run] of [
      ["explicit-off", disabled],
      ["enabled", enabled],
      ["unavailable", unavailable],
      ["invalid.id", invalidId],
    ] as const) {
      expect(requests(run.calls, runId)).toEqual(requests(baseline.calls, "default-off"));
      expect(run.result.exitCode).toBe(0);
      expect(run.result.findings).toBe(1);
      const accounting = (record: typeof run.run) => ({
        tokens_est: record?.tokens_est,
        tokens_input: record?.tokens_input,
        tokens_output: record?.tokens_output,
        cost_usd: record?.cost_usd,
        cost_complete: record?.cost_complete,
        planned: record?.planned,
        completed: record?.completed,
        successful: record?.successful,
        failed: record?.failed,
      });
      expect(run.run).not.toBeNull();
      expect(accounting(run.run)).toEqual(accounting(baseline.run));
      expect(readFileSync(run.result.reportPath, "utf8")).toContain(finding.title);
    }
    expect(enabled.run).toMatchObject({ tokens_est: 2, tokens_input: 3, tokens_output: 2 });
  } finally {
    if (previousStatePath === undefined) delete process.env.REVU_STATE_PATH;
    else process.env.REVU_STATE_PATH = previousStatePath;
    rmSync(dir, { recursive: true, force: true });
  }
});
