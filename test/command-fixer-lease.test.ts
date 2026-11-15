import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { ConfigSchema } from "../src/config.ts";
import { processPrCommands } from "../src/feedback/command-executor.ts";
import type { Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import type { IssueComment, PrInfo, VcsProvider } from "../src/vcs/provider.ts";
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
const comment: IssueComment = {
  id: key.comment_id,
  body: "@revu fix",
  created_at: new Date(start).toISOString(),
  updated_at: new Date(start).toISOString(),
  author: { login: "member", type: "User" },
  author_association: "MEMBER",
};
afterEach(() => setSystemTime());

async function fixture(budget?: number) {
  setSystemTime(new Date(start));
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    poll: budget === undefined ? {} : { max_daily_cost_usd: budget },
    repos: [{ path: ".", post: true, fix_agent: true, teachers: ["member"] }],
  });
  const repo = config.repos[0];
  if (!repo) throw new Error("missing repo");
  state.initializeCommandCutoff({
    repo: key.repo,
    number: key.pr,
    since: new Date(start - 1_000).toISOString(),
    since_id: "1",
    after_id: "1",
  });
  const findings = spyOn(state, "listOpenFindings").mockReturnValue([
    {
      fingerprint: "finding",
      comment_id: "finding",
      severity: "high",
      file: "a.ts",
      line: 1,
    } as ReturnType<StateDb["listOpenFindings"]>[number],
  ]);
  const provider = {
    listIssueComments: async () => [comment],
    listIssueCommentReactions: async () => [],
    addIssueCommentReaction: async () => ({ id: "eyes" }),
    postIssueComment: async (_ref: PrInfo, body: string) =>
      checkedBotReply("reply", body, comment.created_at),
    listThreads: async () => ({
      status: "ok",
      threads: [{ id: "thread", fingerprint: "finding", resolved: false, comments: [{ body: "finding" }] }],
      notes: [],
    }),
  } as unknown as VcsProvider;
  let calls = 0;
  const runner: Runner = {
    name: "offline",
    check: async () => ({ ok: true, detail: "offline" }),
    run: async () => {
      calls++;
      return {
        text: "[]",
        tokens_est: 0,
        steps: 0,
        usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, turns: 0 },
      };
    },
  };
  return {
    state,
    config,
    repo,
    provider,
    runner,
    calls: () => calls,
    close: () => {
      findings.mockRestore();
      state.close();
    },
  };
}

for (const budget of [undefined, 10]) {
  test(`poll fixer budget=${budget} defers behind a live PR lease without consuming the cursor`, async () => {
    const f = await fixture(budget);
    const host = buildCommandHost({
      ...f,
      repoPath: ".",
      pr,
      expectedBotLogin: "revu[bot]",
      deps: {
        runner: f.runner,
        fix: async (input) => {
          await input.runner.run({ agent: "fixer", cwd: ".", prompt: "" });
          return { status: "completed", reply: "fixed", cost_complete: true };
        },
      },
    });
    const commits = spyOn(f.state, "commitCommandSpend");
    try {
      expect(
        f.state.acquirePrReviewLease({
          repo: key.repo,
          pr: key.pr,
          owner: "review-A",
          staleBefore: new Date(start - 600_000).toISOString(),
        }),
      ).toBe(true);
      const cursor = f.state.getPrState(key.repo, key.pr)?.commands_since_id;
      const result = await processPrCommands(host.opts);
      expect(f.calls()).toBe(0);
      expect(result.reviewRan).toBe(false);
      expect(f.state.getPrCommand(key)).toBeNull();
      expect(f.state.getPrState(key.repo, key.pr)?.commands_since_id).toBe(cursor);
      expect(f.state.renewPrReviewLease({ repo: key.repo, pr: key.pr, owner: "review-A" })).toBe(true);
      f.state.releasePrReviewLease({ repo: key.repo, pr: key.pr, owner: "review-A" });
      await processPrCommands(host.opts);
      expect(f.calls()).toBe(1);
      expect(f.state.getPrCommand(key)).toMatchObject({
        status: "completed",
        dispatched_at: expect.any(String),
      });
      expect(f.state.getPrState(key.repo, key.pr)?.commands_since_id).toBe(key.comment_id);
      expect(commits).not.toHaveBeenCalled();
    } finally {
      host.release();
      commits.mockRestore();
      f.close();
    }
  });

  test(`poll fixer budget=${budget} cannot run with a receipt but no acquired PR lease`, async () => {
    const f = await fixture(budget);
    const host = buildCommandHost({ ...f, repoPath: ".", pr });
    try {
      expect(
        f.state.claimPrCommand({
          ...key,
          command: "fix",
          actor: "member",
          target_head: pr.head_sha,
          body_digest: "d".repeat(64),
          claim_token: "fix-claim",
          created_at: comment.created_at,
        }),
      ).toBe(true);
      host.opts.onClaim?.("fix-claim", key.comment_id);
      await expect(
        host.decorateRunner(f.runner).run({ agent: "fixer", cwd: ".", prompt: "" }),
      ).rejects.toThrow("review execution ownership lost");
      expect(f.calls()).toBe(0);
      expect(host.reviewSignal.aborted).toBe(true);
      expect(f.state.getPrCommand(key)?.dispatched_at).toBeNull();
    } finally {
      host.release();
      f.close();
    }
  });

  for (const afterDispatch of [false, true]) {
    test(`poll fixer budget=${budget} latches lease takeover ${afterDispatch ? "after" : "before"} first dispatch`, async () => {
      const f = await fixture(budget);
      const host = buildCommandHost({
        ...f,
        repoPath: ".",
        pr,
        expectedBotLogin: "revu[bot]",
        deps: {
          runner: f.runner,
          fix: async (input) => {
            if (afterDispatch) await input.runner.run({ agent: "fixer", cwd: ".", prompt: "" });
            setSystemTime(new Date(start + 600_100));
            expect(
              f.state.acquirePrReviewLease({
                repo: key.repo,
                pr: key.pr,
                owner: "review-B",
                staleBefore: new Date(start + 100).toISOString(),
              }),
            ).toBe(true);
            await expect(input.runner.run({ agent: "fixer", cwd: ".", prompt: "" })).rejects.toThrow(
              "review lease lost",
            );
            expect(host.reviewSignal.aborted).toBe(true);
            const renew = spyOn(f.state, "renewPrReviewLease").mockReturnValue(true);
            try {
              await expect(input.runner.run({ agent: "fixer", cwd: ".", prompt: "" })).rejects.toThrow(
                "review lease lost",
              );
              expect(await host.opts.acquireReviewLease()).toBe(false);
            } finally {
              renew.mockRestore();
            }
            return { status: "completed", reply: "must not publish", cost_complete: true };
          },
        },
      });
      try {
        const result = await processPrCommands(host.opts);
        expect(f.calls()).toBe(afterDispatch ? 1 : 0);
        expect(result.dispatch).toBe("lost");
        expect(f.state.getPrCommand(key)).toMatchObject({
          status: "claimed",
          dispatched_at: afterDispatch ? expect.any(String) : null,
        });
        host.release();
        expect(f.state.renewPrReviewLease({ repo: key.repo, pr: key.pr, owner: "review-B" })).toBe(true);
      } finally {
        host.release();
        f.close();
      }
    });
  }
}
