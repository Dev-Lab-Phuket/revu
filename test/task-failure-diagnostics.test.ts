import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { runRunsInspectCommand } from "../src/cli/runs-inspect.ts";
import { ConfigSchema } from "../src/config.ts";
import { type OutputEvent, validateOutputEvent } from "../src/output/protocol.ts";
import { RunFailure, type Runner, taskRunFailure } from "../src/runner/runner.ts";
import { TransportHttpError } from "../src/runner/transport.ts";
import { type GatePlan, executeGate } from "../src/stages/gate.ts";
import { StateDb } from "../src/state/db.ts";

const sentinel = "PRIVATE_SOURCE_PROVIDER_SECRET_SENTINEL";
const usage = { input: 2, cache_read: 3, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
const lenses =
  "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n";
const finding = {
  id: "11111111-1111-4111-8111-111111111111",
  source: "correctness",
  kind: "bug",
  severity: "medium",
  file: "a.ts",
  line: 1,
  title: "fixture",
  body: "fixture defect",
  confidence: 1,
  verdict: "n/a",
};

for (const mode of ["local", "pr"] as const) {
  for (const stage of ["review", "documentation", "verify"] as const) {
    for (const failure of ["invalid", "runner", "success"] as const) {
      test(`${mode} ${stage} ${failure}: counted failure persists safely and is inspectable`, async () => {
        const cwd = await mkdtemp(join(tmpdir(), "revu-task-diagnostics-"));
        const state = await StateDb.open(":memory:");
        let targetedCalls = 0;
        const events: OutputEvent[] = [];
        const runId = `${mode}-${stage}-${failure}`;
        const runner: Runner = {
          name: "fake",
          check: async () => ({ ok: true, detail: "offline" }),
          run: async (options) => {
            const current =
              options.agent === "reviewer"
                ? "review"
                : options.prompt.startsWith("# Documentation inventory")
                  ? "documentation"
                  : "verify";
            if (current === stage && failure !== "success") {
              targetedCalls++;
              if (failure === "runner") throw new Error(sentinel);
              return { text: sentinel, usage, usageComplete: true, steps: 1, tokens_est: 6 };
            }
            let text = lenses + JSON.stringify([finding]);
            if (current === "documentation") {
              const ids = [
                ...new Set(
                  [...options.prompt.matchAll(/"candidate_id"\s*:\s*"(documentation-\d+)"/g)].map(
                    (m) => m[1],
                  ),
                ),
              ];
              text = JSON.stringify(
                ids.map((candidate_id) => ({ candidate_id, classification: "repository_only", claims: [] })),
              );
            } else if (current === "verify") {
              const ids = [
                ...new Set([...options.prompt.matchAll(/"id"\s*:\s*"([0-9a-f-]{36})"/g)].map((m) => m[1])),
              ];
              const docs = [...options.prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)"/g)].map((m) => m[1]);
              const groups = [...options.prompt.matchAll(/"group_id"\s*:\s*"([^"\n]+)"/g)].map((m) => m[1]);
              const bindings = [...options.prompt.matchAll(/"canonical_finding_id"\s*:\s*"([^"\n]+)"/g)].map(
                (m) => m[1],
              );
              text = JSON.stringify(
                ids.map((id) => {
                  const index = bindings.indexOf(id);
                  return {
                    id,
                    line: 1,
                    verdict: "real",
                    reason: "confirmed",
                    ...(docs[index]
                      ? {
                          documentation: [
                            {
                              candidate_id: docs[index],
                              group_id: groups[index],
                              reason_source: "repository",
                              evidence_claims: [],
                              claims: [],
                            },
                          ],
                        }
                      : {}),
                  };
                }),
              );
            }
            return { text, usage, usageComplete: true, steps: 1, tokens_est: 6 };
          },
        };
        try {
          expect(Bun.spawnSync(["git", "init", "-q", cwd]).exitCode).toBe(0);
          expect(
            Bun.spawnSync([
              "git",
              "-C",
              cwd,
              "config",
              "remote.origin.url",
              "https://github.com/owner/repo.git",
            ]).exitCode,
          ).toBe(0);
          await writeFile(join(cwd, "a.ts"), "call();\n");
          const prepared = {
            repo: cwd,
            cwd,
            mode: "branch" as const,
            base_sha: "a".repeat(40),
            target_base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            changed_files: ["a.ts"],
            hunks: [
              {
                file: "a.ts",
                new_start: 1,
                new_lines: 1,
                added_lines: [1],
                text: "@@ -1 +1 @@\n-old();\n+call();",
              },
            ],
            cleanup: async () => {},
            scope: "full" as const,
            full_added_lines: new Map([["a.ts", [1]]]),
          };
          const config = ConfigSchema.parse({
            hindsight: { enabled: false },
            checks: { secrets: false, config_syntax: false },
            models: { correctness: "test/model", verifier: "test/model" },
            prices: { "test/model": { input: 1, output: 1, cached_input: 1 } },
            review: { gate: "off", reviewers: ["correctness"], samples: { correctness: 1 } },
            review_explicit_overrides: ["reviewers", "samples"],
          });
          const common = {
            repo: cwd,
            config,
            state,
            runner,
            runId,
            outputFormat: "stream-json" as const,
            stdout: (line: string) => events.push(JSON.parse(line)),
            context: {
              name: "fake",
              toolHints: () => "",
              check: async () => ({ ok: true, detail: "offline" }),
              excerpt: async () => "",
              riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
            },
          };
          const run =
            mode === "local"
              ? runLocalReview({ ...common, mode: "branch", preparedInput: prepared })
              : runPrReview({
                  ...common,
                  number: 1,
                  post: false,
                  preparedInput: prepared,
                  provider: {
                    name: "fake",
                    prInfo: async () => ({ author: "other" }),
                    currentUser: async () => "me",
                    listThreads: async () => ({ status: "ok", threads: [], notes: [] }),
                  } as never,
                });
          if (stage === "review") await run.catch(() => {});
          else await run;
          const stored = state.listOutputEvents(runId).map((row) => row.event);
          const target = stored.filter(
            (event) => event.type === "task.completed" && event.failure?.stage === stage,
          );
          expect(target).toHaveLength(failure === "success" ? 0 : 1);
          expect(targetedCalls).toBe(failure === "success" ? 0 : failure === "invalid" ? 2 : 1);
          if (failure !== "success") {
            expect(target[0]).toMatchObject({
              failed: true,
              failure: { stage, reason_code: failure === "invalid" ? "invalid_response" : "runner_error" },
            });
            expect(state.getRun(runId)?.failed).toBeGreaterThanOrEqual(1);
            expect(state.getRun(runId)?.status).toBe("partial");
          } else {
            expect(state.getRun(runId)?.failed).toBe(0);
            expect(state.getRun(runId)?.status).toBe("completed");
          }
          for (const event of stored) validateOutputEvent(event);
          expect(
            stored
              .filter((event) => event.type === "task.completed" && event.failed !== true)
              .every((event) => !("failure" in event)),
          ).toBe(true);
          const savedCounts = state.getRun(runId);
          const output: string[] = [];
          await runRunsInspectCommand({ state, runId, stdout: (value) => output.push(value) });
          expect(output[0]).not.toContain(sentinel);
          const rows = JSON.parse(output[0] ?? "null").failure_diagnostics.rows;
          if (failure === "success") expect(rows).toEqual([]);
          else
            expect(rows).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  stage,
                  failure: expect.objectContaining({
                    reason_code: failure === "invalid" ? "invalid_response" : "runner_error",
                  }),
                }),
              ]),
            );
          expect(JSON.stringify(target)).not.toContain(sentinel);
          expect(state.getRun(runId)).toEqual(savedCounts);
        } finally {
          state.close();
          await rm(cwd, { recursive: true, force: true });
        }
      });
    }
  }
}

test("gate invalid output and runner errors emit bounded per-batch failure metadata", async () => {
  for (const kind of ["invalid", "runner", "success"] as const) {
    const notifications: unknown[] = [];
    const plan = {
      verdicts: [],
      planned: 1,
      memo_hits: 0,
      diagnostics: [],
      decisionRows: new Map(),
      batches: [[{ path: "a.ts", diff_hash: "h", changed_lines: [], hunk_headers: [] }]],
      prompt: "gate",
      prompt_hash: "hash",
    } as unknown as GatePlan;
    const result = await executeGate(plan, {
      repo: "owner/repo",
      cwd: "/unused",
      model: "test/model",
      runner: {
        name: "fake",
        check: async () => ({ ok: true, detail: "" }),
        run: async () => {
          if (kind === "runner") throw new Error(sentinel);
          return {
            text:
              kind === "invalid"
                ? sentinel
                : JSON.stringify([{ path: "a.ts", treatment: "full", reason: "review" }]),
            usage,
            usageComplete: true,
            steps: 1,
            tokens_est: 6,
          };
        },
      },
      store: { lookupGateVerdict: () => null, upsertGateVerdict: () => {} },
      onBatchComplete: (event) => notifications.push(event),
    });
    expect(result.task_counts.failed).toBe(kind === "success" ? 0 : 1);
    if (kind === "success") expect(notifications[0]).not.toHaveProperty("failure");
    else
      expect(notifications[0]).toMatchObject({
        failed: true,
        failure: { stage: "gate", reason_code: kind === "invalid" ? "invalid_response" : "runner_error" },
      });
    expect(JSON.stringify(notifications)).not.toContain(sentinel);
  }
});

test("legacy counted failures explicitly lack details; arbitrary reason text is rejected", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "legacy", repo: "owner/repo", mode: "branch" });
    state.finishRun("legacy", { status: "partial", planned: 3, completed: 3, successful: 0, failed: 3 });
    let text = "";
    await runRunsInspectCommand({
      state,
      runId: "legacy",
      stdout: (value) => {
        text = value;
      },
    });
    expect(JSON.parse(text).failure_diagnostics).toMatchObject({
      recorded: 0,
      counted: 3,
      unavailable: 3,
      rows: [],
    });
    expect(taskRunFailure(new Error(sentinel))).toEqual({ reason_code: "runner_error" });
    expect(
      taskRunFailure(new RunFailure(sentinel, { usage, steps: 1 }, new TransportHttpError(429, sentinel))),
    ).toEqual({ reason_code: "runner_error", transport_code: "http", http_status: 429 });
    expect(taskRunFailure(Object.assign(new Error(sentinel), { status: 429, kind: "http" }))).toEqual({
      reason_code: "runner_error",
    });
    expect(() =>
      validateOutputEvent({
        type: "task.completed",
        failure: { stage: "review", task_id: "a".repeat(64), model: "test/model", reason_code: sentinel },
      } as never),
    ).toThrow();
  } finally {
    state.close();
  }
});
