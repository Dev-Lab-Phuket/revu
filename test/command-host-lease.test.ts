import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost as buildPollHost } from "../src/cli/command-host.ts";
import { ConfigSchema } from "../src/config.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { buildCommandHost as buildWebhookHost } from "../src/feedback/command-host.ts";
import type { Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import type { IssueComment, PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { controlledWork } from "./helpers/webhook-worker/clock.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

const start = Date.parse("2026-11-02T12:00:00.000Z");
const key = { repo: "owner/repo", pr: 1, comment_id: "42" };
const pr: PrInfo = {
  repo: key.repo,
  number: key.pr,
  head_sha: "a".repeat(40),
  base_sha: "b".repeat(40),
  head_ref: "feature",
  base_ref: "main",
  author: "member",
};
afterEach(() => setSystemTime());

for (const lane of ["poll", "webhook"] as const) {
  for (const effect of ["runner", "review-post"] as const) {
    for (const failure of ["takeover", "exception"] as const) {
      test(`${lane} ${effect} rechecks the review lease before dispatch after ${failure}`, async () => {
        setSystemTime(new Date(start));
        const state = await StateDb.open(":memory:");
        const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
        const repo = config.repos[0];
        if (!repo) throw new Error("missing repo");
        const entered = controlledWork();
        const resume = controlledWork();
        const effects: string[] = [];
        const comment: IssueComment = {
          id: key.comment_id,
          body: "@revu review",
          created_at: new Date(start).toISOString(),
          updated_at: new Date(start).toISOString(),
          author: { login: "member", type: "User" },
          author_association: "MEMBER",
        };
        const runner: Runner = {
          name: "offline",
          check: async () => ({ ok: true, detail: "offline" }),
          run: async () => {
            effects.push("runner");
            return {
              text: "[]",
              tokens_est: 0,
              steps: 0,
              usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 0 },
            };
          },
        };
        const provider = {
          listIssueCommentReactions: async () => [],
          addIssueCommentReaction: async () => ({ id: "eyes" }),
          postIssueComment: async (_ref: PrInfo, body: string) => {
            effects.push("terminal-reply");
            return checkedBotReply("reply", body, comment.created_at);
          },
        } as unknown as VcsProvider;
        const buildHost = lane === "poll" ? buildPollHost : buildWebhookHost;
        const host = buildHost({
          config,
          repo,
          repoPath: ".",
          pr,
          state,
          provider,
          expectedBotLogin: "revu[bot]",
          ...(lane === "webhook"
            ? {
                onDispatch: () => {
                  effects.push("worker-dispatch");
                },
              }
            : {}),
          // Acquire the review lease at t=0, but claim the receipt at t=5s.
          preflightReview: async () => {
            setSystemTime(new Date(start + 5_000));
          },
          deps: {
            review: async (options) => {
              entered.resolve();
              await resume.promise;
              if (effect === "runner") {
                if (!options.wrapRunner) throw new Error("missing runner wrapper");
                await options
                  .wrapRunner(runner, "a".repeat(40))
                  .run({ agent: "reviewer", prompt: "", cwd: "." });
              } else {
                options.onBeforeReviewPost?.("a".repeat(40));
                effects.push("review-post");
              }
              return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
            },
          },
        });
        const renew = spyOn(state, "renewPrReviewLease");
        const work = processPrCommand(host.opts, comment);
        try {
          await entered.promise;
          setSystemTime(new Date(start + 600_100));
          expect(state.getPrCommand(key)?.claimed_at).toBe(new Date(start + 5_000).toISOString());
          expect(host.reviewSignal.aborted).toBe(false);
          // No heartbeat runs while A is suspended. B can take over the stale PR
          // lease even though A's command receipt is still younger than 10 minutes.
          if (failure === "takeover") {
            expect(
              state.acquirePrReviewLease({
                repo: key.repo,
                pr: key.pr,
                owner: "automatic-review-B",
                staleBefore: new Date(start + 100).toISOString(),
              }),
            ).toBe(true);
          } else {
            renew.mockImplementation(() => {
              throw new Error("SQLite busy timeout");
            });
          }
          resume.resolve();
          const result = await work;
          expect(effects).toEqual([]);
          expect(result.dispatch).toBe("lost");
          expect(host.reviewSignal.aborted).toBe(true);
          expect(state.getPrCommand(key)).toMatchObject({ status: "claimed", dispatched_at: null });
          // Neither a later successful check nor reacquisition can revive A.
          renew.mockRestore();
          expect(await host.opts.acquireReviewLease()).toBe(false);
          await expect(
            host.opts.review({ profile: "standard", full: true, automatic: false }),
          ).rejects.toThrow("review lease lost");
          expect(effects).toEqual([]);
          if (failure === "takeover") {
            host.release();
            expect(
              state.renewPrReviewLease({ repo: key.repo, pr: key.pr, owner: "automatic-review-B" }),
            ).toBe(true);
          }
        } finally {
          resume.resolve();
          await work;
          renew.mockRestore();
          host.release();
          state.close();
        }
      });
    }
  }
}
