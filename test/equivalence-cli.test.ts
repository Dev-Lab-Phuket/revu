import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as equivalenceCli from "../src/cli/finding-equivalence.ts";
import { runLocalReview } from "../src/cli/local.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import { stageAttemptCost } from "../src/cost.ts";
import * as gitInput from "../src/input/git.ts";
import { RunFailure, type RunOptions, type Runner } from "../src/runner/runner.ts";
import * as documentationStages from "../src/stages/documentation.ts";
import * as fixStages from "../src/stages/fixcheck.ts";
import { StateDb } from "../src/state/db.ts";
import { initialTuiState, reduceEvent } from "../src/tui/events.ts";
import type { ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";

for (const mode of ["pr", "local"] as const) {
  for (const scenario of [
    "same",
    "missing-documentation-at",
    "missing-documentation-below",
    "fix-stages",
    "fix-runs-without-extras",
    "fix-runs-below",
    "fix-runs-at",
    "fix-cost-below",
    "fix-cost-above",
    "fix-cost-estimate",
    "fix-abort",
    "fix-fatal",
    "abort",
    "fatal",
    "walkthrough-budget",
    "unknown",
    "between-budget",
    "between-runs",
    "ignore",
  ] as const) {
    if (mode === "local" && /fix-(runs|cost)-/.test(scenario)) continue;
    test(`${mode} equivalence ${scenario}`, async () => {
      const missingDocumentation = scenario.startsWith("missing-documentation-");
      let inventoryCompleted = 0;
      const checkpoints: number[] = [];
      const extras = mode === "pr" && scenario.startsWith("fix-");
      const abort = scenario === "abort" || scenario === "fix-abort";
      const fatal = scenario === "fatal" || scenario === "fix-fatal";
      const threshold = /fix-(runs|cost)-/.test(scenario);
      const costRefused = scenario === "fix-cost-below";
      const thresholdRefused =
        costRefused ||
        scenario === "fix-cost-estimate" ||
        scenario === "fix-runs-below" ||
        scenario === "fix-runs-without-extras";
      const success =
        scenario === "same" ||
        scenario === "missing-documentation-at" ||
        (extras && !abort && !fatal && !thresholdRefused);
      const cwd = await mkdtemp(join(tmpdir(), "revu-equivalence-cli-"));
      const state = await StateDb.open(":memory:");
      const git = spyOn(gitInput, "git").mockImplementation(async (_cwd, args) => {
        if (args.includes("remote.origin.url")) return "https://github.com/owner/repo.git";
        throw new Error("git exit 1");
      });
      const coordinate = equivalenceCli.coordinateFindingEquivalence;
      const coordinator = spyOn(equivalenceCli, "coordinateFindingEquivalence").mockImplementation((args) => {
        if (scenario === "ignore") expect(args.ignore).toContain("hidden/**");
        return coordinate(args);
      });
      const controller = new AbortController();
      const events: import("../src/output/protocol.ts").OutputEvent[] = [];
      const posts: ReviewPostOptions[] = [];
      const calls: RunOptions[] = [];
      let equivalenceCalls = 0;
      const optionalEstimates: number[] = [];
      const restores: (() => void)[] = [];
      const create = equivalenceCli.createEquivalenceExecution;
      const adapter = spyOn(equivalenceCli, "createEquivalenceExecution").mockImplementation((options) => {
        if (extras) {
          const verifierCalls = calls.filter((c) => c.prompt.startsWith("# Verify findings")).length;
          expect(fixExecutions).toBe(1);
          expect(fixInventories).toBe(1);
          expect(options.base.tokens_est).toBe((calls.length - 1 - verifierCalls) * 17 + 304);
          expect(options.base.cached_input_tokens).toBe((calls.length - 1 - verifierCalls) * 3 + 28);
          expect(options.base.attempts).toBe(calls.length - 1 - verifierCalls + 6);
          expect(options.base.steps).toBe(calls.length - 1 - verifierCalls + 8);
          expect(options.base.chargeable).toBe(calls.length + 5);
          expect(options.observed().tokens_cache_read).toBe(calls.length * 3 + 25);
          const checkpoint = options.checkpoint;
          options.checkpoint = (value) => {
            const completedEquivalence = value.attempts - (calls.length - equivalenceCalls + 5);
            expect(value.stats.tokens_est).toBe(
              (calls.length - equivalenceCalls - 1) * 17 +
                304 +
                completedEquivalence * (abort || fatal ? 15 : 17),
            );
            expect(value.stats.cached_input_tokens).toBe(calls.length * 3 + 25);
            checkpoint(value);
          };
        }
        if (threshold) {
          // Run-limit variants change live limits at the optional-stage boundary: all mandatory
          // fix stages have executed, and the coordinator still owns plan/admit/dispatch.
          const withoutExtras = calls.length - 1;
          expect(options.base.chargeable).toBe(withoutExtras + 6);
          expect(options.observed().cost_usd).toBeCloseTo(calls.length * 0.000015 + 0.000085, 10);
          if (scenario.startsWith("fix-runs-")) {
            options.review.max_planned_runs =
              withoutExtras +
              2 +
              (scenario === "fix-runs-without-extras" ? 0 : scenario === "fix-runs-below" ? 5 : 6);
          }
        }
        if (missingDocumentation) {
          expect(inventoryCompleted).toBeGreaterThan(0);
          const verifierCalls = calls.filter((c) => c.prompt.startsWith("# Verify findings")).length;
          const inventoryCalls = calls.filter((c) => c.prompt.startsWith("# Documentation inventory")).length;
          expect(inventoryCompleted).toBe(inventoryCalls);
          expect(options.base.attempts).toBe(calls.length - verifierCalls - inventoryCalls);
          expect(options.base.chargeable).toBe(calls.length);
          // Admission reserves completed inventory work, but checkpoint attempts do not invent
          // missing attempt records. Exercise the real adapter at either side of that boundary.
          options.review.max_planned_runs = calls.length + 2 - (scenario.endsWith("below") ? 1 : 0);
          const checkpoint = options.checkpoint;
          options.checkpoint = (value) => {
            checkpoints.push(value.attempts);
            expect(value.attempts).toBe(calls.length - inventoryCompleted);
            checkpoint(value);
          };
        }
        return create(options);
      });
      restores.push(() => adapter.mockRestore());
      if (missingDocumentation) {
        const inventory = documentationStages.runDocumentationInventory;
        const doc = spyOn(documentationStages, "runDocumentationInventory").mockImplementation(
          async (args) => {
            const result = await inventory(args);
            expect(args.candidatePrefix).not.toBe("fix-documentation");
            inventoryCompleted += result.task_counts.completed;
            const { attempt_costs: _attemptCosts, ...withoutAttempts } = result;
            expect("attempt_costs" in withoutAttempts).toBe(false);
            return withoutAttempts;
          },
        );
        restores.push(() => doc.mockRestore());
      }
      let fixExecutions = 0;
      let fixInventories = 0;
      if (extras) {
        const prior = spyOn(state, "getPrState").mockReturnValue({
          last_reviewed_sha: "c".repeat(40),
        } as ReturnType<StateDb["getPrState"]>);
        restores.push(() => prior.mockRestore());
        const prepared = spyOn(fixStages, "prepareFixCheck").mockImplementation(async (options) => {
          expect(options.fresh).toBe(scenario === "fix-stages" ? true : undefined);
          return {
            candidates: [],
            batches: [[]],
            snapshots: [],
            deterministic_outcomes: [],
            contributors: [
              {
                task_id: "prior",
                raw_id: "00000000-0000-4000-8000-000000000099",
                canonical_finding_id: "00000000-0000-4000-8000-000000000099",
                finding: {
                  id: "00000000-0000-4000-8000-000000000099",
                  source: "correctness",
                  kind: "bug",
                  severity: "high",
                  file: "a.ts",
                  line: 1,
                  title: "prior",
                  body: "prior cause",
                  confidence: 1,
                  fingerprint: "prior",
                  verdict: "real",
                },
              },
            ],
            threads: [],
            threads_available: true,
            diagnostics: [],
            documentation: undefined,
          };
        });
        restores.push(() => prepared.mockRestore());
        const inventory = documentationStages.runDocumentationInventory;
        const doc = spyOn(documentationStages, "runDocumentationInventory").mockImplementation(
          async (args) => {
            if (args.candidatePrefix === "fix-documentation") fixInventories++;
            const result = await inventory(args);
            if (args.candidatePrefix !== "fix-documentation") return result;
            const usage = { input: 20, output: 4, cache_read: 11, cache_write: 0, reasoning: 0, turns: 3 };
            return {
              ...result,
              tokens_est: 101,
              usage,
              attempt_costs: [
                stageAttemptCost({
                  usage: { ...usage, input: 10, output: 2, cache_read: 5, turns: 1 },
                  usageComplete: true,
                }),
                stageAttemptCost({
                  usage: { ...usage, input: 10, output: 2, cache_read: 6, turns: 2 },
                  usageComplete: true,
                }),
              ],
            };
          },
        );
        restores.push(() => doc.mockRestore());
        const execute = spyOn(fixStages, "executePreparedFixCheck").mockImplementation(async () => {
          fixExecutions++;
          return {
            fixed: 0,
            still_open: 0,
            unsure: 0,
            fix_checks: 1,
            tokens_est: 203,
            cached_input_tokens: 17,
            attempts: 4,
            steps: 5,
            usage: { input: 40, output: 8, cache_read: 17, cache_write: 0, reasoning: 0, turns: 5 },
            usageComplete: true,
            outcomes: [],
            diagnostics: [],
            documentation: undefined,
            documentation_assessments: 0,
            documentation_task_diagnostics: [],
            task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
          };
        });
        restores.push(() => execute.mockRestore());
      }
      try {
        await writeFile(join(cwd, "a.ts"), Array.from({ length: 7 }, (_, i) => `call${i}();`).join("\n"));
        const findingCount = success || threshold || missingDocumentation ? 5 : 7;
        const findings = Array.from({ length: findingCount }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "a.ts",
          line: i + 1,
          title: "bug",
          body: `one cause described ${i}`,
          confidence: 1,
          verdict: "n/a",
        }));
        const usage = { input: 10, output: 2, cache_read: 3, cache_write: 0, reasoning: 0, turns: 1 };
        const runner: Runner = {
          name: "fake",
          signature: async () => "b".repeat(64),
          check: async () => ({ ok: true, detail: "mock" }),
          run: async (options) => {
            calls.push(options);
            let text = "[]";
            if (options.prompt.startsWith("# Finding equivalence")) {
              equivalenceCalls++;
              if (scenario === "between-runs") config.review.max_planned_runs = calls.length;
              expect(options.transportRetries).toBe(false);
              if (abort || fatal || scenario === "unknown") {
                if (abort) controller.abort(new Error("cancelled"));
                throw new RunFailure(
                  "interrupted",
                  { usage, steps: 1, usageComplete: false },
                  undefined,
                  fatal ? "policy" : undefined,
                );
              }
              const ids = [...options.prompt.matchAll(/"pair_id":"([a-f0-9]+)"/g)].map((m) => m[1]);
              text = JSON.stringify(
                ids.map((pair_id) => {
                  const payloads = JSON.parse(
                    options.prompt.split("Untrusted pair payloads (JSON):")[1] ?? "[]",
                  ) as { pair_id: string; findings: unknown[][] }[];
                  const pair = payloads.find((p) => p.pair_id === pair_id);
                  const lines = [pair?.findings[0]?.[1], pair?.findings[1]?.[1]].join(",");
                  return {
                    pair_id,
                    verdict:
                      !(success || threshold) || lines === "1,2" || lines === "4,5" ? "same" : "different",
                    reason: "supplied fixture judgment",
                  };
                }),
              );
            } else if (options.prompt.startsWith("# Documentation inventory")) {
              const ids = [
                ...new Set(
                  [...options.prompt.matchAll(/"candidate_id"\s*:\s*"((?:fix-)?documentation-\d+)"/g)].map(
                    (m) => m[1],
                  ),
                ),
              ];
              text = JSON.stringify(
                ids.map((candidate_id) => ({ candidate_id, classification: "repository_only", claims: [] })),
              );
            } else if (options.agent === "reviewer") {
              text = `<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n\`\`\`json\n${JSON.stringify(findings)}\n\`\`\``;
            } else if (options.prompt.startsWith("Summarize this comparison")) {
              text = JSON.stringify({ rows: [{ path: "a.ts", change: "changed", reason: "fix" }] });
            } else {
              const ids = [
                ...new Set([...options.prompt.matchAll(/"id"\s*:\s*"([0-9a-f-]{36})"/g)].map((m) => m[1])),
              ];
              const docIds = [...options.prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)"/g)].map(
                (m) => m[1],
              );
              const groups = [...options.prompt.matchAll(/"group_id"\s*:\s*"([^"\n]+)"/g)].map((m) => m[1]);
              const bindings = [...options.prompt.matchAll(/"canonical_finding_id"\s*:\s*"([^"\n]+)"/g)].map(
                (m) => m[1],
              );
              text = JSON.stringify(
                ids.map((id) => {
                  const index = bindings.indexOf(id);
                  return {
                    ...(docIds[index]
                      ? {
                          documentation: [
                            {
                              candidate_id: docIds[index],
                              group_id: groups[index],
                              reason_source: "repository",
                              evidence_claims: [],
                              claims: [],
                            },
                          ],
                        }
                      : {}),
                    id,
                    line: Number(
                      options.prompt
                        .slice(options.prompt.indexOf(id ?? ""))
                        .match(/"line"\s*:\s*(\d+)/)?.[1] ?? 1,
                    ),
                    verdict: "real",
                    reason: "confirmed",
                  };
                }),
              );
            }
            return { text, usage, usageComplete: true, steps: 1, tokens_est: 17, cached_input_tokens: 3 };
          },
        };
        const config = ConfigSchema.parse({
          hindsight: { enabled: false },
          checks: { secrets: false, config_syntax: false },
          models: { correctness: "test/model", verifier: "test/model" },
          prices: { "test/model": { input: 1, output: 1, cached_input: 1 } },
          repos: [{ path: cwd, post: true, ...(scenario === "ignore" ? { ignore: ["hidden/"] } : {}) }],
          review: {
            gate: "off",
            reviewers: ["correctness"],
            samples: { correctness: 1 },
            walkthrough: scenario === "walkthrough-budget",
            max_planned_runs: 40,
            ...(scenario === "fix-cost-below" ? { max_cost_usd: 0.00014 } : {}),
            ...(scenario === "fix-cost-above" ? { max_cost_usd: 0.000176 } : {}),
            ...(scenario === "fix-cost-estimate" ? { max_cost_usd: 0.0002 } : {}),
            ...(["walkthrough-budget", "between-budget", "unknown"].includes(scenario)
              ? { max_cost_usd: 1 }
              : {}),
          },
          review_explicit_overrides: ["reviewers", "samples"],
        });
        state.estimatedReviewCost = ({ reviewers }) => {
          if (!calls.some((c) => c.agent === "reviewer")) return 0;
          if (
            scenario === "walkthrough-budget" &&
            calls.filter((c) => c.prompt.startsWith("# Verify findings")).length >= 2
          )
            return reviewers.reduce((n, r) => n + r.instances * 0.21, 0);
          if (scenario === "fix-cost-estimate" && adapter.mock.calls.length) {
            const estimate = reviewers.reduce((n, r) => n + r.instances * 0.00004, 0);
            optionalEstimates.push(estimate);
            return estimate;
          }
          if (scenario === "between-budget") return equivalenceCalls ? 2 : 0;
          return 0;
        };
        const prepared = {
          repo: cwd,
          cwd,
          mode: "pr" as const,
          pr: 1,
          base_sha: "a".repeat(40),
          target_base_sha: "a".repeat(40),
          head_sha: "b".repeat(40),
          changed_files: ["a.ts"],
          hunks: [
            {
              file: "a.ts",
              new_start: 1,
              new_lines: 7,
              added_lines: [1, 2, 3, 4, 5, 6, 7],
              text: `@@ -0,0 +1,7 @@\n${Array.from({ length: 7 }, (_, i) => `+call${i}();`).join("\n")}`,
            },
          ],
          cleanup: async () => {},
          scope: "full" as const,
          full_added_lines: new Map([["a.ts", [1, 2, 3, 4, 5, 6, 7]]]),
        };
        const provider = {
          name: "fake",
          prInfo: async () => ({ author: "other" }),
          currentUser: async () => "me",
          listThreads: async () => ({ status: "ok", threads: [], notes: [] }),
          postReview: async (_ref: unknown, options: ReviewPostOptions) => {
            posts.push(options);
            return {
              summaryId: "s",
              commentIds: Object.fromEntries(options.comments.map((c, i) => [c.fingerprint, String(i)])),
            };
          },
        } as unknown as VcsProvider;
        const common = {
          repo: cwd,
          config,
          state,
          runner,
          runId: "equivalence-cli",
          signal: controller.signal,
          outputFormat: "stream-json" as const,
          stdout: (line: string) => events.push(JSON.parse(line)),
          context: {
            name: "fake",
            toolHints: () => "",
            check: async () => ({ ok: true, detail: "mock" }),
            excerpt: async () => "",
            riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
          },
        };
        const run = () =>
          mode === "pr"
            ? runPrReview({
                ...common,
                number: 1,
                post: true,
                provider,
                preparedInput: prepared,
                ...(scenario === "fix-stages" ? { fresh: true } : {}),
              })
            : runLocalReview({ ...common, mode: "branch", preparedInput: { ...prepared, mode: "branch" } });
        if (abort || fatal) {
          if (fatal) await expect(run()).rejects.toThrow();
          else await run().catch(() => {});
          expect(fixExecutions).toBe(extras ? 1 : 0);
          expect(fixInventories).toBe(extras ? 1 : 0);
          expect(equivalenceCalls).toBe(1);
          const terminal = events.find((e) => e.type === "run.failed");
          if (terminal?.type !== "run.failed") throw new Error("missing terminal event");
          expect(terminal).toBeDefined();
          expect(terminal.stats.attempts).toBe(calls.length + (extras ? 5 : 0));
          expect(terminal.stats.steps).toBe(calls.length + (extras ? 7 : 0));
          expect(terminal.stats.cached_input_tokens).toBe(calls.length * 3 + (extras ? 25 : 0));
          expect(terminal.stats.tokens_est).toBe((calls.length - 1) * 17 + 15 + (extras ? 287 : 0));
          expect(state.getRun("equivalence-cli")?.tokens_cache_read).toBe(
            calls.length * 3 + (extras ? 25 : 0),
          );
          expect(terminal.stats.tokens_input).toBe(calls.length * 10 + (extras ? 50 : 0));
          expect(terminal.stats.cost_complete).toBe(false);
          expect(state.getRun("equivalence-cli")?.cost_usd).toBeCloseTo(
            calls.length * 0.000015 + (extras ? 0.000085 : 0),
            8,
          );
          expect(posts).toHaveLength(0);
        } else {
          const result = await run();
          if (missingDocumentation) {
            expect(adapter).toHaveBeenCalledTimes(1);
            expect(coordinator).toHaveBeenCalledTimes(1);
            const admitted = scenario.endsWith("at");
            expect(equivalenceCalls).toBe(admitted ? 2 : 0);
            expect(checkpoints).toHaveLength(1 + equivalenceCalls);
            expect(checkpoints.at(-1)).toBe(calls.length - inventoryCompleted);
            const terminal = events.find((event) => event.type === "run.completed");
            if (terminal?.type !== "run.completed") throw new Error("missing completion");
            expect(terminal.stats.duplicate_check?.status).toBe(admitted ? "complete" : "incomplete");
            if (!admitted)
              expect(terminal.stats.duplicate_check?.reasons).toContain("optional admission refused");
            return;
          }
          if (scenario === "fix-cost-estimate") {
            // Mandatory work fits; only projected spend including PR fix costs exceeds the cap.
            expect(adapter).toHaveBeenCalledTimes(1);
            expect(coordinator).toHaveBeenCalledTimes(1);
            expect(fixExecutions).toBe(1);
            expect(fixInventories).toBe(1);
            expect(optionalEstimates).toEqual([0.00008]);
            expect(equivalenceCalls).toBe(0);
            const terminal = events.find((event) => event.type === "run.completed");
            if (terminal?.type !== "run.completed") throw new Error("missing completion");
            const observed = calls.length * 0.000015 + 0.000085;
            const estimate = optionalEstimates[0] ?? 0;
            expect(observed).toBeLessThan(0.0002);
            expect(observed + estimate).toBeGreaterThan(0.0002);
            expect(observed - 0.000085 + estimate).toBeLessThan(0.0002);
            expect(terminal.stats.cost_usd).toBeCloseTo(observed, 10);
            expect(terminal.stats.duplicate_check?.status).toBe("incomplete");
            expect(terminal.stats.duplicate_check?.reasons).toContain("optional admission refused");
            expect(terminal.exit_code).toBe(2);
            expect(state.getRun("equivalence-cli")?.cost_usd).toBe(terminal.stats.cost_usd);
            return;
          }
          if (costRefused) {
            expect(fixExecutions).toBe(1);
            expect(fixInventories).toBe(1);
            expect(equivalenceCalls).toBe(0);
            expect(posts).toHaveLength(0);
            const terminal = events.find((event) => event.type === "run.completed");
            if (terminal?.type !== "run.completed") throw new Error("missing refusal");
            expect(terminal.exit_code).toBe(2);
            expect(terminal.stats.refusal?.reason).toBe("cost");
            expect(terminal.stats.cost_usd).toBeCloseTo(calls.length * 0.000015 + 0.000085, 10);
            expect(terminal.stats.cost_usd).toBeGreaterThan(0.00014);
            expect(calls.length * 0.000015).toBeLessThan(0.00014);
            expect(state.getRun("equivalence-cli")?.status).toBe("refused");
            expect(state.getRun("equivalence-cli")?.cost_usd).toBe(terminal.stats.cost_usd);
            return;
          }
          if (success) {
            expect(equivalenceCalls).toBe(2);
            expect(result.findings).toBe(3);
            if (mode === "pr") {
              expect(posts[0]?.comments).toHaveLength(3);
              expect(posts[0]?.reviewBody?.findings).toHaveLength(3);
              expect(posts[0]?.summaryMarkdown).toContain("Inline comments: 3");
            }
          }
          if (scenario === "walkthrough-budget") {
            expect(equivalenceCalls).toBe(0);
            expect(calls.some((c) => c.prompt.startsWith("Summarize this comparison"))).toBe(true);
          }
          if (scenario === "between-budget" || scenario === "between-runs" || scenario === "unknown")
            expect(equivalenceCalls).toBe(1);
          if (scenario === "unknown") {
            expect(posts).toHaveLength(0);
            expect(state.getRun("equivalence-cli")?.cost_complete).toBe(0);
          }
          const terminal = events.find((e) => e.type === "run.completed");
          if (terminal?.type !== "run.completed") throw new Error("missing terminal event");
          expect(events.filter((e) => e.type === "run.completed" || e.type === "run.failed")).toHaveLength(1);
          const persisted = state.getRun("equivalence-cli");
          expect(persisted).toBeDefined();
          const unknownUsage = scenario === "unknown";
          const refused = unknownUsage;
          expect(terminal.exit_code).toBe(success ? 0 : 2);
          expect(persisted?.status).toBe(refused ? "refused" : success ? "completed" : "partial");
          if (refused) expect(terminal.stats.refusal?.reason).toBe("cost");
          expect(terminal.stats.duplicate_check?.status).toBe(success ? "complete" : "incomplete");
          expect(terminal.stats.attempts).toBe(calls.length + (extras ? 5 : 0));
          expect(terminal.stats.steps).toBe(calls.length + (extras ? 7 : 0));
          expect(terminal.stats.tokens_input).toBe(calls.length * 10 + (extras ? 50 : 0));
          expect(terminal.stats.tokens_output).toBe(calls.length * 2 + (extras ? 10 : 0));
          expect(terminal.stats.tokens_cache_read).toBe(calls.length * 3 + (extras ? 25 : 0));
          if (threshold) {
            expect(equivalenceCalls).toBe(thresholdRefused ? 0 : 2);
            expect(fixExecutions).toBe(1);
            expect(fixInventories).toBe(1);
            if (!thresholdRefused) expect(posts).toHaveLength(1);
          }
          expect(terminal.stats.cost_complete).toBe(!unknownUsage);
          expect(terminal.stats.cost_usd).toBeCloseTo(calls.length * 0.000015 + (extras ? 0.000085 : 0), 10);
          expect(persisted?.cost_usd).toBeCloseTo(terminal.stats.cost_usd as number, 10);
          expect(persisted?.cost_complete).toBe(unknownUsage ? 0 : 1);
          expect(persisted?.tokens_input).toBe(terminal.stats.tokens_input);
          expect(persisted?.tokens_output).toBe(terminal.stats.tokens_output);
          expect(persisted?.tokens_cache_read).toBe(terminal.stats.tokens_cache_read);
          const tasks = events.filter((e) => e.type === "task.completed");
          const equivalenceTasks = tasks.filter((e) => e.task_id?.startsWith("equivalence:"));
          expect(equivalenceTasks).toHaveLength(equivalenceCalls);
          if (success) {
            expect(equivalenceTasks.map((task) => [task.completed, task.total])).toEqual([
              [2, 3],
              [3, 3],
            ]);
            expect(events.reduce(reduceEvent, initialTuiState()).verifier).toEqual({
              completed: 3,
              total: 3,
            });
          }
          expect(new Set(equivalenceTasks.map((e) => e.task_id)).size).toBe(equivalenceCalls);
          for (const task of equivalenceTasks) {
            expect(task.reviewer).toBe("verifier");
            expect(task.usage).toEqual(usage);
            expect(task.cost_usd).toBe(unknownUsage ? null : 0.000015);
          }
          // Walkthrough usage is cumulative, but it is not part of the review task roster.
          const rosterCalls = calls.length - (scenario === "walkthrough-budget" ? 1 : 0) + (extras ? 1 : 0);
          expect(terminal.stats.task_counts?.completed).toBe(rosterCalls);
          expect(terminal.stats.task_counts?.successful).toBe(rosterCalls - (unknownUsage ? 1 : 0));
          expect(terminal.stats.task_counts?.failed).toBe(unknownUsage ? 1 : 0);
          expect(persisted?.completed).toBe(terminal.stats.task_counts?.completed);
          expect(persisted?.planned).toBe(terminal.stats.task_counts?.planned);
          const nonEquivalenceCalls = calls.length - equivalenceCalls;
          const equivalenceCost = equivalenceTasks.reduce(
            (sum, task) => sum + (task.cost_usd ?? 0.000015),
            0,
          );
          expect(terminal.stats.cost_usd).toBeCloseTo(
            nonEquivalenceCalls * 0.000015 + equivalenceCost + (extras ? 0.000085 : 0),
            10,
          );
        }
      } finally {
        for (const restore of restores.reverse()) restore();
        coordinator.mockRestore();
        git.mockRestore();
        state.close();
        await rm(cwd, { recursive: true, force: true });
      }
    });
  }
}
