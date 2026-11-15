import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import type { Runner } from "../src/runner/runner.ts";
import { prepareFixCheck } from "../src/stages/fixcheck.ts";
import { StateDb } from "../src/state/db.ts";
import { SubscriptionCoordinator } from "../src/state/subscription.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

test("local and PR admission defers exhaustion but allows verifier-only trivial fix checks", async () => {
  for (const scenario of ["branch", "pr", "trivial-pr", "trivial-pr-api", "trivial-pr-anthropic"] as const) {
    const mode = scenario === "branch" ? "branch" : "pr";
    const trivial = scenario.startsWith("trivial-pr");
    const verifierOnly = scenario === "trivial-pr-api" || scenario === "trivial-pr-anthropic";
    const home = codexFixture("revu-sub-preflight-");
    const repo = join(home, "repo");
    mkdirSync(repo, { mode: 0o700 });
    const state = await StateDb.open(":memory:");
    try {
      for (const args of [
        ["init", "-b", "main"],
        ["remote", "add", "origin", "https://github.com/owner/repo.git"],
      ]) {
        const proc = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
        expect(await proc.exited).toBe(0);
      }
      let oldSha = "0".repeat(40);
      let headSha = "1".repeat(40);
      const git = async (...args: string[]) => {
        const proc = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
        const output = await new Response(proc.stdout).text();
        expect(await proc.exited).toBe(0);
        return output.trim();
      };
      if (trivial) {
        writeFileSync(join(repo, "a.ts"), "export const count = 1;\n");
        await git("add", "a.ts");
        await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
        oldSha = await git("rev-parse", "HEAD");
        writeFileSync(join(repo, "a.ts"), "export const count =  1;\n");
        await git("add", "a.ts");
        await git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "-m",
          "whitespace",
        );
        headSha = await git("rev-parse", "HEAD");
        state.startRun({ id: "prior", repo: "owner/repo", pr: 1, mode: "pr" });
        state.recordSuccessfulPost({
          repo: "owner/repo",
          pr: 1,
          head_sha: oldSha,
          summary_comment_id: "summary",
          run_id: "prior",
          findings: [
            {
              finding: {
                id: "finding",
                fingerprint: "a".repeat(40),
                source: "correctness",
                kind: "bug",
                severity: "high",
                file: "a.ts",
                line: 1,
                title: "count",
                body: "Check count",
                confidence: 1,
                verdict: "real",
              },
              comment_id: "c1",
              thread_id: "t1",
            },
          ],
        });
        state.markPolled({ repo: "owner/repo", number: 1, head_sha: oldSha });
      } else writeFileSync(join(repo, "a.ts"), "export const count = 2;\n");
      const store = new CodexCredentialStore({
        home,
        authFile: join(home, "private", "auth.json"),
        repositoryRoots: [repo],
        context: { kind: "owner-local" },
      });
      await new SubscriptionCoordinator(store).observeExhaustion("known", Date.now() + 60000);
      const config = ConfigSchema.parse({
        ...(trivial
          ? {
              models: {
                correctness: "api/correctness",
                verifier: verifierOnly ? "api/verifier@owner+fast" : "subscription/verifier",
              },
            }
          : {}),
        hindsight: { enabled: false },
        engine: {
          direct: {
            endpoints: {
              sub: { transport: "openai-codex", auth_file: store.path },
              api: {
                transport: scenario === "trivial-pr-anthropic" ? "anthropic" : "openai-compatible",
                base_url: "http://127.0.0.1:1234",
                model_map: { "api/verifier@owner+fast": "native-verifier" },
                ...(scenario === "trivial-pr-anthropic" ? { max_tokens: 1024 } : {}),
              },
            },
            models: { "subscription/**": "sub", "**": trivial ? "api" : "sub" },
          },
        },
        repos: [
          { path: repo, static: [{ name: "fake", runner: "host", cmd: "fake", source: "annotations" }] },
        ],
      });
      let requests = 0;
      let statics = 0;
      const fakeRunner: Runner = {
        name: "fake",
        check: async () => ({ ok: true, detail: "offline" }),
        signature: async () => "a".repeat(64),
        run: async () => {
          requests++;
          return {
            text: "[]",
            tokens_est: 0,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
          };
        },
      };
      const answer = (messages: unknown) => {
        if (requests === 1)
          return JSON.stringify([
            { candidate_id: "fix-documentation-1", classification: "repository_only", claims: [] },
          ]);
        const group_id = JSON.stringify(messages).match(/\\"group_id\\"\s*:\s*\\"([^"\\]+)/)?.[1];
        expect(group_id).toBeString();
        return JSON.stringify([
          {
            id: "a".repeat(40),
            status: "still_present",
            line: 1,
            reason: "present",
            reason_source: "repository",
            evidence_claims: [],
            documentation: { candidate_id: "fix-documentation-1", group_id, claims: [] },
          },
        ]);
      };
      const requestedModels: string[] = [];
      const direct = config.engine.direct;
      if (!direct) throw new Error("missing direct config");
      const runner: Runner = verifierOnly
        ? new DirectRunner({
            endpoints: direct.endpoints,
            models: Object.entries(direct.models),
            registry: loadAgentRegistry(),
            policy: normalizeToolPolicy({ ignore: [] }),
            request: async (_endpoint, body) => {
              requests++;
              requestedModels.push(String(body.model));
              return {
                content: answer(body.messages),
                finish_reason: "stop",
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              };
            },
            anthropicRequest: async (_endpoint, body) => {
              requests++;
              requestedModels.push(String(body.model));
              return {
                text: answer(body.messages),
                tool_calls: [],
                content: [{ type: "text", text: answer(body.messages) }],
                stop_reason: "end_turn",
                usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0 },
                usageComplete: true,
                provider: "anthropic",
              };
            },
          })
        : fakeRunner;
      const input = {
        repo: "owner/repo",
        cwd: repo,
        mode,
        base_sha: oldSha,
        head_sha: headSha,
        changed_files: ["a.ts"],
        hunks: [
          {
            file: "a.ts",
            text: trivial
              ? "@@ -1 +1 @@\n-export const count = 1;\n+export const count =  1;"
              : "@@ -1 +1 @@\n-export const count = 1;\n+export const count = 2;",
            new_start: 1,
            new_lines: 1,
            added_lines: [1],
          },
        ],
        cleanup: async () => {},
      };
      const common = {
        runId: "current",
        repo,
        config,
        profile: "standard",
        state,
        runner,
        context: {
          name: "test",
          toolHints: () => "test",
          riskReport: async () => ({ status: "ok" as const, summary: "", entries: [] }),
          excerpt: async () => "",
          check: async () => ({ ok: true, detail: "offline" }),
        },
        staticRunner: () => ({
          kind: "host" as const,
          run: async () => {
            statics++;
            return { tool: "fake", status: "ok" as const, findings: [] };
          },
        }),
      };
      if (trivial) {
        const prepared = await prepareFixCheck({
          shouldApplyEffects: false,
          repoPath: repo,
          repo: "owner/repo",
          prNumber: 1,
          oldSha,
          newSha: headSha,
          ref: { repo: "owner/repo", number: 1 },
          state,
          runner,
          model: config.models.verifier,
          provider: {
            originalRefExcerpt: async () => ({
              status: "ok",
              text: "export const count = 1;",
              start_line: 1,
              end_line: 1,
            }),
            listThreads: async () => ({
              status: "ok",
              notes: [],
              threads: [
                {
                  id: "t1",
                  fingerprint: "a".repeat(40),
                  file: "a.ts",
                  line: 1,
                  resolved: false,
                  comments: [
                    {
                      id: "c1",
                      author: "revu",
                      author_is_bot: true,
                      body: `Check count\n\n<!-- revu:${"a".repeat(40)} -->`,
                      created_at: "2026-01-01T00:00:00.000Z",
                    },
                  ],
                },
              ],
            }),
          } as unknown as VcsProvider,
        });
        expect(prepared.candidates).toHaveLength(1);
      }
      const result =
        mode === "branch"
          ? runLocalReview({ ...common, mode, preparedInput: { ...input, mode } })
          : runPrReview({
              ...common,
              number: 1,
              dryRun: true,
              provider: {
                originalRefExcerpt: async () => ({
                  status: "ok",
                  text: "export const count = 1;",
                  start_line: 1,
                  end_line: 1,
                }),
                listThreads: async () => ({
                  status: "ok",
                  notes: [],
                  threads: trivial
                    ? [
                        {
                          id: "t1",
                          fingerprint: "a".repeat(40),
                          file: "a.ts",
                          line: 1,
                          resolved: false,
                          comments: [
                            {
                              id: "c1",
                              author: "revu",
                              author_is_bot: true,
                              body: `Check count\n\n<!-- revu:${"a".repeat(40)} -->`,
                              created_at: "2026-01-01T00:00:00.000Z",
                              path: "a.ts",
                              original_line: 1,
                              original_commit_id: oldSha,
                            },
                          ],
                        },
                      ]
                    : [],
                }),
              } as unknown as VcsProvider,
              preparedInput: {
                ...input,
                mode,
                scope: "full",
                full_added_lines: new Map([["a.ts", [1]]]),
                target_base_sha: input.base_sha,
              },
            });
      if (verifierOnly) {
        const completed = await result;
        expect(completed).toMatchObject({ exitCode: 0, posted: false });
        expect(completed.text).toContain("0 fixed, 1 still open, 0 unsure");
        expect(requests).toBe(2);
        const stored = state.getRun("current");
        expect(stored?.stage_attempts?.map(({ stage, billing }) => ({ stage, billing }))).toEqual([
          { stage: "fix-documentation", billing: "api" },
          { stage: "fix-check", billing: "api" },
        ]);
        expect(stored?.cost_components?.api).toBeDefined();
        expect(stored?.cost_components?.unknown).toBeUndefined();
        expect(requestedModels).toEqual(["native-verifier", "native-verifier"]);
        expect(await runner.signature?.("api/correctness", "reviewer")).toBeNull();
        expect(await runner.signature?.("api/verifier@owner+fast", "fix-verifier")).toBeString();
      } else {
        await expect(result).rejects.toThrow("subscription limit reached; resets at");
        expect(requests).toBe(0);
      }
      expect(statics).toBe(1);
      expect(state.getPrState("owner/repo", 1)?.last_reviewed_sha ?? null).toBe(trivial ? oldSha : null);
      expect(state.getPrState("owner/repo", 1)?.last_polled_sha ?? null).toBe(trivial ? oldSha : null);
    } finally {
      state.close();
      rmSync(home, { recursive: true, force: true });
    }
  }
}, 20000);
