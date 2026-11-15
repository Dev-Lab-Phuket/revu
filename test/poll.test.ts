import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { type PollDeps, runPollLoop, runPollOnce } from "../src/cli/poll.ts";
import { type PrReviewOptions, type PrReviewResult, runPrReview } from "../src/cli/pr.ts";
import { runScan } from "../src/cli/scan.ts";
import { type Config, ConfigSchema } from "../src/config.ts";
import { aggregateInstanceCosts } from "../src/cost.ts";
import { markedCommandReply } from "../src/feedback/command-delivery.ts";
import { prepareBranchInput } from "../src/input/git.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { codexUsage } from "../src/runner/codex-raw-response.ts";
import { preflightCodexModels } from "../src/runner/codex-route.ts";
import { createRunner } from "../src/runner/routing.ts";
import type { RunOptions, Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import { SubscriptionCoordinator } from "../src/state/subscription.ts";
import type { ReviewerInstanceStats } from "../src/types.ts";
import type { PrInfo, PrRef, ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

type FakeIssueComment = {
  id: string;
  body: string;
  author: { login: string; type: string };
  author_association: string;
  created_at: string;
  updated_at: string;
};

const sha1 = "1".repeat(40);
const sha2 = "2".repeat(40);

for (const dailyCap of [undefined, 1]) {
  for (const command of [undefined, "review", "ultrareview"] as const) {
    test(`poll GitNexus snapshot composition (${command ?? "automatic"}, cap=${dailyCap})`, async () => {
      const { repos, cleanup } = await repoSet();
      const state = await StateDb.open(":memory:");
      try {
        await writeFile(join(repos.one, "a.ts"), "export function value() { return 2; }\n");
        await git(repos.one, ["commit", "-am", "source change"]);
        const input = await prepareBranchInput(repos.one, "HEAD~1");
        expect(input.hunks.length).toBeGreaterThan(0);
        const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, input.head_sha)]]]);
        if (command) {
          provider.listIssueComments = async () => [issueComment("1", `@revu ${command}`)];
          provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
          provider.addIssueCommentReaction = async () => undefined;
          state.initializeCommandCutoff({
            repo: "owner/one",
            number: 1,
            since: "2026-01-01T00:00:00.000Z",
            since_id: "0",
            after_id: "0",
          });
        }
        const config = ConfigSchema.parse({
          context: { provider: "gitnexus" },
          hindsight: { enabled: false },
          poll: dailyCap === undefined ? {} : { max_daily_cost_usd: dailyCap },
          repos: [{ path: repos.one, poll: true, post: !!command }],
        });
        let preparations = 0;
        let reviews = 0;
        let injectedRunner: Runner | undefined;
        const result = await runPollOnce(config, {
          provider,
          state,
          feedback: async () => ({ exitCode: 0 }),
          review: async (opts) => {
            reviews++;
            injectedRunner = opts.runner;
            if (command) {
              expect(opts.full).toBe(true);
              expect(opts.automatic).toBe(false);
              expect(opts.profile).toBe(command === "ultrareview" ? "deep" : "standard");
              expect(opts.correctnessSamples).toBe(command === "ultrareview" ? 3 : undefined);
            }
            const controller = new AbortController();
            return runPrReview({
              ...opts,
              dryRun: true,
              preparedInput: {
                ...input,
                mode: "pr",
                pr: 1,
                scope: "full",
                target_base_sha: input.base_sha,
                full_added_lines: new Map(input.hunks.map((hunk) => [hunk.file, hunk.added_lines])),
              },
              signal: controller.signal,
              prepareSnapshot: async () => {
                preparations++;
                controller.abort(new DOMException("snapshot preparation reached", "AbortError"));
                controller.signal.throwIfAborted();
                return { status: "not-applicable", reason: "unreachable" };
              },
            });
          },
        });
        expect(reviews).toBe(1);
        expect(JSON.stringify(result)).not.toContain("does not support injected context or runner overrides");
        expect(preparations).toBe(1);
        expect(injectedRunner).toBeUndefined();
        expect(state.getPrState("owner/one", 1)?.last_attempted_sha ?? null).toBeNull();
        expect(provider.postCalls).toEqual([]);
      } finally {
        state.close();
        await cleanup();
      }
    });
  }
}

test("poll explicit runner still fails closed for qualifying GitNexus reviews", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(join(repos.one, "a.ts"), "export const value = 2;\n");
    await git(repos.one, ["commit", "-am", "source"]);
    const input = await prepareBranchInput(repos.one, "HEAD~1");
    let preparations = 0;
    const result = await runPollOnce(
      ConfigSchema.parse({ context: { provider: "gitnexus" }, repos: [{ path: repos.one, poll: true }] }),
      {
        state,
        runner: {
          name: "forbidden",
          check: async () => ({ ok: true, detail: "" }),
          run: async () => {
            throw new Error("must not dispatch");
          },
        },
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, input.head_sha)]]]),
        feedback: async () => ({ exitCode: 0 }),
        review: (opts) =>
          runPrReview({
            ...opts,
            dryRun: true,
            preparedInput: {
              ...input,
              mode: "pr",
              pr: 1,
              scope: "full",
              target_base_sha: input.base_sha,
              full_added_lines: new Map(input.hunks.map((hunk) => [hunk.file, hunk.added_lines])),
            },
            prepareSnapshot: async () => {
              preparations++;
              return { status: "not-applicable", reason: "must not prepare" };
            },
          }),
      },
    );
    expect(preparations).toBe(0);
    expect(
      result.diagnostics.some((item) =>
        item.message.includes("does not support injected context or runner overrides"),
      ),
    ).toBe(true);
  } finally {
    state.close();
    await cleanup();
  }
});

test("historical partial with no successful baseline suppresses only its attempted head", async () => {
  const { repos, cleanup } = await repoSet();
  const path = join(repos.one, "historical.db");
  const initial = await StateDb.open(path);
  initial.markPolled({ repo: "owner/one", number: 1, head_sha: sha2 });
  initial.startRun({ id: "historical", repo: "owner/one", pr: 1, mode: "pr" });
  initial.finishRun("historical", { status: "partial" });
  initial.close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE prs DROP COLUMN last_attempted_sha");
  raw
    .query("INSERT INTO run_events(run_id, sequence, event_json) VALUES (?, 1, ?)")
    .run("historical", JSON.stringify({ type: "run.started", head_sha: sha1 }));
  raw.close();
  const state = await StateDb.open(path);
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let calls = 0;
    const deps: PollDeps = {
      provider,
      state,
      review: async (opts) => {
        calls++;
        opts.onModelExecution?.(sha2);
        return { ...okReview(), exitCode: 2, runStatus: "partial" };
      },
      feedback: async () => ({ exitCode: 0 }),
    };
    await runPollOnce(postConfig(repos.one), deps);
    expect(calls).toBe(0);
    provider.setOpen("owner/one", [pr("owner/one", 1, sha2)]);
    await runPollOnce(postConfig(repos.one), deps);
    expect(calls).toBe(1);
    expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBeNull();
  } finally {
    state.close();
    await cleanup();
  }
});
test("failed oversized notices release the actual claimed head when the listed head is stale", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let posts = 0;
    provider.postReview = async () => {
      if (++posts === 1) throw new Error("notice failed");
      return { summaryId: "s", commentIds: {} };
    };
    let calls = 0;
    const deps: PollDeps = {
      provider,
      state,
      review: async (opts) => {
        opts.onModelExecution?.(sha2);
        calls++;
        return oversizedReview(100, 40);
      },
      feedback: async () => ({ exitCode: 0 }),
    };
    await runPollOnce(postConfig(repos.one), deps);
    expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBeNull();
    await runPollOnce(postConfig(repos.one), deps);
    await runPollOnce(postConfig(repos.one), deps);
    expect(calls).toBe(2);
    expect(posts).toBe(2);
    expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(sha1);
  } finally {
    state.close();
    await cleanup();
  }
});

test("delivered oversized notice retains its actual claim when local persistence fails", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let reviews = 0;
    let posts = 0;
    provider.postReview = async () => {
      posts++;
      return { summaryId: "delivered", commentIds: {} };
    };
    state.recordSuccessfulPost = () => {
      throw new Error("local persistence failed after delivery");
    };
    const deps: PollDeps = {
      provider,
      state,
      review: async (opts) => {
        reviews++;
        opts.onModelExecution?.(sha2);
        return oversizedReview(100, 40);
      },
      feedback: async () => ({ exitCode: 0 }),
    };
    const first = await runPollOnce(postConfig(repos.one), deps);
    expect(first.diagnostics.some((item) => item.message.includes("local persistence failed"))).toBe(true);
    expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBe(sha2);
    expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBeNull();
    provider.setOpen("owner/one", [pr("owner/one", 1, sha2)]);
    await runPollOnce(postConfig(repos.one), deps);
    expect(reviews).toBe(1);
    expect(posts).toBe(1);
    expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBe(sha2);
  } finally {
    state.close();
    await cleanup();
  }
});

for (const mode of ["unclaimed", "rejected", "newer"] as const) {
  test(`failed oversized notice preserves ${mode} claims`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    try {
      const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
      provider.postReview = async () => {
        throw new Error("notice failed");
      };
      const deps: PollDeps = {
        provider,
        state,
        review: async (opts) => {
          if (mode === "newer") opts.onModelExecution?.(sha2);
          state.claimReviewAttempt({
            repo: "owner/one",
            number: 1,
            head_sha: mode === "rejected" ? sha2 : sha1,
            exclusive: false,
          });
          if (mode === "rejected") opts.onModelExecution?.(sha2);
          return oversizedReview(100, 40);
        },
        feedback: async () => ({ exitCode: 0 }),
      };
      const result = await runPollOnce(postConfig(repos.one), deps);
      expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBe(mode === "rejected" ? sha2 : sha1);
      expect(result.diagnostics.some((diagnostic) => diagnostic.stage === "review")).toBe(true);
    } finally {
      state.close();
      await cleanup();
    }
  });
}
test("automatic attempts are durable after dispatch failures but pre-model failures retry", async () => {
  for (const claim of [false, true]) {
    const { repos, cleanup } = await repoSet();
    const path = join(repos.one, "attempts.db");
    let state = await StateDb.open(path);
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let calls = 0;
    let feedback = 0;
    const review: NonNullable<PollDeps["review"]> = async (opts) => {
      calls++;
      if (claim) opts.onModelExecution?.(sha1);
      throw new Error("review failed");
    };
    try {
      for (let tick = 0; tick < 3; tick++) {
        await runPollOnce(postConfig(repos.one), {
          provider,
          state,
          review,
          force: true,
          feedback: async () => {
            feedback++;
            return { exitCode: 0 };
          },
        });
        state.close();
        state = await StateDb.open(path);
      }
      expect(calls).toBe(claim ? 1 : 3);
      expect(feedback).toBe(3);
      expect(state.getPrState("owner/one", 1)?.last_reviewed_sha ?? null).toBeNull();
      expect(state.getPrState("owner/one", 1)?.last_attempted_sha ?? null).toBe(claim ? sha1 : null);
    } finally {
      state.close();
      await cleanup();
    }
  }
});

test("explicit commands retry claimed heads and suppress the next automatic tick", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.listIssueComments = async () => [issueComment("1", "@revu review")];
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    state.claimReviewAttempt({ repo: "owner/one", number: 1, head_sha: sha1, exclusive: true });
    let calls = 0;
    const deps: PollDeps = {
      provider,
      state,
      review: async (opts) => {
        expect(opts.automatic).toBe(false);
        opts.onModelExecution?.(sha1);
        calls++;
        return { ...okReview(), exitCode: 2, runStatus: "partial" };
      },
      feedback: async () => ({ exitCode: 0 }),
    };
    await runPollOnce(postConfig(repos.one), deps);
    await runPollOnce(postConfig(repos.one), deps);
    expect(calls).toBe(1);
    expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBe(sha1);
  } finally {
    state.close();
    await cleanup();
  }
});
test("draft polls preserve maintenance and heads until ready at the same SHA", async () => {
  for (const post of [false, true]) {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    try {
      const c = ConfigSchema.parse({
        repos: [
          {
            path: repos.one,
            poll: true,
            post,
            static: [{ name: "ci", runner: "ci", source: "annotations" }],
          },
        ],
      });
      seedPr(
        state,
        "owner/one",
        1,
        sha1,
        true,
        "<!-- revu:summary -->\n\n## revu review\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n",
      );
      state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1 });
      const draft = { ...pr("owner/one", 1, sha2), is_draft: true };
      const provider = new FakeVcs([["owner/one", [draft]]]);
      let reviews = 0;
      let feedback = 0;
      let statics = 0;
      const deps: PollDeps = {
        provider,
        state,
        review: async () => {
          reviews++;
          return okReview();
        },
        feedback: async () => {
          feedback++;
          return { exitCode: 0 };
        },
        staticRunner: () => ({
          kind: "ci",
          run: async () => {
            statics++;
            return { tool: "ci", status: "ok", findings: [] };
          },
        }),
      };
      const skipped = await runPollOnce(c, deps);
      expect(reviews).toBe(0);
      expect(feedback).toBe(1);
      expect(statics).toBe(1);
      expect(skipped.prs[0]).toMatchObject({ reviewed: false, feedback: true, staticResynced: true });
      expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBe(sha1);
      expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(sha1);
      provider.setOpen("owner/one", [{ ...draft, is_draft: false }]);
      const ready = await runPollOnce(c, deps);
      expect(reviews).toBe(1);
      expect(ready.prs[0]?.reviewed).toBe(true);
      expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(sha2);
    } finally {
      state.close();
      await cleanup();
    }
  }
});

test("trusted explicit review commands still review draft PRs", async () => {
  for (const command of ["review", "ultrareview"]) {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    try {
      const provider = new FakeVcs([["owner/one", [{ ...pr("owner/one", 1, sha1), is_draft: true }]]]);
      provider.listIssueComments = async () => [issueComment("1", `@revu ${command}`)];
      provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
      provider.addIssueCommentReaction = async () => undefined;
      state.initializeCommandCutoff({
        repo: "owner/one",
        number: 1,
        since: "2026-01-01T00:00:00.000Z",
        since_id: "0",
        after_id: "0",
      });
      const automatic: (boolean | undefined)[] = [];
      const result = await runPollOnce(postConfig(repos.one), {
        provider,
        state,
        review: async (opts) => {
          automatic.push(opts.automatic);
          return okReview();
        },
        feedback: async () => ({ exitCode: 0 }),
      });
      expect(automatic).toEqual([false]);
      expect(result.prs[0]).toMatchObject({ reviewed: true, feedback: true });
    } finally {
      state.close();
      await cleanup();
    }
  }
});

test("subscription exhaustion defers command and automatic reviews including overrides, preserving feedback/static and heads", async () => {
  for (const command of [false, "review", "ultrareview"] as const)
    for (const override of [false, true])
      for (const duringEyes of command ? [false, true] : [false]) {
        const { repos, cleanup } = await repoSet();
        const state = await StateDb.open(":memory:");
        const home = codexFixture("revu-poll-subscription-");
        try {
          const authFile = join(home, "private", "auth.json");
          const store = new CodexCredentialStore({
            home,
            authFile,
            repositoryRoots: [],
            context: { kind: "owner-local" },
          });
          if (!duringEyes)
            await new SubscriptionCoordinator(store, 2).observeExhaustion("known", Date.now() + 3600000);
          const c = ConfigSchema.parse({
            ...postConfig(repos.one),
            review: { profile: "standard" },
            engine: {
              direct: {
                endpoints: {
                  chatgpt: { transport: "openai-codex", auth_file: authFile },
                  api: { transport: "openai-compatible", base_url: "http://127.0.0.1:1234" },
                },
                models: { "subscription/**": "chatgpt", "**": "api" },
              },
            },
            models: { correctness: override ? "api/main" : "subscription/main" },
            repos: [
              {
                path: repos.one,
                poll: true,
                post: true,
                teachers: ["me"],
                static: [{ name: "ci", runner: "ci", source: "annotations" }],
              },
            ],
          });
          seedPr(
            state,
            "owner/one",
            1,
            sha1,
            true,
            "<!-- revu:summary -->\n\n## revu review\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n",
          );
          state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1 });
          const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]);
          if (command) {
            provider.issueComments = [issueComment("1", `@revu ${command}`)];
            provider.listIssueComments = async () => provider.issueComments;
            provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
            provider.addIssueCommentReaction = async (_ref, _id, reaction) => {
              if (duringEyes && reaction === "eyes")
                await new SubscriptionCoordinator(store, 2).observeExhaustion("known", Date.now() + 3600000);
            };
            state.initializeCommandCutoff({
              repo: "owner/one",
              number: 1,
              since: "2026-01-01T00:00:00.000Z",
              since_id: "0",
              after_id: "0",
            });
          }
          let reviews = 0;
          let feedback = 0;
          let statics = 0;
          const result = await runPollOnce(c, {
            provider,
            state,
            review: async () => {
              await preflightCodexModels(c, ["subscription/main"], { kind: "owner-local" });
              reviews++;
              return okReview();
            },
            feedback: async () => {
              feedback++;
              return { exitCode: 0 };
            },
            staticRunner: () => ({
              kind: "ci",
              run: async () => {
                statics++;
                return { tool: "ci", status: "ok", findings: [] };
              },
            }),
            ...(override ? { modelOverrides: { correctness: "subscription/override" } } : {}),
          });
          expect(reviews).toBe(0);
          expect(feedback).toBe(1);
          expect(statics).toBe(1);
          expect(result.prs[0]).toMatchObject({ reviewed: false, feedback: true, staticResynced: true });
          expect(
            result.diagnostics.some((d) => d.message.includes("subscription limit reached; resets at")),
          ).toBe(true);
          expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBe(sha1);
          expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(sha1);
          if (command) {
            expect(state.getPrState("owner/one", 1)?.commands_since_id).toBe("0");
            expect(state.listPendingPrCommands("owner/one", 1)).toEqual([]);
            const db = new Database(new SubscriptionCoordinator(store).path);
            db.query("UPDATE subscription_state SET resets_at=?").run(Date.now() - 1);
            db.close();
            provider.addIssueCommentReaction = async () => undefined;
            const intents: unknown[] = [];
            const deps: PollDeps = {
              provider,
              state,
              review: async (opts) => {
                intents.push({
                  full: opts.full,
                  profile: opts.profile,
                  automatic: opts.automatic,
                  reviewerEffort: opts.reviewerEffort,
                  correctnessSamples: opts.correctnessSamples,
                });
                state.recordSuccessfulPost({
                  repo: "owner/one",
                  pr: 1,
                  head_sha: sha2,
                  summary_comment_id: "s",
                  run_id: "owner/one#1",
                  findings: [],
                });
                return okReview();
              },
              feedback: async () => ({ exitCode: 0 }),
              ...(override ? { modelOverrides: { correctness: "subscription/override" } } : {}),
            };
            await runPollOnce(c, deps);
            await runPollOnce(c, deps);
            expect(intents).toEqual([
              {
                full: true,
                automatic: false,
                profile: command === "review" ? "standard" : "deep",
                reviewerEffort: command === "review" ? undefined : "high",
                correctnessSamples: command === "review" ? undefined : 3,
              },
            ]);
          }
        } finally {
          state.close();
          await cleanup();
          await rm(home, { recursive: true, force: true });
        }
      }
}, 30000);

test("poll admits only an explicit eligible fallback; uncertain or exhausted target defers", async () => {
  for (const classification of ["known", "uncertain"] as const) {
    for (const targetExhausted of [false, true]) {
      const { repos, cleanup } = await repoSet();
      const state = await StateDb.open(":memory:");
      const home = codexFixture("revu-poll-fallback-");
      try {
        const store = new CodexCredentialStore({
          home,
          authFile: join(home, "private", "auth.json"),
          repositoryRoots: [],
          context: { kind: "owner-local" },
        });
        await new SubscriptionCoordinator(store).observeExhaustion(classification, Date.now() + 3600000);
        const c = ConfigSchema.parse({
          ...postConfig(repos.one),
          engine: {
            direct: {
              endpoints: {
                sub: {
                  transport: "openai-codex",
                  auth_file: store.path,
                  model_map: { "subscription/main": "gpt-5.4" },
                },
                target: targetExhausted
                  ? {
                      transport: "openai-codex",
                      auth_file: store.path,
                      model_map: { "subscription/main": "gpt-5.4" },
                    }
                  : { transport: "openai-compatible", base_url: "http://127.0.0.1:1" },
              },
              models: { "**": "sub" },
              fallback: { sub: "target" },
            },
          },
          models: {
            correctness: "subscription/main",
            correctness_tests: "subscription/main",
            guidelines: "subscription/main",
            verifier: "subscription/main",
            gate: "subscription/main",
            classifier: "subscription/main",
          },
          review: { profile: "standard" },
          repos: [{ path: repos.one, poll: true, post: true }],
        });
        let reviews = 0;
        const result = await runPollOnce(c, {
          provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
          state,
          review: async (opts) => {
            await decoratedReviewRunner(opts).freezeRoutes?.(["subscription/main"], () => {});
            reviews++;
            return okReview();
          },
          feedback: async () => ({ exitCode: 0 }),
        });
        const eligible = classification === "known" && !targetExhausted;
        expect(reviews).toBe(eligible ? 1 : 0);
        expect(result.prs[0]?.reviewed).toBe(eligible);
      } finally {
        state.close();
        await cleanup();
        await rm(home, { recursive: true, force: true });
      }
    }
  }
});

test("poll selects only enabled repos and lists current user PRs", async () => {
  const { repos, cleanup } = await repoSet();
  try {
    const provider = new FakeVcs([
      ["owner/one", [pr("owner/one", 1, sha1)]],
      ["owner/two", [pr("owner/two", 2, sha2)]],
    ]);
    const state = await StateDb.open(":memory:");
    const reviewed: number[] = [];
    const result = await runPollOnce(config(repos), {
      provider,
      state,
      review: async (opts) => {
        reviewed.push(opts.number);
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(result.repos).toBe(1);
    expect(provider.listCalls).toEqual([{ repo: "owner/one", author: "me" }]);
    expect(reviewed).toEqual([1]);
    state.close();
  } finally {
    await cleanup();
  }
});

test("poll forwards delta-class routing config to the PR review", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let deltaClasses: boolean | undefined;
    const baseConfig = config(repos);
    const pollConfig = ConfigSchema.parse({
      ...baseConfig,
      review: { ...baseConfig.review, delta_classes: true },
    });
    await runPollOnce(pollConfig, {
      provider,
      state,
      review: async (opts) => {
        deltaClasses = opts.config.review.delta_classes;
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(deltaClasses).toBe(true);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll forwards configDir to review and feedback", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const configDir = "/tmp/revu-config";
    let reviewDir: string | undefined;
    let feedbackDir: string | undefined;
    await runPollOnce(config(repos), {
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
      state,
      configDir,
      review: async (opts) => {
        reviewDir = opts.configDir;
        return okReview();
      },
      feedback: async (opts) => {
        feedbackDir = opts.configDir;
        return { exitCode: 0 };
      },
    });
    expect(reviewDir).toBe(configDir);
    expect(feedbackDir).toBe(configDir);
  } finally {
    state.close();
    await cleanup();
  }
});

test("app poll lists all PRs then filters configured authors", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([
      ["owner/one", [pr("owner/one", 1, sha1), { ...pr("owner/one", 2, sha2), author: "other" }]],
    ]);
    const reviewed: number[] = [];
    const result = await runPollOnce(
      ConfigSchema.parse({
        github: { auth: "app", app_id: 1 },
        repos: [{ path: repos.one, poll: true, authors: ["ME"] }],
      }),
      {
        provider,
        state,
        review: async (opts) => {
          reviewed.push(opts.number);
          return okReview();
        },
        feedback: async () => ({ exitCode: 0 }),
      },
    );
    expect(provider.listCalls).toEqual([{ repo: "owner/one" }]);
    expect(reviewed).toEqual([1]);
    expect(result.prs.map((item) => item.pr)).toEqual([1]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll skips fresh reviews but syncs feedback", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(state, "owner/one", 1, sha1);
    state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1 });
    let reviews = 0;
    const feedback: number[] = [];
    const result = await runPollOnce(config(repos), {
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
      state,
      review: async () => {
        reviews += 1;
        return okReview();
      },
      feedback: async (opts) => {
        feedback.push(opts.pr ?? 0);
        return { exitCode: 0 };
      },
    });
    expect(reviews).toBe(0);
    expect(feedback).toEqual([1]);
    expect(result.prs[0]).toMatchObject({ reviewed: false, feedback: true });
  } finally {
    state.close();
    await cleanup();
  }
});

test("posting polls remember no-op heads without starving pending CI or partial retries", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(
      state,
      "owner/one",
      1,
      sha1,
      true,
      "<!-- revu:summary -->\n\n## revu review\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n",
    );
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]);
    const cfg = ConfigSchema.parse({
      repos: [
        {
          path: repos.one,
          poll: true,
          post: true,
          static: [{ name: "ci", runner: "ci", source: "annotations" }],
        },
      ],
    });
    let reviews = 0;
    let statics = 0;
    const snapshot = await prepareBranchInput(repos.one, "HEAD");
    const deps: PollDeps = {
      provider,
      state,
      review: async (opts) => {
        reviews++;
        return runPrReview({
          ...opts,
          preparedInput: {
            ...snapshot,
            mode: "pr",
            pr: 1,
            head_sha: sha2,
            scope: "incremental",
            scope_reason: "unchanged rewrite",
            full_added_lines: new Map(),
            target_base_sha: snapshot.base_sha,
          },
        });
      },
      feedback: async () => ({ exitCode: 0 }),
      staticRunner: () => ({
        kind: "ci",
        run: async () => {
          statics++;
          return { tool: "ci", status: "pending", findings: [] };
        },
      }),
    };
    for (let i = 0; i < 2; i++) {
      const result = await runPollOnce(cfg, deps);
      expect(result.diagnostics).toEqual([]);
      expect(result.prs[0]).toMatchObject({ reviewed: false, staticResynced: true });
      expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBe(sha1);
      expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(sha2);
    }
    expect(reviews).toBe(1);
    expect(statics).toBe(2);
    // Only CI resynchronization may update the existing summary, never an empty review.
    for (const post of provider.postCalls) {
      expect(post.existingSummaryId).toBe("s");
      expect(post.comments).toEqual([]);
      expect(post.summaryMarkdown).toContain("| ci | pending | 0 |");
      expect(post.summaryMarkdown).not.toContain("nothing reviewed");
    }
    // A model attempt protects this partial head without advancing the successful baseline.
    const sha3 = "3".repeat(40);
    provider.setOpen("owner/one", [pr("owner/one", 1, sha3)]);
    deps.review = async (opts) => {
      opts.onModelExecution?.(sha3);
      reviews++;
      return { ...okReview(), exitCode: 2, runStatus: "partial" };
    };
    for (let tick = 0; tick < 3; tick++) await runPollOnce(cfg, deps);
    expect(reviews).toBe(2);
    expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBe(sha3);
    provider.setOpen("owner/one", [pr("owner/one", 1, "4".repeat(40))]);
    deps.review = async (opts) => {
      expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBe(sha1);
      opts.onModelExecution?.("4".repeat(40));
      reviews++;
      return { ...okReview(), exitCode: 2, runStatus: "partial" };
    };
    await runPollOnce(cfg, deps);
    expect(reviews).toBe(3);
    expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBe(sha1);
  } finally {
    state.close();
    await cleanup();
  }
});

for (const requestedProfile of ["quick", "standard", "scan", "deep"]) {
  test(`poll no-op suppression respects requested ${requestedProfile}`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    try {
      state.startRun({ id: "baseline", repo: "owner/one", pr: 1, mode: "pr" });
      state.recordSuccessfulPost({
        repo: "owner/one",
        pr: 1,
        head_sha: sha1,
        summary_comment_id: "s",
        run_id: "baseline",
        findings: [],
        profile: "standard",
      });
      state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1, nothingReviewed: true });
      let reviews = 0;
      const result = await runPollOnce(
        ConfigSchema.parse({
          repos: [{ path: repos.one, poll: true, post: true, profile: requestedProfile }],
        }),
        {
          provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
          state,
          review: async () => {
            reviews++;
            return okReview();
          },
          feedback: async () => ({ exitCode: 0 }),
        },
      );
      expect(result.diagnostics).toEqual([]);
      expect(reviews).toBe(requestedProfile === "deep" ? 1 : 0);
      expect(result.prs[0]?.reviewed).toBe(requestedProfile === "deep");
    } finally {
      state.close();
      await cleanup();
    }
  });
}

for (const reopen of ["deep", "fresh"] as const) {
  test(`poll reopens filtered-empty scope with ${reopen}`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    try {
      await writeFile(join(repos.one, "a.ts"), "export const value = 2;\n");
      await git(repos.one, ["commit", "-am", "source"]);
      const snapshot = await prepareBranchInput(repos.one, "HEAD~1");
      const base = snapshot.base_sha;
      const headA = snapshot.head_sha;
      await snapshot.cleanup();
      await writeFile(join(repos.one, "ignored.generated.ts"), "generated\n");
      await git(repos.one, ["add", "."]);
      await git(repos.one, ["commit", "-m", "ignored only"]);
      const next = await prepareBranchInput(repos.one, "HEAD~1");
      const headB = next.head_sha;
      await next.cleanup();
      const info = { ...pr("owner/one", 1, headB), base_sha: base };
      const provider = new FakeVcs([["owner/one", [info]]]);
      provider.prInfo = async () => info;
      (provider as VcsProvider).checkoutWorktree = async (_info: PrInfo, path: string) => {
        await git(repos.one, ["worktree", "add", "--detach", path, headB]);
      };
      state.startRun({ id: "baseline", repo: "owner/one", pr: 1, mode: "pr" });
      state.recordSuccessfulPost({
        repo: "owner/one",
        pr: 1,
        head_sha: headA,
        summary_comment_id: "s",
        run_id: "baseline",
        findings: [],
        profile: "standard",
      });
      const cfg = ConfigSchema.parse({
        hindsight: { enabled: false },
        models: { correctness: "fake" },
        profiles: { standard: { verify: false }, deep: { verify: false } },
        review: { reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
        repos: [{ path: repos.one, poll: true, post: true, profile: "standard" }],
      });
      let reviews = 0;
      let modelCalls = 0;
      const deps: PollDeps = {
        provider,
        state,
        feedback: async () => ({ exitCode: 0 }),
        review: async (opts) => {
          reviews++;
          return runPrReview({
            ...opts,
            ...(reopen === "fresh" && reviews > 1 ? { fresh: true } : {}),
            runner: {
              name: "fake",
              check: async () => ({ ok: true, detail: "ok" }),
              signature: async () => "test",
              run: async () => {
                modelCalls++;
                return {
                  text: "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
                  tokens_est: 0,
                  steps: 1,
                  usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
                };
              },
            },
            context: {
              name: "fake",
              toolHints: () => "",
              riskReport: async () => ({ status: "ok", entries: [], summary: "" }),
              excerpt: async () => "",
              check: async () => ({ ok: true, detail: "ok" }),
            },
            noCache: true,
            stdout: () => undefined,
          });
        },
      };
      const first = await runPollOnce(cfg, deps);
      expect(first.diagnostics).toEqual([]);
      expect(first.prs[0]?.reviewed).toBe(false);
      expect(provider.postCalls).toHaveLength(0);
      expect(modelCalls).toBe(0);
      expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBe(headA);
      const repoConfig = cfg.repos[0];
      if (!repoConfig) throw new Error("missing test repo");
      repoConfig.profile = "deep";
      const second = await runPollOnce(cfg, deps);
      expect(second.diagnostics).toEqual([]);
      expect(second.prs[0]?.reviewed).toBe(true);
      expect(modelCalls).toBeGreaterThan(0);
      expect(provider.postCalls).toHaveLength(1);
      expect(state.getPrState("owner/one", 1)).toMatchObject({
        last_reviewed_sha: headB,
        last_reviewed_profile: "deep",
      });
      const third = await runPollOnce(cfg, deps);
      expect(third.diagnostics).toEqual([]);
      expect(third.prs[0]?.reviewed).toBe(false);
      expect(reviews).toBe(2);
      expect(provider.postCalls).toHaveLength(1);
    } finally {
      state.close();
      await cleanup();
    }
  }, 30_000);
}

test("poll reviews changed PRs", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(state, "owner/one", 1, sha1);
    state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1 });
    const reviewed: string[] = [];
    await runPollOnce(config(repos), {
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]),
      state,
      review: async (opts) => {
        reviewed.push(opts.repo ?? "");
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviewed).toEqual([await realpath(repos.one)]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll forwards automatic routing only for a new head", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const automatic: unknown[] = [];
    await runPollOnce(config(repos), {
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
      state,
      review: async (opts) => {
        automatic.push(opts.automatic);
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(automatic).toEqual([true]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll reviews a force-pushed head once using poll continuity", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(state, "owner/one", 1, sha1);
    state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1 });
    const marked: string[] = [];
    const markPolled = state.markPolled.bind(state);
    state.markPolled = (input) => {
      marked.push(input.head_sha);
      markPolled(input);
    };
    const reviewed: number[] = [];
    for (const head of [sha2, sha2]) {
      await runPollOnce(config(repos), {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, head)]]]),
        state,
        review: async (opts) => {
          reviewed.push(opts.number);
          return okReview();
        },
        feedback: async () => ({ exitCode: 0 }),
      });
    }
    expect(reviewed).toEqual([1]);
    expect(marked).toEqual([sha2]);
    expect(state.getPrState("owner/one", 1)).toMatchObject({
      last_reviewed_sha: sha1,
      last_polled_sha: sha2,
    });
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll decorator excludes its run ID and rereads the ledger on every dispatch", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const accounting = spyOn(state, "dailyRunCostAccounting");
  const now = new Date().toISOString();
  let dispatches = 0;
  let runId: string | undefined;
  try {
    const result = await runPollOnce(
      ConfigSchema.parse({
        poll: { max_daily_cost_usd: 1 },
        repos: [{ path: repos.one, poll: true }],
      }),
      {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
        state,
        now: () => now,
        feedback: async () => ({ exitCode: 0 }),
        review: async (opts) => {
          runId = opts.runId;
          if (!runId) throw new Error("missing run ID");
          state.startRun({ id: runId, repo: "owner/one", pr: 1, mode: "pr" });
          const base: Runner = {
            name: "metered",
            check: async () => ({ ok: true, detail: "offline" }),
            billingForModel: () => "api",
            run: async () => {
              dispatches++;
              return {
                text: "[]",
                tokens_est: 0,
                steps: 0,
                usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
              };
            },
          };
          if (!opts.wrapRunner) throw new Error("missing decorator");
          const runner = opts.wrapRunner(base, "a".repeat(40));
          opts.onModelExecution?.(sha1);
          await runner.run({ agent: "gate", model: "paid", cwd: repos.one, prompt: "" });
          // A different in-flight run makes the ledger incomplete between dispatches.
          state.startRun({ id: "concurrent", repo: "owner/one", mode: "pr" });
          await runner.run({ agent: "reviewer", model: "paid", cwd: repos.one, prompt: "" });
          return okReview();
        },
      },
    );
    expect(dispatches).toBe(1);
    expect(result.diagnostics.some((item) => item.message.includes("Daily dollar budget unavailable"))).toBe(
      true,
    );
    expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBe(sha1);
    if (!runId) throw new Error("review was not invoked");
    expect(accounting.mock.calls.filter(([options]) => options?.excludeRunId === runId)).toEqual([
      [{ repo: "owner/one", now: now, excludeRunId: runId }],
      [{ repo: "owner/one", now: now, excludeRunId: runId }],
    ]);
  } finally {
    accounting.mockRestore();
    state.close();
    await cleanup();
  }
});

for (const outcome of ["throw", "refused", "subscription"] as const) {
  test(`poll releases only budget-denied automatic claims (${outcome})`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    let dispatches = 0;
    const runner: Runner = {
      name: "actual",
      check: async () => ({ ok: true, detail: "" }),
      billingForModel: () => (outcome === "subscription" ? "subscription" : "api"),
      run: async () => {
        dispatches++;
        return {
          text: "[]",
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        };
      },
    };
    const deps: PollDeps = {
      state,
      runner,
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
      feedback: async () => ({ exitCode: 0 }),
      review: async (opts) => {
        opts.onModelExecution?.(sha1);
        try {
          await decoratedReviewRunner(opts).run({
            model: "model",
            agent: "reviewer",
            cwd: repos.one,
            prompt: "",
          });
        } catch (error) {
          if (outcome === "throw") throw error;
          return { ...okReview(), exitCode: 2 };
        }
        return outcome === "subscription" ? { ...okReview(), exitCode: 2 } : okReview();
      },
    };
    try {
      const config = ConfigSchema.parse({
        poll: { max_daily_cost_usd: 0 },
        repos: [{ path: repos.one, poll: true }],
      });
      await runPollOnce(config, deps);
      expect(state.getPrState("owner/one", 1)?.last_attempted_sha ?? null).toBe(
        outcome === "subscription" ? sha1 : null,
      );
      expect(dispatches).toBe(outcome === "subscription" ? 1 : 0);
      await runPollOnce({ ...config, poll: { max_daily_cost_usd: 1 } }, deps);
      expect(dispatches).toBe(1);
      expect(state.getPrState("owner/one", 1)?.last_attempted_sha).toBe(sha1);
    } finally {
      state.close();
      await cleanup();
    }
  });
}

for (const stage of ["inactive", "verify", "walkthrough", "gate", "cheap"] as const) {
  test(`poll subscription admission selects executable routes (${stage})`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    const frozen: string[][] = [];
    const runner: Runner = {
      name: "selection",
      check: async () => ({ ok: true, detail: "" }),
      run: async () => ({
        text: "[]",
        tokens_est: 0,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      }),
      freezeRoutes: async (models) => {
        frozen.push([...models]);
      },
      billingForModel: (model) => (model === "sub" ? "subscription" : "api"),
    };
    const reviewed: number[] = [];
    const config = ConfigSchema.parse({
      models: {
        correctness: "sub",
        correctness_tests: "paid",
        verifier: "paid",
        gate: "paid",
        classifier: "paid",
        security: "paid",
        guidelines: "paid",
      },
      profiles: { standard: { reviewers: ["correctness"], verify: stage === "verify" } },
      review: {
        reviewers: ["correctness"],
        review_tests: stage === "cheap" ? "cheap" : "skip",
        walkthrough: stage === "walkthrough",
        gate: stage === "gate" ? "on" : "off",
        escalate_on_risk: false,
      },
      review_explicit_overrides: ["reviewers"],
      poll: { max_daily_cost_usd: 0 },
      repos: [{ path: repos.one, poll: true, profile: "standard" }],
    });
    try {
      await runPollOnce(config, {
        state,
        runner,
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
        review: async (opts) => {
          if (!opts.runId) throw new Error("missing review receipt id");
          state.startRun({ id: opts.runId, repo: "owner/one", mode: "pr" });
          const actual = decoratedReviewRunner(opts);
          if (!actual) throw new Error("missing dispatch guard");
          const models = stage === "inactive" ? ["sub"] : ["sub", "paid"];
          await actual.freezeRoutes?.(models, () => {});
          for (const model of models)
            await actual.run({ agent: "reviewer", model, cwd: repos.one, prompt: "test" });
          reviewed.push(opts.number);
          return okReview();
        },
        feedback: async () => ({ exitCode: 0 }),
      });
      expect(reviewed).toEqual(stage === "inactive" ? [1] : []);
      expect(frozen[0]).toEqual(stage === "inactive" ? ["sub"] : ["sub", "paid"]);
    } finally {
      state.close();
      await cleanup();
    }
  });
}
for (const route of [
  "subscription",
  "exhausted",
  "incomplete",
  "api",
  "mixed",
  "unknown",
  "fallback",
] as const) {
  test(`poll zero-dollar cap admits only frozen subscription routes (${route})`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    let frozen = false;
    const runner: Runner = {
      name: "route",
      check: async () => ({ ok: true, detail: "" }),
      run: async () => ({
        text: "[]",
        tokens_est: 0,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      }),
      freezeRoutes: async () => {
        frozen = true;
      },
      billingForModel: (model) =>
        !frozen || route === "unknown"
          ? undefined
          : ["subscription", "exhausted", "incomplete"].includes(route)
            ? "subscription"
            : route === "mixed" && model !== "openai/gpt-5.5"
              ? "subscription"
              : "api",
    };
    const reviews: number[] = [];
    try {
      if (route === "exhausted" || route === "incomplete") {
        state.startRun({ id: "prior", repo: "owner/one", mode: "pr" });
        state.finishRun("prior", { cost_usd: 1, cost_complete: route !== "incomplete" });
      }
      const config = ConfigSchema.parse({
        poll: { max_daily_cost_usd: 0 },
        repos: [{ path: repos.one, poll: true }],
      });
      await runPollOnce(config, {
        state,
        runner,
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
        review: async (opts) => {
          const actual = decoratedReviewRunner(opts);
          if (!actual) throw new Error("missing guard");
          const models = route === "mixed" ? ["sub", "openai/gpt-5.5"] : ["openai/gpt-5.5"];
          await actual.freezeRoutes?.(models, () => {});
          for (const model of models)
            await actual.run({ agent: "reviewer", model, cwd: repos.one, prompt: "test" });
          reviews.push(opts.number);
          return okReview();
        },
        feedback: async () => ({ exitCode: 0 }),
      });
      expect(frozen).toBe(route !== "incomplete");
      expect(reviews).toEqual(route === "subscription" || route === "exhausted" ? [1] : []);
    } finally {
      state.close();
      await cleanup();
    }
  });
}
for (const mixed of [false, true]) {
  test(`poll dollar admission uses real components, mixed=${mixed}`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    const day = "2026-10-15T12:00:00.000Z";
    try {
      state.startRun({ id: "gateway", repo: "owner/one", mode: "pr", started_at: day });
      state.finishRun("gateway", {
        cost_usd: 100,
        cost_complete: false,
        cost_components: {
          subscription: { cost_usd: 100, cost_complete: false },
          ...(mixed ? { api: { cost_usd: 0, cost_complete: false } } : {}),
        },
      });
      const reviewed: number[] = [];
      const result = await runPollOnce(
        ConfigSchema.parse({
          poll: { max_daily_cost_usd: 1 },
          repos: [{ path: repos.one, poll: true }],
        }),
        {
          state,
          now: () => day,
          provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
          review: async (opts) => {
            reviewed.push(opts.number);
            return okReview();
          },
          feedback: async () => ({ exitCode: 0 }),
        },
      );
      expect(reviewed).toEqual(mixed ? [] : [1]);
      expect(result.diagnostics.some(({ message }) => message.includes("accounting incomplete"))).toBe(mixed);
    } finally {
      state.close();
      await cleanup();
    }
  });
}

test("poll suppresses the planned chunk tip", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const tips: unknown[] = [];
    await runPollOnce(config(repos), {
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
      state,
      review: async (opts) => {
        tips.push(opts.showPollTip);
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(tips).toEqual([false]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("trivial local run does not close subsequent capped poll admission", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const snapshot = await prepareBranchInput(repos.one, "HEAD");
    await runLocalReview({
      mode: "branch",
      repo: repos.one,
      runId: "trivial-before-poll",
      preparedInput: snapshot,
      state,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      runner: {
        name: "unused",
        check: async () => ({ ok: true, detail: "ok" }),
        run: async () => {
          throw new Error("must not run");
        },
      },
    });
    expect(state.getRun("trivial-before-poll")).toMatchObject({
      status: "completed",
      cost_usd: 0,
      cost_complete: 1,
    });
    const reviews: number[] = [];
    const result = await runPollOnce(
      ConfigSchema.parse({ poll: { max_daily_cost_usd: 1 }, repos: [{ path: repos.one, poll: true }] }),
      {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
        state,
        review: async (opts) => {
          reviews.push(opts.number);
          return okReview();
        },
        feedback: async () => ({ exitCode: 0 }),
      },
    );
    expect(reviews).toEqual([1]);
    expect(result.diagnostics).toEqual([]);
  } finally {
    state.close();
    await cleanup();
  }
});

for (const noCache of [true, false]) {
  for (const post of [false, true]) {
    for (const unknown of [false, true]) {
      test(`poll production oversized then normal known-zero (post ${post}, unknown ${unknown}, noCache ${noCache})`, async () => {
        const { repos, cleanup } = await repoSet();
        const state = await StateDb.open(":memory:");
        try {
          await writeFile(join(repos.one, "a.ts"), "two\n");
          await git(repos.one, ["commit", "-am", "head"]);
          const snapshot = await prepareBranchInput(repos.one, "HEAD~1");
          const head = snapshot.head_sha;
          await snapshot.cleanup();
          const config = ConfigSchema.parse({
            hindsight: { enabled: false },
            poll: { max_daily_cost_usd: 1 },
            models: { correctness: "priced" },
            prices: { priced: { input: 1, output: 1 } },
            profiles: { standard: { verify: false } },
            review: {
              profile: "standard",
              max_planned_runs: 2,
              reviewers: ["correctness"],
              samples: { correctness: 1 },
            },
            review_explicit_overrides: ["reviewers", "samples"],
            repos: [
              {
                path: repos.one,
                poll: true,
                post,
                static: [{ name: "ci", runner: "ci", source: "annotations" }],
              },
            ],
          });
          seedPr(
            state,
            "owner/one",
            2,
            sha1,
            true,
            "<!-- revu:summary -->\n\n## revu review\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n",
          );
          state.finishRun("owner/one#2", { cost_usd: 0, cost_complete: true });
          state.markPolled({ repo: "owner/one", number: 2, head_sha: sha1 });
          const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, head), pr("owner/one", 2, head)]]]);
          const calls: { pr: number; result: PrReviewResult; modelCalls: number }[] = [];
          const feedback: number[] = [];
          const result = await runPollOnce(config, {
            provider,
            state,
            review: async (opts) => {
              const modelCalls: RunOptions[] = [];
              const runner: Runner = {
                name: "fake",
                check: async () => ({ ok: true, detail: "ok" }),
                signature: async () => "test",
                run: async (options) => {
                  modelCalls.push(options);
                  return {
                    text: "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
                    tokens_est: 0,
                    steps: 1,
                    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
                    usageComplete: true,
                  };
                },
              };
              const input = await prepareBranchInput(repos.one, "HEAD~1");
              const review = await runPrReview({
                ...opts,
                runner,
                ...(noCache ? { noCache: true } : {}),
                ...(opts.number === 1 ? { correctnessSamples: 3 as const } : {}),
                context: {
                  name: "fake",
                  toolHints: () => "",
                  riskReport: async () => ({ status: "ok", entries: [], summary: "" }),
                  excerpt: async () => "",
                  check: async () => ({ ok: true, detail: "ok" }),
                },
                preparedInput: {
                  ...input,
                  mode: "pr",
                  pr: opts.number,
                  scope: "full",
                  target_base_sha: input.base_sha,
                  full_added_lines: new Map(input.hunks.map((hunk) => [hunk.file, hunk.added_lines])),
                },
                staticRunner: () => ({
                  kind: "ci",
                  run: async () => ({ tool: "ci", status: "ok", findings: [] }),
                }),
                outputFormat: "stream-json",
                stdout: () => undefined,
              });
              calls.push({ pr: opts.number, result: review, modelCalls: modelCalls.length });
              if (unknown && opts.number === 1)
                state.startRun({ id: "unknown", repo: "owner/one", mode: "pr" });
              return review;
            },
            feedback: async (opts) => {
              feedback.push(opts.pr ?? 0);
              return { exitCode: 0 };
            },
            staticRunner: () => ({
              kind: "ci",
              run: async () => ({ tool: "ci", status: "ok", findings: [] }),
            }),
          });
          expect(calls.map((call) => call.pr)).toEqual(unknown ? [1] : [1, 2]);
          expect(calls[0]).toMatchObject({
            modelCalls: 0,
            result: { exitCode: 2, refusalReason: "size", plannedRuns: 3, maxPlannedRuns: 2 },
          });
          const firstRunId = calls[0]?.result.runId;
          if (!firstRunId) throw new Error("missing producer run ID");
          expect(state.getRun(firstRunId)).toMatchObject({
            status: "refused",
            cost_usd: 0,
            cost_complete: 1,
            planned: 3,
            completed: 0,
            successful: 0,
            failed: 0,
          });
          const terminal = state
            .listOutputEvents(firstRunId)
            .map(({ event }) => event)
            .filter((event) => event.type === "run.completed" || event.type === "run.failed");
          expect(terminal).toHaveLength(1);
          expect(terminal[0]).toMatchObject({
            type: "run.completed",
            exit_code: 2,
            stats: { cost_usd: 0, cost_complete: true },
          });
          if (!unknown) {
            expect(calls[1]).toMatchObject({ modelCalls: 1, result: { exitCode: 0 } });
            expect(result.diagnostics).toEqual([]);
          } else
            expect(result.diagnostics.map(({ message }) => message)).toContain(
              "daily cost accounting incomplete: known lower bound $0.00; automatic spending deferred",
            );
          expect(feedback).toEqual([1, 2]);
          expect(result.prs[1]).toMatchObject({
            reviewed: !unknown,
            feedback: true,
            staticResynced: unknown,
          });
          expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(head);
          expect(state.getPrState("owner/one", 1)?.last_reviewed_sha ?? null).toBeNull();
          expect(state.getPrState("owner/one", 2)?.last_polled_sha).toBe(unknown ? sha1 : head);
          expect(state.getPrState("owner/one", 2)?.last_reviewed_sha).toBe(unknown || !post ? sha1 : head);
          expect(state.dailyRunCostAccounting({ repo: "owner/one" })).toEqual({
            cost_usd: 0,
            cost_complete: !unknown,
          });
        } finally {
          state.close();
          await cleanup();
        }
      }, 20_000);
    }
  }
}

test("poll stops reviews at the per-repo daily cost limit", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const reviews: number[] = [];
    const result = await runPollOnce(
      ConfigSchema.parse({ poll: { max_daily_cost_usd: 1 }, repos: [{ path: repos.one, poll: true }] }),
      {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1), pr("owner/one", 2, sha2)]]]),
        state,
        runner: {
          name: "metered",
          check: async () => ({ ok: true, detail: "" }),
          billingForModel: () => "api",
          run: async () => ({
            text: "[]",
            steps: 0,
            tokens_est: 0,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
          }),
        },
        review: async (opts) => {
          await decoratedReviewRunner(opts).run({
            model: "metered",
            agent: "reviewer",
            cwd: repos.one,
            prompt: "",
          });
          reviews.push(opts.number);
          state.startRun({ id: `cost-${opts.number}`, repo: "owner/one", pr: opts.number, mode: "pr" });
          state.finishRun(`cost-${opts.number}`, { cost_usd: 1, cost_complete: true });
          return okReview();
        },
        feedback: async () => ({ exitCode: 0 }),
      },
    );
    expect(reviews).toEqual([1]);
    expect(result.diagnostics).toHaveLength(2);
    expect(result.diagnostics[0]?.message).toContain("daily cost limit reached");
  } finally {
    state.close();
    await cleanup();
  }
});

for (const billing of ["subscription", "mixed", "api", "cached"] as const) {
  test(`poll daily admission excludes notional costs without charging cache reuse (${billing})`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    const reviews: number[] = [];
    const feedback: number[] = [];
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const base = {
      reviewer: "correctness" as const,
      chunk: 0,
      sample: 1,
      tokens_est: 1,
      model: "model",
      usage,
      usage_complete: true,
    };
    const { complete, ...measured } = codexUsage({
      input_tokens: 1_000_000,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
    });
    const instances: ReviewerInstanceStats[] = [
      ...(billing === "subscription" || billing === "mixed"
        ? [
            {
              ...base,
              billing: "subscription" as const,
              usage: { ...measured, turns: 1 },
              usage_complete: complete,
            },
          ]
        : []),
      ...(billing === "api" || billing === "mixed"
        ? [{ ...base, chunk: 1, billing: "api" as const, fallback_from: "codex", cost_reported: 0.5 }]
        : []),
    ];
    const cost = billing === "mixed" || billing === "api" ? 0.5 : 0;
    const snapshots: ReturnType<typeof aggregateInstanceCosts>[] = [];
    try {
      const config = ConfigSchema.parse({
        prices: { model: { input: 1.25, output: 2 } },
        poll: { max_daily_cost_usd: 1 },
        repos: [{ path: repos.one, poll: true }],
      });
      const result = await runPollOnce(config, {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1), pr("owner/one", 2, sha2)]]]),
        state,
        review: async (opts) => {
          reviews.push(opts.number);
          const totals = aggregateInstanceCosts(instances, {}, config.prices);
          snapshots.push(totals);
          state.startRun({
            id: `notional-${opts.number}`,
            repo: "owner/one",
            pr: opts.number,
            mode: "pr",
            instances,
          });
          state.finishRun(`notional-${opts.number}`, totals);
          // A reused chunk is zero new spend, not another notional/API request.
          state.startRun({ id: `cached-${opts.number}`, repo: "owner/one", mode: "pr" });
          state.finishRun(`cached-${opts.number}`, {
            cost_usd: 0,
            cost_complete: true,
            cost_components: {},
            chunks_reused: 1,
          });
          return okReview();
        },
        feedback: async (opts) => {
          feedback.push(opts.pr ?? 0);
          return { exitCode: 0 };
        },
      });
      const exhausted = false;
      expect(snapshots).toHaveLength(reviews.length);
      for (const snapshot of snapshots) {
        expect(snapshot.cost_usd).toBe(cost);
        expect(snapshot.cost_complete).toBe(billing !== "subscription" && billing !== "mixed");
      }
      expect(reviews).toEqual(exhausted ? [1] : [1, 2]);
      expect(feedback).toEqual([1, 2]);
      expect(state.dailyRunCost({ repo: "owner/one" })).toBe(cost * reviews.length);
      expect(result.prs[1]?.reviewed).toBe(!exhausted);
      expect(result.diagnostics.map(({ message }) => message)).toEqual(
        exhausted
          ? [
              `daily cost accounting incomplete: known lower bound $${cost.toFixed(2)}; automatic spending deferred`,
            ]
          : [],
      );
      if (exhausted) {
        expect(state.getPrState("owner/one", 2)?.last_reviewed_sha ?? null).toBeNull();
        expect(state.getPrState("owner/one", 2)?.last_polled_sha ?? null).toBeNull();
      }
    } finally {
      state.close();
      await cleanup();
    }
  });
}

for (const scenario of ["subscription-zero", "mixed", "api", "complete-zero", "cached", "no-cap"] as const) {
  test(`poll completeness admission preserves lower bounds and feedback (${scenario})`, async () => {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    try {
      const incomplete = scenario === "subscription-zero" || scenario === "mixed" || scenario === "no-cap";
      const apiCost = scenario === "mixed" || scenario === "api" ? 0.25 : 0;
      const instances: ReviewerInstanceStats[] =
        scenario === "cached"
          ? []
          : [
              {
                reviewer: "correctness",
                chunk: 0,
                sample: 1,
                tokens_est: 0,
                model: "priced",
                billing: incomplete ? "subscription" : "api",
                usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
                usage_complete: !incomplete,
              },
            ];
      if (apiCost)
        instances.push({
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          tokens_est: 1,
          model: "priced",
          billing: "api",
          cost_reported: apiCost,
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          usage_complete: true,
        });
      const config = ConfigSchema.parse({
        prices: { priced: { input: 1, output: 1 } },
        poll: scenario === "no-cap" ? {} : { max_daily_cost_usd: 1 },
        repos: [{ path: repos.one, poll: true }],
      });
      const reviews: number[] = [];
      const feedback: number[] = [];
      const snapshots: ReturnType<typeof aggregateInstanceCosts>[] = [];
      const result = await runPollOnce(config, {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1), pr("owner/one", 2, sha2)]]]),
        state,
        review: async (opts) => {
          reviews.push(opts.number);
          const totals = aggregateInstanceCosts(instances, {}, config.prices);
          state.startRun({ id: `observed-${opts.number}`, repo: "OWNER/ONE", mode: "pr", instances });
          state.finishRun(`observed-${opts.number}`, totals);
          snapshots.push(totals);
          return okReview();
        },
        feedback: async (opts) => {
          feedback.push(opts.pr ?? 0);
          return { exitCode: 0 };
        },
        force: true,
      });
      const closed = false;
      expect(reviews).toEqual(closed ? [1] : [1, 2]);
      expect(feedback).toEqual([1, 2]);
      expect(snapshots).toHaveLength(reviews.length);
      for (const snapshot of snapshots) {
        expect(snapshot.cost_usd).toBe(apiCost);
        expect(snapshot.cost_complete).toBe(!incomplete);
      }
      expect(state.dailyRunCostAccounting({ repo: "owner/one" })).toEqual({
        cost_usd: apiCost * reviews.length,
        cost_complete: true,
      });
      expect(state.dailyRunCost({ repo: "owner/one" })).toBe(apiCost * reviews.length);
      expect(result.prs.map(({ reviewed }) => reviewed)).toEqual(closed ? [true, false] : [true, true]);
      expect(result.diagnostics.map(({ message }) => message)).toEqual(
        closed
          ? [
              `daily cost accounting incomplete: known lower bound $${apiCost.toFixed(2)}; automatic spending deferred`,
            ]
          : [],
      );
      expect(state.getPrState("owner/one", 2)?.last_reviewed_sha ?? null).toBeNull();
      expect(state.getPrState("owner/one", 2)?.last_polled_sha ?? null).toBe(closed ? null : sha2);
    } finally {
      state.close();
      await cleanup();
    }
  });
}

for (const post of [false, true]) {
  for (const reason of ["cost", "size", "legacy"] as const) {
    test(`poll routes typed refusal without oversized cost publication (${post}, ${reason})`, async () => {
      const { repos, cleanup } = await repoSet();
      const state = await StateDb.open(":memory:");
      try {
        const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]);
        const reviews: number[] = [];
        const feedback: number[] = [];
        state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1 });
        const result = await runPollOnce(
          ConfigSchema.parse({ repos: [{ path: repos.one, poll: true, post }] }),
          {
            provider,
            state,
            review: async (opts) => {
              reviews.push(opts.number);
              const refusal: PrReviewResult = {
                ...oversizedReview(44, 40),
                ...(reason === "legacy" ? {} : { refusalReason: reason }),
                text: reason === "cost" ? "Cost accounting incomplete." : "Size admission refused.",
              };
              return refusal;
            },
            feedback: async (opts) => {
              feedback.push(opts.pr ?? 0);
              return { exitCode: 0 };
            },
          },
        );
        expect(reviews).toEqual([1]);
        expect(feedback).toEqual([1]);
        expect(result.prs[0]?.reviewed).toBe(false);
        expect(provider.postCalls).toHaveLength(post && reason !== "cost" ? 1 : 0);
        expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(reason === "cost" ? sha1 : sha2);
        if (reason === "cost") {
          expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBeNull();
          expect(state.listRuns()).toHaveLength(0);
          expect(JSON.stringify(result)).not.toContain("--force");
        }
      } finally {
        state.close();
        await cleanup();
      }
    });
  }
}

test("poll records posted command review evidence without fallback text", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]);
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    provider.listIssueComments = async () => [issueComment("1", "@revu review")];
    let replies = 0;
    provider.postIssueComment = async (_ref, body) => {
      replies++;
      return issueComment("2", body);
    };
    provider.addIssueCommentReaction = async () => undefined;
    let reviews = 0;
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async () => {
        reviews++;
        return { ...okReview(), runId: "posted-command" };
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toBe(1);
    expect(replies).toBe(0);
    expect(state.getPrCommand({ repo: "owner/one", pr: 1, comment_id: "1" })).toMatchObject({
      reply_kind: "review",
      reply: null,
      reply_posted_at: expect.any(String),
      run_id: "posted-command",
    });
  } finally {
    state.close();
    await cleanup();
  }
});

test("default gh-auth poll retries transient reply failure with authenticated author adoption", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]);
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    const comments = [issueComment("1", "@revu ignore")];
    provider.listIssueComments = async () => comments;
    let posts = 0;
    provider.postIssueComment = async (_ref, body) => {
      posts++;
      if (posts === 1) throw new Error("temporary POST failure");
      const reply = { ...issueComment("2", body), author: { login: "me", type: "User" } };
      comments.push(reply);
      return reply;
    };
    provider.addIssueCommentReaction = async () => undefined;
    const deps: PollDeps = {
      provider,
      state,
      review: async () => {
        throw new Error("ignore must not review");
      },
      feedback: async () => ({ exitCode: 0 }),
    };
    const config = ConfigSchema.parse({
      repos: [{ path: repos.one, poll: true, post: true, teachers: ["member"] }],
    });
    expect(config.github.auth).toBe("gh");
    await runPollOnce(config, deps);
    const key = { repo: "owner/one", pr: 1, comment_id: "1" };
    expect(state.getPrCommand(key)?.reply_posted_at).toBeNull();
    state.retryPrCommandDelivery(key);
    await runPollOnce(config, deps);
    expect(posts).toBe(2);
    expect(state.getPrCommand(key)).toMatchObject({
      reply_posted_at: expect.any(String),
      reply_comment_id: "2",
      reply_kind: "text",
      delivery_error: null,
      next_delivery_at: null,
      acked_at: expect.any(String),
    });
    expect(comments[1]?.body).toBe(markedCommandReply("Ignored until @revu review.", "1"));
    // The authenticated creator login authorizes complete-listing absence confirmation.
    expect(state.getPrCommandReaction({ ...key, content: "eyes" })?.removed_at).toBeTruthy();
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll dynamically closes command admission after incomplete accounting appears during acknowledgement", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2), pr("owner/one", 2, sha2)]]]);
    const replies: string[] = [];
    const reviews: number[] = [];
    const feedback: number[] = [];
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    provider.listIssueComments = async (ref) => (ref.number === 1 ? [issueComment("1", "@revu review")] : []);
    provider.postIssueComment = async (_ref, body) => {
      replies.push(body);
      return issueComment("2", body);
    };
    provider.addIssueCommentReaction = async (_ref, _id, reaction) => {
      if (reaction === "eyes") {
        state.startRun({ id: "concurrent-incomplete", repo: "owner/one", mode: "pr" });
        state.finishRun("concurrent-incomplete", { cost_usd: 0, cost_complete: false });
      }
    };
    const result = await runPollOnce(
      ConfigSchema.parse({
        poll: { max_daily_cost_usd: 1 },
        repos: [{ path: repos.one, poll: true, post: true }],
      }),
      {
        provider,
        state,
        review: async (opts) => {
          reviews.push(opts.number);
          return okReview();
        },
        feedback: async (opts) => {
          feedback.push(opts.pr ?? 0);
          return { exitCode: 0 };
        },
      },
    );
    expect(reviews).toEqual([]);
    expect(feedback).toEqual([1, 2]);
    expect(replies).toEqual([markedCommandReply("Review budget is unavailable.", "1")]);
    expect(provider.postCalls).toEqual([]);
    expect(result.diagnostics.map(({ message }) => message)).toEqual([
      "daily cost accounting incomplete: known lower bound $0.00; automatic spending deferred",
    ]);
    expect(state.dailyRunCostAccounting({ repo: "owner/one" })).toEqual({
      cost_usd: 0,
      cost_complete: false,
    });
    for (const number of [1, 2])
      expect(state.getPrState("owner/one", number)?.last_polled_sha ?? null).toBeNull();
  } finally {
    state.close();
    await cleanup();
  }
});

for (const status of ["completed", "refused", "running"] as const) {
  test(`poll persists incomplete daily closure across invocations and resets next UTC day (${status})`, async () => {
    const { repos, cleanup } = await repoSet();
    const path = join(repos.one, "daily.sqlite");
    let state = await StateDb.open(path);
    try {
      const day = "2026-01-01T23:59:00.000Z";
      state.startRun({ id: "persisted", repo: "OWNER/ONE", mode: "pr", started_at: day });
      if (status !== "running") state.finishRun("persisted", { status, cost_usd: 0, cost_complete: false });
      state.close();
      state = await StateDb.open(path);
      const reviews: number[] = [];
      const feedback: number[] = [];
      const dailyLimitWarnings = new Set<string>();
      const deps: PollDeps = {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1), pr("owner/one", 2, sha2)]]]),
        state,
        dailyLimitWarnings,
        now: () => day,
        review: async (opts) => {
          reviews.push(opts.number);
          return okReview();
        },
        feedback: async (opts) => {
          feedback.push(opts.pr ?? 0);
          return { exitCode: 0 };
        },
      };
      const config = ConfigSchema.parse({
        poll: { max_daily_cost_usd: 1 },
        repos: [{ path: repos.one, poll: true }],
      });
      const first = await runPollOnce(config, deps);
      const second = await runPollOnce(config, deps);
      expect(reviews).toEqual([]);
      expect(feedback).toEqual([1, 2, 1, 2]);
      expect(first.diagnostics.map(({ message }) => message)).toEqual([
        "daily cost accounting incomplete: known lower bound $0.00; automatic spending deferred",
      ]);
      expect(second.diagnostics).toEqual([]);
      expect(dailyLimitWarnings.size).toBe(1);
      expect(state.dailyRunCostAccounting({ repo: "owner/one", now: day })).toEqual({
        cost_usd: 0,
        cost_complete: false,
      });
      for (const number of [1, 2])
        expect(state.getPrState("owner/one", number)?.last_polled_sha ?? null).toBeNull();
      const nextDay = "2026-01-02T00:00:00.000Z";
      const next = await runPollOnce(config, { ...deps, now: () => nextDay });
      expect(reviews).toEqual([1, 2]);
      expect(feedback).toEqual([1, 2, 1, 2, 1, 2]);
      expect(next.diagnostics).toEqual([]);
      expect(state.dailyRunCostAccounting({ repo: "owner/one", now: nextDay })).toEqual({
        cost_usd: 0,
        cost_complete: true,
      });
      expect(state.getPrState("owner/one", 2)?.last_polled_sha).toBe(sha2);
    } finally {
      state.close();
      await cleanup();
    }
  });
}

test("poll incomplete daily admission preserves CI resync and reviewed head", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(
      state,
      "owner/one",
      1,
      sha1,
      true,
      "<!-- revu:summary -->\n\n## revu review\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n",
    );
    state.finishRun("owner/one#1", { cost_usd: 0, cost_complete: true });
    state.markPolled({ repo: "owner/one", number: 1, head_sha: sha1 });
    state.startRun({ id: "unknown", repo: "owner/one", mode: "pr" });
    state.finishRun("unknown", { cost_usd: 0, cost_complete: false });
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]);
    const reviews: number[] = [];
    const feedback: number[] = [];
    const result = await runPollOnce(
      ConfigSchema.parse({
        poll: { max_daily_cost_usd: 1 },
        repos: [
          {
            path: repos.one,
            poll: true,
            post: true,
            static: [{ name: "ci", runner: "ci", source: "annotations" }],
          },
        ],
      }),
      {
        provider,
        state,
        review: async (opts) => {
          reviews.push(opts.number);
          return okReview();
        },
        feedback: async (opts) => {
          feedback.push(opts.pr ?? 0);
          return { exitCode: 0 };
        },
        staticRunner: () => ({
          kind: "ci",
          run: async () => ({ tool: "ci", status: "ok", findings: [] }),
        }),
      },
    );
    expect(reviews).toEqual([]);
    expect(feedback).toEqual([1]);
    expect(result.prs[0]).toMatchObject({ reviewed: false, feedback: true, staticResynced: true });
    expect(provider.postCalls).toHaveLength(1);
    expect(provider.postCalls[0]?.comments).toEqual([]);
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("| ci | ok | 0 |");
    expect(provider.postCalls[0]?.summaryMarkdown).not.toContain("--force");
    expect(state.getPrState("owner/one", 1)?.last_reviewed_sha).toBe(sha1);
    expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(sha1);
    expect(state.dailyRunCostAccounting({ repo: "owner/one" })).toEqual({
      cost_usd: 0,
      cost_complete: false,
    });
    expect(result.diagnostics.map(({ message }) => message)).toEqual([
      "daily cost accounting incomplete: known lower bound $0.00; automatic spending deferred",
    ]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll warns once per repo across same-day cycles", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "cost", repo: "owner/one", mode: "pr" });
    state.finishRun("cost", { cost_usd: 1, cost_complete: true });
    const lines: string[] = [];
    let sleeps = 0;
    await runPollLoop(
      ConfigSchema.parse({ poll: { max_daily_cost_usd: 1 }, repos: [{ path: repos.one, poll: true }] }),
      {
        provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
        state,
        review: async () => okReview(),
        feedback: async () => ({ exitCode: 0 }),
        stdout: (line) => lines.push(line),
        sleep: async () => {
          sleeps += 1;
        },
        stop: () => sleeps >= 2,
      },
    );
    expect(lines.filter((line) => line.includes("daily cost limit reached"))).toHaveLength(1);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll forwards review and classifier model overrides without mutating config", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const cfg = config(repos);
    const before = JSON.stringify(cfg);
    const seenReview: unknown[] = [];
    const seenFeedback: unknown[] = [];
    await runPollOnce(cfg, {
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
      state,
      modelOverrides: {
        correctness: "anthropic/claude-correct",
        correctness_tests: "openai/cheap-tests",
        verifier: "openai/verify",
        gate: "openai/gate",
        classifier: "custom-provider/custom-classify",
      },
      review: async (opts) => {
        seenReview.push(opts.modelOverrides);
        return okReview();
      },
      feedback: async (opts) => {
        seenFeedback.push(opts.modelOverrides);
        return { exitCode: 0 };
      },
    });
    expect(seenReview).toEqual([
      {
        correctness: "anthropic/claude-correct",
        correctness_tests: "openai/cheap-tests",
        verifier: "openai/verify",
        gate: "openai/gate",
      },
    ]);
    expect(seenFeedback).toEqual([{ classifier: "custom-provider/custom-classify" }]);
    expect(JSON.stringify(cfg)).toBe(before);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll leaves model routing at config defaults without overrides", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const cfg = config(repos);
    const seenReview: unknown[] = [];
    const seenFeedback: unknown[] = [];
    await runPollOnce(cfg, {
      provider: new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]),
      state,
      review: async (opts) => {
        seenReview.push(opts.modelOverrides);
        return okReview();
      },
      feedback: async (opts) => {
        seenFeedback.push(opts.modelOverrides);
        return { exitCode: 0 };
      },
    });
    expect(cfg.models.correctness_tests).toBe("openai/gpt-5.6-luna");
    expect(seenReview).toEqual([undefined]);
    expect(seenFeedback).toEqual([undefined]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll isolates per-PR and per-repo failures", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([
      ["owner/one", [pr("owner/one", 1, sha1), pr("owner/one", 2, sha2)]],
      ["owner/two", [pr("owner/two", 3, sha1)]],
    ]);
    provider.failRepos.add("owner/two");
    const feedback: number[] = [];
    const result = await runPollOnce(
      ConfigSchema.parse({
        repos: [
          { path: repos.one, poll: true },
          { path: repos.two, poll: true },
        ],
      }),
      {
        provider,
        state,
        review: async (opts) => {
          if (opts.number === 1) throw new Error("x".repeat(400));
          return okReview();
        },
        feedback: async (opts) => {
          feedback.push(opts.pr ?? 0);
          return { exitCode: 0 };
        },
      },
    );
    expect(feedback).toEqual([1, 2]);
    expect(result.diagnostics.map((d) => d.stage)).toEqual(["review", "list"]);
    expect(result.diagnostics[0]?.message.length).toBe(300);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll loop emits iteration diagnostics once and continues", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    let sleeps = 0;
    const lines: string[] = [];
    const provider = new FakeVcs([["owner/one", []]]);
    provider.failRepos.add("owner/one");
    await runPollLoop(config(repos), {
      provider,
      state,
      feedback: async () => ({ exitCode: 0 }),
      review: async () => okReview(),
      stdout: (line) => lines.push(line),
      sleep: async () => {
        provider.failRepos.clear();
        sleeps += 1;
      },
      stop: () => provider.listCalls.length >= 2,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[revu poll] repo ");
    expect(lines[0]).toContain("/one list: list failed");
    expect(provider.listCalls).toEqual([
      { repo: "owner/one", author: "me" },
      { repo: "owner/one", author: "me" },
    ]);
    expect(sleeps).toBe(1);
  } finally {
    state.close();
    await cleanup();
  }
});

test.serial("app poll loop reuses injected lifecycle across iterations", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    let sleeps = 0;
    const provider = new FakeVcs([["owner/one", []]]);
    await runPollLoop(
      ConfigSchema.parse({ github: { auth: "app", app_id: 1 }, repos: [{ path: repos.one, poll: true }] }),
      {
        provider,
        state,
        feedback: async () => ({ exitCode: 0 }),
        review: async () => okReview(),
        sleep: async () => {
          sleeps += 1;
        },
        stop: () => sleeps >= 2,
      },
    );
    expect(provider.listCalls).toEqual([{ repo: "owner/one" }, { repo: "owner/one" }]);
    expect(provider.userCalls).toBe(0);
    expect(() => state.diagnostics()).not.toThrow();
  } finally {
    state.close();
    await cleanup();
  }
});

test.serial("poll loop closes owned db once when default provider construction fails", async () => {
  const originalOpen = StateDb.open;
  let closes = 0;
  StateDb.open = async () =>
    ({
      close: () => {
        closes += 1;
      },
    }) as StateDb;
  const cfg = ConfigSchema.parse({ github: { auth: "gh" }, repos: [{ path: ".", poll: true }] });
  (cfg.github as { auth: "app" | "gh"; app_id?: number }).auth = "app";
  try {
    await expect(runPollLoop(cfg, { stop: () => true })).rejects.toThrow(/app_id/);
    expect(closes).toBe(1);
  } finally {
    StateDb.open = originalOpen;
  }
});

test("poll fails closed when current user is unavailable", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.userError = new Error("no gh");
    const result = await runPollOnce(config(repos), {
      provider,
      state,
      feedback: async () => ({ exitCode: 0 }),
      review: async () => okReview(),
    });
    expect(provider.listCalls).toEqual([]);
    expect(result.diagnostics).toEqual([{ scope: "repo", repo: "*", stage: "list", message: "no gh" }]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll retains pending until CI check appears and summary update succeeds", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(
      state,
      "owner/one",
      1,
      sha1,
      true,
      "<!-- revu:summary -->\n\n## revu review\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n| host | ok | 2 | keep host |\n| mise | failed | 1 | keep mise |\n\n### Static checks\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n",
    );
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let reviews = 0;
    const cfg = ConfigSchema.parse({
      repos: [
        {
          path: repos.one,
          poll: true,
          static: [{ name: "ci", runner: "ci", source: "annotations", check: "lint" }],
          post: true,
        },
      ],
    });
    let staticRuns = 0;
    const deps = {
      provider,
      state,
      review: async () => {
        reviews += 1;
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
      staticRunner: () => ({
        kind: "ci" as const,
        run: async () =>
          staticRuns++ < 2
            ? { tool: "ci", status: "skipped" as const, detail: "no matching check run", findings: [] }
            : { tool: "ci", status: "ok" as const, findings: [] },
      }),
    };
    const initial = await runPollOnce(cfg, deps);
    expect(provider.postCalls[0]?.summaryMarkdown).toContain(
      "| ci | pending | 0 | check run not created yet |",
    );
    expect(provider.postCalls[0]?.summaryMarkdown).toContain(
      "### Static checks\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |",
    );
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("| host | ok | 2 | keep host |");
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("| mise | failed | 1 | keep mise |");
    expect(state.getPrState("owner/one", 1)?.static_pending).toBe(true);
    expect(initial.prs[0]?.staticResynced).toBe(true);

    const mid = await runPollOnce(cfg, deps);
    expect(provider.postCalls).toHaveLength(1);
    expect(state.getPrState("owner/one", 1)?.static_pending).toBe(true);
    expect(mid.prs[0]?.staticResynced).toBe(true);

    const later = await runPollOnce(cfg, deps);
    expect(reviews).toBe(0);
    expect(provider.postCalls).toHaveLength(2);
    expect(provider.postCalls[1]?.comments).toEqual([]);
    expect(provider.postCalls[1]?.summaryMarkdown).toContain("| ci | ok | 0 |");
    expect(provider.postCalls[1]?.summaryMarkdown).toContain(
      "### Static checks\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | ok | 0 |  |",
    );
    expect(provider.postCalls[1]?.summaryMarkdown).toContain("| host | ok | 2 | keep host |");
    expect(provider.postCalls[1]?.summaryMarkdown).toContain("| mise | failed | 1 | keep mise |");
    expect(state.getPrState("owner/one", 1)?.static_pending).toBe(false);
    expect(later.prs[0]?.staticResynced).toBe(true);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll clears static pending on terminal CI skip", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(
      state,
      "owner/one",
      1,
      sha1,
      true,
      "<!-- revu:summary -->\n\n## revu review\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| ci | pending | 0 |  |\n",
    );
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    await runPollOnce(
      ConfigSchema.parse({
        repos: [
          {
            path: repos.one,
            poll: true,
            static: [{ name: "ci", runner: "ci", source: "annotations" }],
            post: true,
          },
        ],
      }),
      {
        provider,
        state,
        review: async () => okReview(),
        feedback: async () => ({ exitCode: 0 }),
        staticRunner: () => ({
          kind: "ci" as const,
          run: async () => ({
            tool: "ci",
            status: "skipped" as const,
            detail: "missing check name",
            findings: [],
          }),
        }),
      },
    );
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("| ci | skipped | 0 | missing check name |");
    expect(state.getPrState("owner/one", 1)?.static_pending).toBe(false);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll keeps static pending when summary update fails", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    seedPr(state, "owner/one", 1, sha1, true, "<!-- revu:summary -->\n");
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.postError = new Error("post failed");
    const result = await runPollOnce(
      ConfigSchema.parse({
        repos: [
          {
            path: repos.one,
            poll: true,
            static: [{ name: "ci", runner: "ci", source: "annotations", check: "lint" }],
            post: true,
          },
        ],
      }),
      {
        provider,
        state,
        review: async () => okReview(),
        feedback: async () => ({ exitCode: 0 }),
        staticRunner: () => ({ kind: "ci", run: async () => ({ tool: "ci", status: "ok", findings: [] }) }),
      },
    );
    expect(state.getPrState("owner/one", 1)?.static_pending).toBe(true);
    expect(result.diagnostics[0]).toMatchObject({ stage: "review", message: "post failed" });
  } finally {
    state.close();
    await cleanup();
  }
});

test("static resync never overwrites a newly posted partial or oversized summary", async () => {
  for (const kind of ["partial", "oversized"] as const) {
    const { repos, cleanup } = await repoSet();
    const state = await StateDb.open(":memory:");
    try {
      seedPr(state, "owner/one", 1, sha1, true, "<!-- revu:summary -->\nOLD pending summary\n");
      const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha2)]]]);
      const c = ConfigSchema.parse({
        repos: [
          {
            path: repos.one,
            poll: true,
            post: true,
            static: [{ name: "ci", runner: "ci", source: "annotations" }],
          },
        ],
      });
      const result = await runPollOnce(c, {
        provider,
        state,
        review: async () => {
          if (kind === "oversized") return oversizedReview(44, 40);
          const summary = "<!-- revu:summary -->\nNEW partial summary\n";
          await provider.postReview(
            { repo: "owner/one", number: 1 },
            {
              commitId: sha2,
              event: "COMMENT",
              comments: [],
              summaryMarkdown: summary,
            },
          );
          state.recordSuccessfulPost({
            repo: "owner/one",
            pr: 1,
            head_sha: sha1,
            summary_comment_id: "s",
            run_id: "owner/one#1",
            findings: [],
            status: "partial",
            summary_markdown: summary,
            static_pending: true,
          });
          return { ...okReview(), exitCode: 2 };
        },
        feedback: async () => ({ exitCode: 0 }),
        staticRunner: () => ({ kind: "ci", run: async () => ({ tool: "ci", status: "ok", findings: [] }) }),
      });
      const summary = state.getPrState("owner/one", 1)?.summary_markdown;
      expect(summary).not.toContain("OLD pending summary");
      expect(summary).toContain(kind === "partial" ? "NEW partial summary" : "## revu review not run");
      expect(provider.postCalls.at(-1)?.summaryMarkdown).toBe(summary ?? undefined);
      expect(result.prs[0]?.staticResynced).toBe(kind === "partial");
    } finally {
      state.close();
      await cleanup();
    }
  }
});

test("poll marks non-post head without poisoning later posting", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    let reviews = 0;
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const review = async () => {
      reviews += 1;
      return okReview();
    };
    await runPollOnce(config(repos), { provider, state, review, feedback: async () => ({ exitCode: 0 }) });
    await runPollOnce(config(repos), { provider, state, review, feedback: async () => ({ exitCode: 0 }) });
    expect(reviews).toBe(1);
    await runPollOnce(ConfigSchema.parse({ repos: [{ path: repos.one, poll: true, post: true }] }), {
      provider,
      state,
      review,
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toBe(2);
  } finally {
    state.close();
    await cleanup();
  }
});

test("non-post poll skips same head after migrated db mark", async () => {
  const { repos, cleanup } = await repoSet();
  const dir = await mkdtemp(join(tmpdir(), "revu-poll-db-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(`CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(repo, number));
CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));
CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0);
PRAGMA user_version = 2;`);
    raw.close();
    const state = await StateDb.open(path);
    let reviews = 0;
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const review = async () => {
      reviews += 1;
      return okReview();
    };
    await runPollOnce(config(repos), { provider, state, review, feedback: async () => ({ exitCode: 0 }) });
    await runPollOnce(config(repos), { provider, state, review, feedback: async () => ({ exitCode: 0 }) });
    expect(reviews).toBe(1);
    state.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await cleanup();
  }
});

test("poll posts one oversized summary per head and no inline findings", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let reviews = 0;
    const review = async () => {
      reviews += 1;
      return oversizedReview(44, 40);
    };
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review,
      feedback: async () => ({ exitCode: 0 }),
    });
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review,
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toBe(1);
    expect(provider.postCalls).toHaveLength(1);
    expect(provider.postCalls[0]?.comments).toEqual([]);
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("Planned reviewer runs: 44.");
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("Configured max_planned_runs: 40.");
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("--profile standard");
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("--force");
    expect(state.getPrState("owner/one", 1)).toMatchObject({
      last_reviewed_sha: null,
      last_polled_sha: sha1,
    });
    expect(state.listRuns()[0]?.status).toBe("refused");
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll aborts oversized summary run when posting fails", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.postError = new Error("post failed");
    const aborted: string[] = [];
    const result = await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async () => oversizedReview(44, 40),
      feedback: async () => ({ exitCode: 0 }),
      abortRun: (db, id) => {
        aborted.push(id);
        db.abortRun(id);
      },
    });
    expect(result.diagnostics[0]?.message).toBe("post failed");
    expect(state.inFlightRuns()).toEqual([]);
    expect(state.getPrState("owner/one", 1)).toBeNull();
    expect(state.getRun(aborted[0] ?? "")?.status).toBe("aborted");
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll aborts oversized summary run when state recording fails", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const original = state.recordSuccessfulPost.bind(state);
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const aborted: string[] = [];
    state.recordSuccessfulPost = (() => {
      throw new Error("state failed");
    }) as StateDb["recordSuccessfulPost"];
    const result = await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async () => oversizedReview(44, 40),
      feedback: async () => ({ exitCode: 0 }),
      abortRun: (db, id) => {
        aborted.push(id);
        db.abortRun(id);
      },
    });
    expect(result.diagnostics[0]?.message).toBe("state failed");
    expect(state.inFlightRuns()).toEqual([]);
    expect(state.getPrState("owner/one", 1)).toBeNull();
    expect(state.getRun(aborted[0] ?? "")?.status).toBe("aborted");
  } finally {
    state.recordSuccessfulPost = original;
    state.close();
    await cleanup();
  }
});

test("poll marks oversized non-post repo as polled", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let reviews = 0;
    await runPollOnce(config(repos), {
      provider,
      state,
      review: async () => {
        reviews += 1;
        return oversizedReview(44, 40);
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    await runPollOnce(config(repos), {
      provider,
      state,
      review: async () => {
        reviews += 1;
        return oversizedReview(44, 40);
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toBe(1);
    expect(provider.postCalls).toHaveLength(0);
    expect(state.getPrState("owner/one", 1)?.last_polled_sha).toBe(sha1);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll posts oversized summary again for new head", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const review = async () => oversizedReview(41, 40);
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review,
      feedback: async () => ({ exitCode: 0 }),
    });
    provider.setOpen("owner/one", [pr("owner/one", 1, sha2)]);
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review,
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(provider.postCalls).toHaveLength(2);
    expect(provider.postCalls[1]?.existingSummaryId).toBe("s");
    expect(provider.postCalls[1]?.commitId).toBe(sha2);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll force passes through oversized review", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const forces: unknown[] = [];
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      force: true,
      review: async (opts) => {
        forces.push(opts.force);
        return oversizedReview(44, 40);
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(forces).toEqual([true]);
    expect(provider.postCalls).toEqual([]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll git child omits Context7 and preserves ordinary env", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-poll-env-"));
  const bin = join(root, "bin");
  const log = join(root, "env.log");
  const repo = join(root, "repo");
  const oldPath = Bun.env.PATH;
  const oldContext7 = Bun.env.CONTEXT7_API_KEY;
  const oldMarker = Bun.env.REVU_ENV_MARKER;
  const oldEnvLog = Bun.env.ENV_LOG;
  try {
    await mkdir(bin);
    await mkdir(repo);
    const script =
      '#!/bin/sh\nprintf "%s|%s\\n" "${CONTEXT7_API_KEY-unset}" "${REVU_ENV_MARKER-unset}" >> "$ENV_LOG"\nprintf "https://github.com/owner/repo.git\\n"\n';
    await writeFile(join(bin, "git"), script);
    await chmod(join(bin, "git"), 0o755);
    Bun.env.PATH = bin;
    Bun.env.CONTEXT7_API_KEY = "context7-test-sentinel";
    Bun.env.REVU_ENV_MARKER = "preserved";
    Bun.env.ENV_LOG = log;
    await runPollOnce(config({ one: repo, two: repo }), { provider: new FakeVcs([]) });
    expect(await Bun.file(log).text()).toBe("unset|preserved\n");
  } finally {
    try {
      if (oldPath === undefined) Reflect.deleteProperty(process.env, "PATH");
      else Bun.env.PATH = oldPath;
      if (oldContext7 === undefined) Reflect.deleteProperty(process.env, "CONTEXT7_API_KEY");
      else Bun.env.CONTEXT7_API_KEY = oldContext7;
      if (oldMarker === undefined) Reflect.deleteProperty(process.env, "REVU_ENV_MARKER");
      else Bun.env.REVU_ENV_MARKER = oldMarker;
      if (oldEnvLog === undefined) Reflect.deleteProperty(process.env, "ENV_LOG");
      else Bun.env.ENV_LOG = oldEnvLog;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("poll enables fixer only for posting opt-in and forwards immutable command facts", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.issueComments = [issueComment("42", "@revu fix")];
    provider.listIssueComments = async () => provider.issueComments;
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    state.listOpenFindings = () =>
      [
        {
          fingerprint: "finding",
          comment_id: "finding",
          rule_id: null,
          severity: "high",
          file: "a.ts",
          line: 1,
        },
      ] as never;
    provider.listThreads = async () =>
      ({
        status: "ok",
        threads: [
          {
            id: "finding",
            fingerprint: "finding",
            file: "a.ts",
            line: 1,
            resolved: false,
            comments: [
              {
                body: "finding",
                id: "finding",
                author: "revu",
                author_is_bot: true,
                created_at: "2026-01-01T00:00:01.000Z",
                path: "a.ts",
                original_line: 1,
                original_commit_id: sha1,
              },
            ],
          },
        ],
        notes: [],
      }) as never;
    const inputs: unknown[] = [];
    const runner = {
      name: "injected",
      check: async () => ({ ok: true, detail: "unused" }),
      run: async () => {
        throw new Error("runner must not run");
      },
    };
    const enabled = ConfigSchema.parse({
      models: { fixer: "openai/fixer" },
      prices: { "openai/fixer": { input: 1, output: 1 } },
      fix: { max_files: 7, max_diff_bytes: 99, timeout_ms: 101, verify_timeout_ms: 102, max_cost_usd: 3 },
      repos: [
        {
          path: repos.one,
          poll: true,
          post: true,
          teachers: ["member"],
          fix_agent: true,
          fix_branch_prefix: "revu/test",
          fix_verify: "bun test",
        },
      ],
    });
    await runPollOnce(enabled, {
      provider,
      state,
      runner,
      fix: async (input) => {
        inputs.push(input);
        expect(await input.recordPublication?.({ branch: "revu/test/1", commit_sha: sha1 })).toBe(true);
        return {
          status: "completed",
          reply: "published",
          branch: "revu/test/1",
          commit_sha: sha1,
          cost_usd: 0.25,
          cost_complete: true,
        };
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(inputs).toMatchObject([
      {
        repoPath: await realpath(repos.one),
        snapshot: pr("owner/one", 1, sha1),
        findings: expect.any(Array),
        comment_id: "42",
        created_at: "2026-01-01T00:00:01.000Z",
        branch_prefix: "revu/test",
        verify_command: "bun test",
        limits: { max_files: 7, max_diff_bytes: 99 },
        timeout_ms: 101,
        verify_timeout_ms: 102,
        model: "openai/fixer",
        prices: enabled.prices,
        max_cost_usd: 3,
        runner,
        vcs: provider,
      },
    ]);
    expect((inputs[0] as { signal: AbortSignal }).signal.aborted).toBe(false);
    expect(state.dailyRunCost({ repo: "owner/one" })).toBe(0.25);

    provider.issueComments = [issueComment("43", "@revu fix")];
    const fallbackInputs: unknown[] = [];
    await runPollOnce(
      ConfigSchema.parse({
        models: { correctness: "openai/configured-correctness" },
        repos: [{ path: repos.one, poll: true, post: true, teachers: ["member"], fix_agent: true }],
      }),
      {
        provider,
        state,
        runner,
        fix: async (input) => {
          fallbackInputs.push(input);
          return { status: "completed", reply: "no publication", cost_complete: true };
        },
        feedback: async () => ({ exitCode: 0 }),
      },
    );
    expect(fallbackInputs).toMatchObject([{ model: "openai/configured-correctness", runner }]);

    for (const [id, config] of [
      [
        "44",
        ConfigSchema.parse({ repos: [{ path: repos.one, poll: true, post: true, teachers: ["member"] }] }),
      ],
      [
        "45",
        ConfigSchema.parse({
          repos: [{ path: repos.one, poll: true, fix_agent: true, teachers: ["member"] }],
        }),
      ],
    ] as const) {
      provider.issueComments = [issueComment(id, "@revu fix")];
      await runPollOnce(config, {
        provider,
        state,
        fix: async () => {
          throw new Error("fix must remain omitted");
        },
        feedback: async () => ({ exitCode: 0 }),
      });
    }
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll skips enabled fixer when no open findings remain", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(join(repos.one, "state.sqlite"));
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const replies: string[] = [];
    provider.issueComments = [{ ...issueComment("1", "@revu fix"), created_at: new Date().toISOString() }];
    provider.listIssueComments = async () => provider.issueComments;
    provider.postIssueComment = async (_ref, body) => {
      replies.push(body);
      return issueComment("reply", body);
    };
    provider.addIssueCommentReaction = async () => undefined;
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    let fixes = 0;
    await runPollOnce(
      ConfigSchema.parse({
        repos: [{ path: repos.one, poll: true, post: true, teachers: ["member"], fix_agent: true }],
      }),
      {
        provider,
        state,
        feedback: async () => ({ exitCode: 0 }),
        review: async () => okReview(),
        fix: async () => {
          fixes += 1;
          return { status: "completed", reply: "unexpected", cost_usd: 1, cost_complete: true };
        },
      },
    );
    expect(fixes).toBe(0);
    expect(replies).toEqual([markedCommandReply("No open revu findings.", "1")]);
    expect(state.dailyRunCost({ repo: "owner/one" })).toBe(0);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll records failed pending fixer cost once without disrupting recovery", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(join(repos.one, "state.sqlite"));
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.issueComments = [issueComment("1", "@revu fix")];
    provider.listIssueComments = async () => provider.issueComments;
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    state.listOpenFindings = () =>
      [
        {
          fingerprint: "finding",
          comment_id: "finding",
          rule_id: null,
          severity: "high",
          file: "a.ts",
          line: 1,
        },
      ] as never;
    provider.listThreads = async () =>
      ({
        status: "ok",
        threads: [
          {
            id: "finding",
            fingerprint: "finding",
            file: "a.ts",
            line: 1,
            resolved: false,
            comments: [
              {
                body: "finding",
                id: "finding",
                author: "revu",
                author_is_bot: true,
                created_at: "2026-01-01T00:00:01.000Z",
                path: "a.ts",
                original_line: 1,
                original_commit_id: sha1,
              },
            ],
          },
        ],
        notes: [],
      }) as never;
    let calls = 0;
    const deps: PollDeps = {
      provider,
      state,
      feedback: async () => ({ exitCode: 0 }),
      fix: async (input) => {
        calls += 1;
        expect(await input.recordPublication?.({ branch: "revu/fix/1", commit_sha: sha1 })).toBe(true);
        return {
          status: "failed",
          reply: "failed",
          cost_usd: 0.4,
          cost_complete: true,
          billing: "subscription",
        };
      },
    };
    const enabled = ConfigSchema.parse({
      poll: { max_daily_cost_usd: 0 },
      repos: [{ path: repos.one, poll: true, post: true, teachers: ["member"], fix_agent: true }],
    });
    deps.runner = {
      name: "subscription-fix",
      check: async () => ({ ok: true, detail: "" }),
      freezeRoutes: async () => {},
      billingForModel: () => "subscription",
      run: async () => {
        throw new Error("unused");
      },
    };
    await runPollOnce(enabled, deps);
    const commandDb = (state as unknown as { db: Database }).db;
    expect(commandDb.query("SELECT status FROM pr_commands WHERE comment_id = ?").get("1")).toEqual({
      status: "claimed",
    });
    expect(state.dailyRunCost({ repo: "owner/one" })).toBe(0);
    await runPollOnce(enabled, deps);
    expect(calls).toBe(1);
    expect(state.dailyRunCost({ repo: "owner/one" })).toBe(0);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll logs fixer cost persistence failures without changing command flow", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(join(repos.one, "state.sqlite"));
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.issueComments = [{ ...issueComment("1", "@revu fix"), created_at: new Date().toISOString() }];
    provider.listIssueComments = async () => provider.issueComments;
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    state.listOpenFindings = () =>
      [
        {
          fingerprint: "finding",
          comment_id: "finding",
          rule_id: null,
          severity: "high",
          file: "a.ts",
          line: 1,
        },
      ] as never;
    provider.listThreads = async () =>
      ({
        status: "ok",
        threads: [
          {
            id: "finding",
            fingerprint: "finding",
            file: "a.ts",
            line: 1,
            resolved: false,
            comments: [
              {
                body: "finding",
                id: "finding",
                author: "revu",
                author_is_bot: true,
                created_at: "2026-01-01T00:00:01.000Z",
                path: "a.ts",
                original_line: 1,
                original_commit_id: sha1,
              },
            ],
          },
        ],
        notes: [],
      }) as never;
    state.recordPrCommandCost = () => {
      throw new Error("disk full");
    };
    const result = await runPollOnce(
      ConfigSchema.parse({
        repos: [{ path: repos.one, poll: true, post: true, teachers: ["member"], fix_agent: true }],
      }),
      {
        provider,
        state,
        feedback: async () => ({ exitCode: 0 }),
        fix: async () => ({ status: "completed", reply: "published", cost_usd: 0.4, cost_complete: true }),
      },
    );
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: "fix cost not recorded: disk full" })]),
    );
    const commandDb = (state as unknown as { db: Database }).db;
    expect(commandDb.query("SELECT status FROM pr_commands WHERE comment_id = ?").get("1")).toEqual({
      status: "completed",
    });
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll rechecks fixer cost before later commands and automatic review", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(join(repos.one, "state.sqlite"));
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const replies: string[] = [];
    provider.issueComments = [{ ...issueComment("1", "@revu fix"), created_at: new Date().toISOString() }];
    provider.listIssueComments = async () => provider.issueComments;
    provider.postIssueComment = async (_ref, body) => {
      replies.push(body);
      return issueComment("reply", body);
    };
    provider.addIssueCommentReaction = async () => undefined;
    state.startRun({ id: "review", repo: "owner/one", pr: 1, mode: "pr" });
    state.finishRun("review", { cost_usd: 0.5, cost_complete: true });
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    state.listOpenFindings = () =>
      [
        {
          fingerprint: "finding",
          comment_id: "finding",
          rule_id: null,
          severity: "high",
          file: "a.ts",
          line: 1,
        },
      ] as never;
    provider.listThreads = async () =>
      ({
        status: "ok",
        threads: [
          {
            id: "finding",
            fingerprint: "finding",
            file: "a.ts",
            line: 1,
            resolved: false,
            comments: [
              {
                body: "finding",
                id: "finding",
                author: "revu",
                author_is_bot: true,
                created_at: "2026-01-01T00:00:01.000Z",
                path: "a.ts",
                original_line: 1,
                original_commit_id: sha1,
              },
            ],
          },
        ],
        notes: [],
      }) as never;
    let fixes = 0;
    let reviews = 0;
    const config = ConfigSchema.parse({
      poll: { max_daily_cost_usd: 1 },
      repos: [{ path: repos.one, poll: true, post: true, teachers: ["member"], fix_agent: true }],
    });
    const deps: PollDeps = {
      provider,
      state,
      feedback: async () => ({ exitCode: 0 }),
      runner: {
        name: "metered",
        check: async () => ({ ok: true, detail: "" }),
        billingForModel: () => "api",
        run: async () => ({
          text: "[]",
          steps: 0,
          tokens_est: 0,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        }),
      },
      review: async (opts) => {
        await decoratedReviewRunner(opts).run({
          model: "metered",
          agent: "reviewer",
          prompt: "",
          cwd: repos.one,
        });
        reviews += 1;
        return okReview();
      },
      fix: async (input) => {
        await input.runner.run({ model: "metered", agent: "fixer", prompt: "", cwd: repos.one });
        fixes += 1;
        return { status: "completed", reply: "first fix", cost_usd: 0.6, cost_complete: true };
      },
    };
    await runPollOnce(config, deps);
    expect(fixes).toBe(1);
    expect(reviews).toBe(0);
    expect(state.dailyRunCost({ repo: "owner/one" })).toBe(1.1);

    provider.issueComments = [issueComment("2", "@revu fix")];
    await runPollOnce(config, deps);
    expect(fixes).toBe(1);
    expect(
      replies.some(
        (reply) =>
          reply.includes("fixer execution failed") ||
          reply.includes("Daily dollar budget") ||
          reply.includes("failed"),
      ),
    ).toBe(true);
    expect(reviews).toBe(0);
    expect(state.dailyRunCost({ repo: "owner/one" })).toBe(1.1);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll runs command review before feedback and suppresses same-cycle auto", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.issueComments = [issueComment("1", "@revu ultrareview")];
    provider.listIssueComments = async () => provider.issueComments;
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    const order: string[] = [];
    const options: unknown[] = [];
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async (opts) => {
        order.push("review");
        options.push(opts);
        return okReview();
      },
      feedback: async () => {
        order.push("feedback");
        return { exitCode: 0 };
      },
    });
    expect(order).toEqual(["review", "feedback"]);
    expect(options).toMatchObject([
      {
        profile: "deep",
        full: true,
        automatic: false,
        reviewerEffort: "high",
        correctnessSamples: 3,
      },
    ]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll defers automatic review while another poll owns a fresh command lease", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.issueComments = [issueComment("1", "@revu review")];
    provider.listIssueComments = async () => provider.issueComments;
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    state.initializeCommandCutoff({
      repo: "owner/one",
      number: 1,
      since: "2026-01-01T00:00:00.000Z",
      since_id: "0",
      after_id: "0",
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let commandStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      commandStarted = resolve;
    });
    const reviews: boolean[] = [];
    const a = runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async (opts) => {
        reviews.push(!!opts.automatic);
        if (!opts.automatic) {
          commandStarted();
          await blocked;
        }
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    await started;
    const b = await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async (opts) => {
        reviews.push(!!opts.automatic);
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toEqual([false]);
    expect(b.prs[0]).toMatchObject({ reviewed: false });
    release();
    await a;
    expect(reviews).toEqual([false]);

    provider.issueComments = [];
    await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async (opts) => {
        reviews.push(!!opts.automatic);
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toEqual([false, true]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("two no-command pollers spend one automatic review lease", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedReview = new Promise<void>((resolve) => {
      started = resolve;
    });
    let reviews = 0;
    const a = runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async () => {
        reviews += 1;
        started();
        await blocked;
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    await startedReview;
    const b = await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async () => {
        reviews += 1;
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toBe(1);
    expect(b.diagnostics).toEqual([
      expect.objectContaining({ message: "review lease unavailable; automatic review deferred" }),
    ]);
    release();
    await a;
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll abort during command authorization keeps its watermark for the next poll", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    const candidate = {
      ...issueComment("1", "@revu ignore"),
      author: { login: "collaborator", type: "User" },
      author_association: "NONE",
    };
    provider.listIssueComments = async () => [candidate];
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    const commands: VcsProvider = provider;
    commands.collaboratorPermission = async () => {
      entered();
      await pending;
      return "write";
    };
    const cutoff = { since: "2026-01-01T00:00:00.000Z", since_id: "0" };
    state.initializeCommandCutoff({ repo: "owner/one", number: 1, ...cutoff, after_id: "0" });
    let reviews = 0;
    const deps: PollDeps = {
      provider,
      state,
      review: async () => {
        reviews++;
        return okReview();
      },
    };
    const first = runPollOnce(postConfig(repos.one), { ...deps, signal: controller.signal });
    await started;
    controller.abort();
    release();
    await first;
    expect(state.getPrState("owner/one", 1)).toMatchObject({
      commands_since: cutoff.since,
      commands_since_id: "0",
    });
    expect(state.getPrCommand({ repo: "owner/one", pr: 1, comment_id: "1" })).toBeNull();
    expect(reviews).toBe(0);
    commands.collaboratorPermission = async () => "write";
    await runPollOnce(postConfig(repos.one), deps);
    await runPollOnce(postConfig(repos.one), deps);
    expect(state.getPrCommand({ repo: "owner/one", pr: 1, comment_id: "1" })?.status).toBe("completed");
    expect(reviews).toBe(0);
  } finally {
    release?.();
    state.close();
    await cleanup();
  }
});

test("poll abort skips feedback and remaining PR reviews", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1), pr("owner/one", 2, sha2)]]]);
    const reviewed: number[] = [];
    let feedback = 0;
    const result = await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      signal: controller.signal,
      review: async (opts) => {
        reviewed.push(opts.number);
        controller.abort();
        expect(opts.signal?.aborted).toBe(true);
        return okReview();
      },
      feedback: async () => {
        feedback += 1;
        return { exitCode: 0 };
      },
    });
    expect(reviewed).toEqual([1]);
    expect(feedback).toBe(0);
    expect(result.prs).toHaveLength(1);
    expect(result.diagnostics).toHaveLength(0);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll loop exits when aborted during injected sleep", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  let sleepStarted!: () => void;
  const sleeping = new Promise<void>((resolve) => {
    sleepStarted = resolve;
  });
  try {
    const provider = new FakeVcs([["owner/one", []]]);
    const loop = runPollLoop(config(repos), {
      provider,
      state,
      signal: controller.signal,
      intervalMs: 1,
      sleep: async () => {
        sleepStarted();
        await new Promise<void>(() => undefined);
      },
    });
    await sleeping;
    controller.abort();
    await loop;
    expect(provider.listCalls).toHaveLength(1);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll lease loss aborts only its PR review", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  let heartbeat: (() => void) | undefined;
  const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
    heartbeat = callback;
    return { unref() {} } as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1), pr("owner/one", 2, sha2)]]]);
    let renewals = 0;
    state.renewPrReviewLease = () => ++renewals !== 1;
    const reviewed: { number: number; aborted: boolean | undefined }[] = [];
    let firstStarted!: () => void;
    const firstReviewing = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const run = runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async (opts) => {
        reviewed.push({ number: opts.number, aborted: opts.signal?.aborted });
        if (opts.number === 1) {
          firstStarted();
          await new Promise<void>((resolve) =>
            opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          expect(opts.signal?.aborted).toBe(true);
        }
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    await firstReviewing;
    heartbeat?.();
    await run;
    expect(reviewed).toEqual([
      { number: 1, aborted: false },
      { number: 2, aborted: false },
    ]);
  } finally {
    interval.mockRestore();
    clear.mockRestore();
    state.close();
    await cleanup();
  }
});

test("poll aborts an automatic review after definitive heartbeat lease loss", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  let heartbeat: (() => void) | undefined;
  const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
    heartbeat = callback;
    return { unref() {} } as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    state.renewPrReviewLease = () => false;
    let reviews = 0;
    let started!: () => void;
    const reviewing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run = runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async (opts) => {
        reviews += 1;
        started();
        await new Promise<void>((resolve) =>
          opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        expect(opts.signal?.aborted).toBe(true);
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    await reviewing;
    heartbeat?.();
    const result = await run;
    expect(reviews).toBe(1);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: "review lease lost while review in flight" }),
      ]),
    );
  } finally {
    interval.mockRestore();
    clear.mockRestore();
    state.close();
    await cleanup();
  }
});

test("poll diagnoses review lease acquisition errors without spending", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    state.acquirePrReviewLease = () => {
      throw new Error("lease DB unavailable");
    };
    let reviews = 0;
    const result = await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async () => {
        reviews += 1;
        return okReview();
      },
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(reviews).toBe(0);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: "review lease acquisition failed: lease DB unavailable" }),
        expect.objectContaining({ message: "review lease unavailable; automatic review deferred" }),
      ]),
    );
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll isolates command-list failure and still runs automatic review", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    provider.listIssueComments = async () => {
      throw new Error("comments unavailable");
    };
    provider.postIssueComment = async (_ref, body) => issueComment("reply", body);
    provider.addIssueCommentReaction = async () => undefined;
    const result = await runPollOnce(postConfig(repos.one), {
      provider,
      state,
      review: async () => okReview(),
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(result.prs[0]?.reviewed).toBe(true);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: "comments unavailable" })]),
    );
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll leaves scan-disabled repositories unchanged", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    let scans = 0;
    await runPollOnce(config(repos), {
      provider: new FakeVcs([["owner/one", []]]),
      state,
      scan: (async () => {
        scans += 1;
        return okReview();
      }) as unknown as NonNullable<PollDeps["scan"]>,
    });
    expect(scans).toBe(0);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll runs scan-only repositories with GitHub state identity and no PR lookup", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([]);
    const scans: unknown[] = [];
    const result = await runPollOnce(
      ConfigSchema.parse({ repos: [{ path: repos.one, poll: false, scan: true, scan_issues: true }] }),
      {
        provider,
        state,
        scan: (async (options: Parameters<NonNullable<PollDeps["scan"]>>[0]) => {
          scans.push(options);
          return okReview();
        }) as unknown as NonNullable<PollDeps["scan"]>,
      },
    );
    expect(result.repos).toBe(1);
    expect(provider.listCalls).toEqual([]);
    expect(provider.userCalls).toBe(0);
    expect(scans).toMatchObject([
      { repo: await realpath(repos.one), persist: true, githubRepo: "owner/one" },
    ]);
  } finally {
    state.close();
    await cleanup();
  }
});
test("poll scan-only skips unavailable app provider when issues are disabled", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const scans: Parameters<NonNullable<PollDeps["scan"]>>[0][] = [];
    await runPollOnce(
      ConfigSchema.parse({
        github: { auth: "app", app_id: 1 },
        repos: [{ path: repos.one, poll: false, scan: true, scan_issues: false }],
      }),
      {
        state,
        scan: (async (options: Parameters<NonNullable<PollDeps["scan"]>>[0]) => {
          scans.push(options);
          return okReview();
        }) as unknown as NonNullable<PollDeps["scan"]>,
      },
    );
    expect(scans).toHaveLength(1);
    expect(scans[0]).toMatchObject({ repo: await realpath(repos.one), persist: true });
    expect(scans[0]?.vcs).toBeUndefined();
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll continues scheduled scans after PR authentication fails", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    const provider = new FakeVcs([]);
    provider.currentUser = async () => {
      throw new Error("authentication failed");
    };
    let scans = 0;
    const result = await runPollOnce(
      ConfigSchema.parse({ repos: [{ path: repos.one, poll: true, scan: true }] }),
      {
        provider,
        state,
        scan: (async () => {
          scans += 1;
          return okReview();
        }) as unknown as NonNullable<PollDeps["scan"]>,
      },
    );
    expect(scans).toBe(1);
    expect(provider.listCalls).toEqual([]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ repo: "*", message: "authentication failed" }),
    ]);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll honors runtime scan settings and latest scan schedule", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const now = new Date().toISOString();
  try {
    await writeFile(join(repos.one, ".revu.yaml"), "revu:\n  scan: true\n  scan_interval_minutes: 60\n");
    let scans = 0;
    const scan = (async () => {
      scans += 1;
      return okReview();
    }) as unknown as NonNullable<PollDeps["scan"]>;
    const cfg = ConfigSchema.parse({ repos: [{ path: repos.one, poll: false }] });
    await runPollOnce(cfg, { state, scan, now: () => now });
    expect(scans).toBe(1);
    state.startRun({ id: "fresh-scan", repo: "owner/one", mode: "scan" });
    state.finishRun("fresh-scan", { status: "failed" });
    await runPollOnce(cfg, { state, scan, now: () => now });
    expect(scans).toBe(1);
    await runPollOnce(cfg, { state, scan, now: () => new Date(Date.parse(now) + 61 * 60_000).toISOString() });
    expect(scans).toBe(2);
    await writeFile(join(repos.one, ".revu.yaml"), "revu:\n  scan: false\n");
    const disabled = await runPollOnce(
      ConfigSchema.parse({ repos: [{ path: repos.one, poll: false, scan: true }] }),
      {
        state,
        scan,
        now: () => new Date(Date.parse(now) + 121 * 60_000).toISOString(),
      },
    );
    expect(scans).toBe(2);
    expect(disabled.repos).toBe(0);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll ignores invalid runtime scan overrides without suppressing PR polling", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(join(repos.one, ".revu.yaml"), "revu:\n  profile: missing\n  scan: true\n");
    const provider = new FakeVcs([["owner/one", [pr("owner/one", 1, sha1)]]]);
    let scans = 0;
    const scan = (async () => {
      scans += 1;
      return okReview();
    }) as unknown as NonNullable<PollDeps["scan"]>;
    const result = await runPollOnce(ConfigSchema.parse({ repos: [{ path: repos.one, poll: true }] }), {
      provider,
      state,
      scan,
      review: async () => okReview(),
      feedback: async () => ({ exitCode: 0 }),
    });
    expect(provider.listCalls).toEqual([{ repo: "owner/one", author: "me" }]);
    expect(scans).toBe(0);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ stage: "scan", message: expect.stringContaining("unknown profile") }),
    ]);

    provider.listCalls = [];
    const scanOnly = await runPollOnce(ConfigSchema.parse({ repos: [{ path: repos.one, poll: false }] }), {
      provider,
      state,
      scan,
    });
    expect(provider.listCalls).toEqual([]);
    expect(scans).toBe(0);
    expect(scanOnly.diagnostics).toEqual([
      expect.objectContaining({ stage: "scan", message: expect.stringContaining("unknown profile") }),
    ]);
  } finally {
    state.close();
    await cleanup();
  }
});
test("poll hands its scan lease to runScan and releases it once", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const now = new Date().toISOString();
  try {
    const release = spyOn(state, "releaseScanLease");
    const result = await runPollOnce(
      ConfigSchema.parse({ repos: [{ path: repos.one, poll: false, scan: true }] }),
      {
        state,
        now: () => now,
        scan: (options) => runScan({ ...options, profile: "missing" }),
      },
    );
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ stage: "scan", message: expect.stringContaining("unknown profile") }),
    ]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(state.acquireScanLease("owner/one", "next", sha1, now, 24 * 60 * 60 * 1000)).toBe(true);
  } finally {
    state.close();
    await cleanup();
  }
});

test("poll scan lease contention skips and scan failures release before PR polling continues", async () => {
  const { repos, cleanup } = await repoSet();
  const state = await StateDb.open(":memory:");
  const now = new Date().toISOString();
  try {
    const provider = new FakeVcs([
      ["owner/one", [pr("owner/one", 1, sha1)]],
      ["owner/two", []],
    ]);
    expect(state.acquireScanLease("owner/one", "other", sha1, now, 24 * 60 * 60 * 1000)).toBe(true);
    let scans = 0;
    await runPollOnce(ConfigSchema.parse({ repos: [{ path: repos.one, poll: true, scan: true }] }), {
      provider,
      state,
      now: () => now,
      review: async () => okReview(),
      feedback: async () => ({ exitCode: 0 }),
      scan: (async () => {
        scans += 1;
        return okReview();
      }) as unknown as NonNullable<PollDeps["scan"]>,
    });
    expect(scans).toBe(0);
    state.releaseScanLease("owner/one", "other");
    const result = await runPollOnce(
      ConfigSchema.parse({
        repos: [
          { path: repos.one, poll: true, scan: true },
          { path: repos.two, poll: false, scan: true },
        ],
      }),
      {
        provider,
        state,
        review: async () => okReview(),
        feedback: async () => ({ exitCode: 0 }),
        scan: (async (options: Parameters<NonNullable<PollDeps["scan"]>>[0]) => {
          if (options.repo === (await realpath(repos.one)))
            return { ...okReview(), exitCode: 1, text: "scan failed" };
          throw new Error("scan threw");
        }) as unknown as NonNullable<PollDeps["scan"]>,
      },
    );
    expect(result.prs).toHaveLength(1);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: "scan", message: "scan failed" }),
        expect.objectContaining({ stage: "scan", message: "scan threw" }),
      ]),
    );
    expect(state.acquireScanLease("owner/one", "next", sha1, now, 24 * 60 * 60 * 1000)).toBe(true);
  } finally {
    state.close();
    await cleanup();
  }
});

class FakeVcs implements VcsProvider {
  readonly name = "fake";
  listCalls: { repo: string; author?: string }[] = [];
  failRepos = new Set<string>();
  userError?: Error;
  postError?: Error;
  userCalls = 0;
  postCalls: ReviewPostOptions[] = [];
  issueComments: FakeIssueComment[] = [];
  constructor(private open: [string, PrInfo[]][]) {}
  setOpen(repo: string, prs: PrInfo[]) {
    const index = this.open.findIndex(([key]) => key === repo);
    if (index === -1) this.open.push([repo, prs]);
    else this.open[index] = [repo, prs];
  }
  async listOpenPrs(repo: string, author?: string) {
    this.listCalls.push(author === undefined ? { repo } : { repo, author });
    if (this.failRepos.has(repo)) throw new Error("list failed");
    return this.open.find(([key]) => key === repo)?.[1] ?? [];
  }
  async currentUser() {
    this.userCalls += 1;
    if (this.userError) throw this.userError;
    return "me";
  }
  async prInfo(ref: PrRef) {
    return pr(ref.repo, ref.number, sha1);
  }
  async prDiff() {
    return "";
  }
  async checkoutWorktree() {}
  async postReview(_ref: PrRef, opts: ReviewPostOptions) {
    if (this.postError) throw this.postError;
    this.postCalls.push(opts);
    return { commentIds: {}, summaryId: "s" };
  }
  listIssueComments?: NonNullable<VcsProvider["listIssueComments"]>;
  postIssueComment?: NonNullable<VcsProvider["postIssueComment"]>;
  addIssueCommentReaction?: NonNullable<VcsProvider["addIssueCommentReaction"]>;
  async listIssueCommentReactions() {
    return [];
  }
  async deleteIssueCommentReaction() {
    return "deleted" as const;
  }
  async listThreads() {
    return { status: "ok" as const, threads: [], notes: [] };
  }
  async reply() {}
  async resolveThread() {}
  async checkRunAnnotations() {
    return { status: "ok" as const, annotations: [] };
  }
  async downloadArtifact() {
    return "missing" as const;
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function issueComment(id: string, body: string): FakeIssueComment {
  return {
    id,
    body,
    author: { login: "member", type: "User" },
    author_association: "MEMBER",
    created_at: "2026-01-01T00:00:01.000Z",
    updated_at: "2026-01-01T00:00:01.000Z",
  };
}
function pr(repoName: string, number: number, head_sha: string): PrInfo {
  return {
    repo: repoName,
    number,
    head_sha,
    base_sha: "0".repeat(40),
    base_ref: "main",
    head_ref: "pr",
    author: "me",
  };
}

function decoratedReviewRunner(opts: PrReviewOptions): Runner {
  const base = opts.runner ?? createRunner(opts.config);
  if (!opts.wrapRunner) throw new Error("missing poll runner decorator");
  return opts.wrapRunner(base, "a".repeat(40));
}

function okReview() {
  return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
}

function oversizedReview(planned: number, max: number) {
  return {
    exitCode: 2,
    posted: false,
    findings: 0,
    inline: 0,
    overflow: 0,
    plannedRuns: planned,
    maxPlannedRuns: max,
  };
}

function seedPr(
  state: StateDb,
  repo: string,
  number: number,
  head: string,
  staticPending = false,
  summary = "",
) {
  const run = `${repo}#${number}`;
  state.startRun({ id: run, repo, pr: number, mode: "pr" });
  state.recordSuccessfulPost({
    repo,
    pr: number,
    head_sha: head,
    summary_comment_id: "s",
    run_id: run,
    findings: [],
    static_pending: staticPending,
    summary_markdown: summary,
  });
  if (summary)
    state.updateStaticSummary({ repo, number, summary_markdown: summary, clearPending: !staticPending });
}

function config(repos: { one: string; two: string }): Config {
  return ConfigSchema.parse({
    repos: [
      { path: repos.one, poll: true },
      { path: repos.two, poll: false },
    ],
  });
}

function postConfig(repoPath: string): Config {
  return ConfigSchema.parse({ repos: [{ path: repoPath, poll: true, post: true }] });
}

async function repoSet() {
  const root = await mkdtemp(join(tmpdir(), "revu-poll-"));
  const one = join(root, "one");
  const two = join(root, "two");
  await initRepo(one, "owner/one");
  await initRepo(two, "owner/two");
  return { repos: { one, two }, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function initRepo(dir: string, remote: string) {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", `https://github.com/${remote}.git`]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
}

async function git(cwd: string, args: string[]) {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  if (code) throw new Error(stderr);
}
