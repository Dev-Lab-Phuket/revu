import { expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config.ts";
import { JsonEventSink } from "../../src/output/protocol.ts";
import { validateReviewerTaskProvenance } from "../../src/provenance.ts";
import { DirectRunner, type DirectRunnerOptions } from "../../src/runner/direct.ts";
import { loadAgentRegistry } from "../../src/runner/registry.ts";
import { type PartialRunResult, type Runner, partialRun } from "../../src/runner/runner.ts";
import { runConfiguredReviews } from "../../src/stages/review.ts";
import { StateDb } from "../../src/state/db.ts";
import { normalizeToolPolicy } from "../../src/tools/policy.ts";
import { codexFixture } from "../helpers/codex-fixture.ts";
import { codexOptions, measuredUsage, nativeAnswer } from "./codex-fixture.ts";

const firstStep = { input: 7, cache_read: 3, cache_write: 0, output: 2, reasoning: 1, turns: 1 };
const answer = [
  "<!-- lenses -->",
  "contracts: checked, none",
  "lifecycle: checked, none",
  "error flow: checked, none",
  "placeholders/drift: checked, none",
  "persistence: checked, none",
  "concurrency/ordering: checked, none",
  "inputs and boundaries: checked, none",
  "<!-- /lenses -->",
  "[]",
].join("\n");
const tool = { id: "call_1", name: "read_file", arguments: { path: "missing.ts" } };

// Exercise the real adapter, reviewer, protocol and SQLite; only provider I/O is injected.
for (const route of ["gpt-5.4", "gpt-5.6-luna", "openai-compatible", "anthropic"] as const) {
  const subscription = route.startsWith("gpt-");
  const expectedFirstStep = { ...firstStep, reasoning: route === "anthropic" ? 0 : 1 };
  for (const complete of subscription ? [false, true] : [true])
    for (const path of ["success", "finalized", "partial"] as const)
      test(`${route} ${path} completeness=${complete}`, async () => {
        const cwd = codexFixture("revu-usage-provenance-");
        let calls = 0;
        const choices: unknown[] = [];
        const next = (choice: unknown) => {
          choices.push(choice);
          calls++;
          return {
            text: path === "partial" && calls === 2 ? "" : answer,
            tools: path !== "success" && calls === 1 ? [tool] : [],
          };
        };
        let options: Partial<DirectRunnerOptions>;
        if (subscription) {
          const fixture = await codexOptions(async (request) => {
            expect(request.model).toBe(route);
            const response = next(request.toolChoice);
            return {
              ...nativeAnswer(response.text, response.tools),
              usage: { ...measuredUsage, complete },
            };
          });
          const endpoint = fixture.options.endpoints.sub;
          if (!endpoint) throw new Error("missing subscription fixture endpoint");
          options = {
            ...fixture.options,
            endpoints: { sub: { ...endpoint, model_map: { "openai/gpt": route } } },
          };
        } else {
          const config = ConfigSchema.parse({
            engine: {
              direct: {
                endpoints: {
                  paid: {
                    transport: route,
                    base_url: "http://127.0.0.1:1",
                    ...(route === "anthropic" ? { max_tokens: 1024 } : {}),
                  },
                },
                models: { "openai/gpt": "paid" },
              },
            },
          });
          const direct = config.engine.direct;
          if (!direct) throw new Error("missing paid fixture endpoint");
          options = {
            endpoints: direct.endpoints,
            models: Object.entries(direct.models),
            request: async (_endpoint, body) => {
              const response = next(body.tool_choice ?? "auto");
              return {
                content: response.text,
                finish_reason: response.tools.length ? "tool_calls" : "stop",
                tool_calls: response.tools.map(({ id, name, arguments: args }) => ({
                  id,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                })),
                usage: { prompt_tokens: 10, cached_tokens: 3, completion_tokens: 3, reasoning_tokens: 1 },
              };
            },
            anthropicRequest: async (_endpoint, body) => {
              const response = next(body.tool_choice);
              return {
                text: response.text,
                tool_calls: response.tools.map(({ id, name, arguments: input }) => ({ id, name, input })),
                content: [{ type: "text", text: response.text }],
                stop_reason: response.tools.length ? "tool_use" : "end_turn",
                usage: { input: 7, cache_read: 3, cache_write: 0, output: 2, reasoning: 0 },
                usageComplete: true,
                provider: "anthropic",
              };
            },
          };
        }
        const direct = new DirectRunner({
          endpoints: {},
          models: [],
          ...options,
          registry: loadAgentRegistry(),
          policy: normalizeToolPolicy({ ignore: [] }),
          defaultMaxTurns: 1,
        });
        let metadata: PartialRunResult | undefined;
        const runner: Runner = {
          name: direct.name,
          check: () => direct.check(),
          run: async (request) => {
            try {
              const result = await direct.run(request);
              metadata = result;
              return result;
            } catch (error) {
              metadata = partialRun(error);
              throw error;
            }
          },
        };
        const state = await StateDb.open(":memory:");
        try {
          state.startRun({ id: "usage", repo: "owner/repo", mode: "branch" });
          const lines: string[] = [];
          const sink = new JsonEventSink({
            runId: "usage",
            write: (line) => lines.push(line),
            persist: (event) => state.appendOutputEvent(event),
          });
          sink.emit({
            type: "run.started",
            mode: "branch",
            repo: "owner/repo",
            profile: "standard",
            reason: "test",
            plan: {
              chunks: 1,
              reviewers: ["correctness"],
              samples: { correctness: 1, guidelines: 0, security: 0 },
              review_runs: 1,
            },
          });
          const result = await runConfiguredReviews(
            {
              repo: "owner/repo",
              cwd,
              mode: "branch",
              base_sha: "b",
              head_sha: "h",
              changed_files: ["a.ts"],
              hunks: [
                { file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] },
              ],
            },
            new Map(),
            runner,
            [{ source: "correctness", model: "openai/gpt", variant: "medium" }],
            undefined,
            {
              profile: {
                samples: { correctness: 1, guidelines: 0, security: 0 },
                chunk_max_files: 12,
                chunk_max_lines: 800,
                max_tool_reads: 40,
                max_parallel: 1,
                max_turns: { correctness: 1 },
              },
              routing: { reviewTests: "full", correctnessTestsModel: "openai/gpt" },
              onProgress: (progress) =>
                sink.emit({
                  type: "task.completed",
                  reviewer: progress.reviewer,
                  chunk: progress.chunk,
                  sample: progress.sample,
                  duration_ms: progress.duration_ms,
                  findings_n: progress.findings_n,
                  completed: progress.completed,
                  total: progress.total,
                  usage: progress.usage,
                  remaining_est_ms: progress.remaining_est_ms,
                  ...(progress.provenance ? { provenance: progress.provenance } : {}),
                  ...(progress.finalized_after_cap ? { finalized_after_cap: true } : {}),
                }),
            },
          );
          // First-step snapshots are exact RunUsage, including on partial runs.
          expect(metadata?.first_step_usage).toEqual(expectedFirstStep);
          expect(Object.keys(metadata?.first_step_usage ?? {}).sort()).toEqual(Object.keys(firstStep).sort());
          const usageComplete = complete && !(subscription && path === "partial");
          expect(metadata?.usageComplete).toBe(usageComplete);
          const turns = path === "success" ? 1 : 2;
          expect(calls).toBe(turns);
          expect(metadata?.usage).toEqual({
            input: 7 * turns,
            cache_read: 3 * turns,
            cache_write: 0,
            output: 2 * turns,
            reasoning: expectedFirstStep.reasoning * turns,
            turns,
            first_turn_cache_read: 3,
          });
          expect(metadata?.steps).toBe(turns);
          expect(metadata?.cached_input_tokens).toBe(3 * turns);
          expect(metadata?.finalized_after_cap ?? false).toBe(path !== "success");
          if (subscription) expect(choices).toEqual(path === "success" ? ["auto"] : ["auto", "none"]);
          expect(result.task_counts).toMatchObject({ completed: 1, failed: path === "partial" ? 1 : 0 });
          expect(result.failures).toHaveLength(path === "partial" ? 1 : 0);
          expect(result.instances).toHaveLength(1);
          const instance = result.instances?.[0];
          expect(instance?.usage_complete).toBe(path !== "partial" && usageComplete);
          expect(instance?.billing).toBe(subscription ? "subscription" : "api");
          const provenance = instance?.provenance;
          const instances = result.instances;
          if (!instances || !provenance?.attempts) throw new Error("missing reviewer provenance");
          expect(provenance?.attempts).toHaveLength(1);
          expect(provenance?.attempts?.[0]).toMatchObject({
            first_step_usage: expectedFirstStep,
            usage_complete: usageComplete,
            outcome: path === "partial" ? "error" : "success",
          });
          expect(() => validateReviewerTaskProvenance(provenance)).not.toThrow();
          state.finishRun("usage", { instances });
          expect(state.getRun("usage")?.instances?.[0]?.provenance).toEqual(provenance);
          expect(lines).toHaveLength(2);
          expect(JSON.parse(lines[1] ?? "{}").provenance).toEqual(provenance);
          expect(state.listOutputEvents("usage")[1]?.event).toHaveProperty("provenance", provenance);
          const invalid = {
            ...provenance,
            attempts: provenance.attempts.map((attempt) => ({
              ...attempt,
              first_step_usage: { ...expectedFirstStep, complete },
            })),
          };
          expect(() => validateReviewerTaskProvenance(invalid)).toThrow("invalid provenance attempt");
          expect(() => sink.emit({ ...JSON.parse(lines[1] ?? "{}"), provenance: invalid })).toThrow(
            "invalid provenance attempt",
          );
          expect(() =>
            state.finishRun("usage", {
              instances: instances.map((item) => ({ ...item, provenance: invalid })),
            }),
          ).toThrow("invalid reviewer instance");
        } finally {
          state.close();
        }
      });
}
