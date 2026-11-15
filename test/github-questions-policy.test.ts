import { expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { recoverCommandDelivery } from "../src/feedback/command-executor.ts";
import { parseCommand } from "../src/feedback/commands.ts";
import { StateDb } from "../src/state/db.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

for (const policy of ["ack-only", "closed", "posting", "spend", "receive-only"] as const) {
  test(`webhook question ${policy} retains no-inference policy`, async () => {
    const state = await StateDb.open(":memory:");
    const at = new Date().toISOString();
    const key = { repo: "owner/name", pr: 1, comment_id: "123" };
    const pr = {
      repo: key.repo,
      number: 1,
      author: "owner",
      head_sha: "a".repeat(40),
      base_sha: "b".repeat(40),
      head_ref: "feature",
      base_ref: "main",
      state: policy === "closed" ? ("CLOSED" as const) : ("OPEN" as const),
    };
    const comment = {
      id: "123",
      body: "@revu ask Why here?",
      author: { login: "owner", type: "User" },
      author_association: "OWNER",
      created_at: at,
      updated_at: at,
    };
    const replies: string[] = [];
    let calls = 0;
    const provider = {
      prInfo: async () => pr,
      getIssueComment: async () => comment,
      postIssueComment: async (_: unknown, body: string) => {
        replies.push(body);
        return checkedBotReply("999", body, at);
      },
      listIssueCommentReactions: async () => [],
      addIssueCommentReaction: async () => ({ id: "7" }),
      deleteIssueCommentReaction: async () => "deleted",
    } as unknown as VcsProvider;
    try {
      state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      state.admitWebhookDelivery(
        {
          ...key,
          delivery_id: "d",
          event: "issue_comment",
          command: "question",
          actor: "owner",
          body_digest: parseCommand(comment.body)?.digest ?? "invalid",
          created_at: at,
          received_at: at,
        },
        policy === "receive-only" ? {} : { status: "pending_ack" },
      );
      if (policy === "receive-only") {
        expect(state.nextWebhookDelivery("execution", at)).toBeNull();
        expect(state.getPrCommand(key)).toBeNull();
        expect(replies).toEqual([]);
        return;
      }
      const ack = state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: at });
      state.transitionWebhookDelivery({
        ...webhookClaimFence(ack),
        delivery_id: "d",
        owner: "worker",
        status: "queued",
        now: at,
      });
      const delivery = state.claimWebhookDelivery({
        delivery_id: "d",
        owner: "worker",
        lane: "execution",
        now: at,
      });
      if (!delivery) throw new Error("delivery missing");
      const config = ConfigSchema.parse({ repos: [{ path: ".", post: policy !== "posting" }] });
      const repo = config.repos[0];
      if (!repo) throw new Error("repo missing");
      await executeWebhook(
        {
          mode: policy === "ack-only" ? "ack-only" : "execute",
          state,
          host: {
            config,
            repo,
            repoPath: ".",
            state,
            provider,
            expectedBotLogin: "revu[bot]",
            canSpend: () => policy !== "spend",
            deps: {
              runner: {
                name: "fake",
                check: async () => ({ ok: true, detail: "offline" }),
                run: async () => {
                  calls++;
                  throw new Error("forbidden inference");
                },
              },
            },
          },
        },
        delivery,
        {
          owner: "worker",
          signal: new AbortController().signal,
          owns: () => state.ownsWebhookWorker("worker"),
        },
      );
      expect(calls).toBe(0);
      expect(state.getPrCommand(key)?.status).toBe("refused");
      expect(replies).toHaveLength(1);
      expect(state.listRuns()).toEqual([]);
    } finally {
      state.close();
    }
  });
}

test("stale dispatched question recovers interruption only, not another Ask call", async () => {
  const state = await StateDb.open(":memory:");
  const key = { repo: "owner/name", pr: 1, comment_id: "123" };
  const at = new Date().toISOString();
  const ref = {
    repo: key.repo,
    number: 1,
    author: "owner",
    head_sha: "a".repeat(40),
    base_sha: "b".repeat(40),
    head_ref: "feature",
    base_ref: "main",
  };
  const replies: string[] = [];
  try {
    state.claimPrCommand({
      ...key,
      command: "question",
      actor: "owner",
      question: "Why here?",
      body_digest: "c".repeat(64),
      target_head: ref.head_sha,
      claim_token: "claim",
      created_at: at,
    });
    expect(
      state.markPrCommandDispatched({
        ...key,
        claim_token: "claim",
        now: at,
        effect: "runner",
        prepared_head: ref.head_sha,
      }),
    ).toBe(true);
    await recoverCommandDelivery({
      post: true,
      state,
      ref,
      now: () => Date.now() + 3_600_000,
      acquireReviewLease: () => {
        throw new Error("no review lease");
      },
      review: async () => {
        throw new Error("no review");
      },
      question: async () => {
        throw new Error("no Ask replay");
      },
      expectedBotLogin: "revu[bot]",
      vcs: {
        postIssueComment: async (_: unknown, body: string) => {
          replies.push(body);
          return checkedBotReply("999", body, at);
        },
        listIssueCommentReactions: async () => [],
        addIssueCommentReaction: async () => ({ id: "7" }),
        deleteIssueCommentReaction: async () => "deleted",
      } as unknown as VcsProvider,
    });
    expect(state.getPrCommand(key)?.status).toBe("failed");
    expect(replies[0]).toContain("Command interrupted");
    expect(state.listRuns()).toEqual([]);
  } finally {
    state.close();
  }
});
