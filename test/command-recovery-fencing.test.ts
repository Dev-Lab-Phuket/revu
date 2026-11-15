import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { recoverCommandDelivery } from "../src/feedback/command-executor.ts";
import { StateDb } from "../src/state/db.ts";
import type { PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { EFFECT_RETRY_TABLE, effectPolicy, fixRecoveryPolicy } from "../src/webhook/lifecycle.ts";
import type { WebhookDeliveryStatus } from "../src/webhook/types.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

afterEach(() => setSystemTime());

const at = "2026-10-31T12:00:00.000Z";
const stale = "2026-10-31T11:49:00.000Z";
const key = { repo: "owner/repo", pr: 1, comment_id: "42" };
const commit = "c".repeat(40);
const branch = "revu/fix/1/receipt";

for (const phase of Object.keys(EFFECT_RETRY_TABLE) as (keyof typeof EFFECT_RETRY_TABLE)[]) {
  for (const fixPublication of [false, true]) {
    test(`fix-ref retry table ${phase}, stored publication ${fixPublication}`, () => {
      const policy = effectPolicy({ phase, fixPublication }, "fix-ref", at);
      expect(policy.owner).toBe(phase === "dispatched" ? "F" : "I");
      expect(policy.allowed).toBe(phase === "dispatched" && fixPublication);
      expect(policy.policy).toBe("D");
      const snapshot = { phase, fixPublication };
      const viable = phase === "dispatched" && fixPublication;
      expect(fixRecoveryPolicy(snapshot, at)).toBe(viable ? "attempt" : "fail");
      expect(fixRecoveryPolicy({ ...snapshot, due: "2026-10-31T12:01:00.000Z" }, at)).toBe(
        viable ? "wait" : "fail",
      );
      expect(fixRecoveryPolicy({ ...snapshot, stuck: true }, at)).toBe("fail");
    });
  }
}

for (const status of [
  "cancelled",
  "untrusted",
  "expired",
  "superseded",
  "observed",
  "done",
  "deferred",
] as const) {
  test(`stale poll fix recovery ignores ${status} unbound history`, async () => {
    setSystemTime(new Date(at));
    const state = await StateDb.open(":memory:");
    const raw = (state as unknown as { db: Database }).db;
    const effects: string[] = [];
    try {
      state.admitWebhookDelivery({
        ...key,
        delivery_id: "history",
        event: "issue_comment",
        actor: "member",
        command: "fix",
        body_digest: "b".repeat(64),
        created_at: stale,
        received_at: stale,
      });
      raw.run("UPDATE webhook_deliveries SET status = ?, updated_at = ?", [
        status as WebhookDeliveryStatus,
        "2026-10-29T00:00:00.000Z",
      ]);
      // A live W cannot admit poll claims; set it live only after poll dispatch.
      if (status === "deferred") raw.run("UPDATE webhook_deliveries SET status = 'cancelled'");
      expect(
        state.claimPrCommand({
          ...key,
          command: "fix",
          actor: "member",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: stale,
          claim_token: "token",
        }),
      ).toBe(true);
      expect(
        state.markPrCommandDispatched({
          prepared_head: "a".repeat(40),
          ...key,
          claim_token: "token",
          now: stale,
        }),
      ).toBe(true);
      expect(
        state.recordPrCommandFixPublication({
          ...key,
          claim_token: "token",
          fix_branch: branch,
          fix_commit: commit,
        }),
      ).toBe(true);
      raw.run("UPDATE pr_commands SET claimed_at = ?", [stale]);
      if (status === "deferred")
        raw.run(
          "UPDATE webhook_deliveries SET status = 'deferred', retry_phase = 'cleanup', acknowledged_at = ?",
          [stale],
        );
      const history = state.getCommandWebhook(key);
      const publications: {
        branch: string;
        sha: string;
        evidence: ReturnType<typeof state.getCommandEffect>;
      }[] = [];
      const replies: string[] = [];
      const recover = () =>
        recoverCommandDelivery({
          post: true,
          state,
          now: () => Date.parse(at),
          expectedBotLogin: "revu[bot]",
          ref: { repo: key.repo, number: key.pr } as PrInfo,
          acquireReviewLease: () => true,
          review: async () => {
            throw new Error("Recovery must not rerun execution");
          },
          vcs: {
            createRef: async (_repo: string, actualBranch: string, sha: string) => {
              publications.push({
                branch: actualBranch,
                sha,
                evidence: state.getCommandEffect({ ...key, effect: "fix-ref" }),
              });
              effects.push("ref");
              return { status: "created", sha };
            },
            postIssueComment: async (_ref: PrInfo, body: string) => {
              effects.push("reply");
              replies.push(body);
              return checkedBotReply("43", body, at);
            },
            listIssueCommentReactions: async () => [],
            addIssueCommentReaction: async () => ({ id: "44" }),
          } as unknown as VcsProvider,
        });
      await recover();
      expect(publications).toHaveLength(1);
      for (const publication of publications) {
        expect(publication).toMatchObject({
          branch,
          sha: commit,
          evidence: { attempts: 1, next_at: "2026-10-31T12:01:00.000Z" },
        });
      }
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain(branch);
      expect(effects).toEqual(["ref", "reply"]);
      expect(state.getPrCommand(key)).toMatchObject({
        status: "completed",
        claim_token: null,
        reply_comment_id: "43",
      });
      expect(state.getCommandWebhook(key)).toEqual(history);
      await recover();
      expect(effects.filter((effect) => effect === "ref")).toHaveLength(1);
    } finally {
      state.close();
    }
  });
}

for (const boundary of [
  "eyes",
  "publication-read",
  "ref",
  "effect-handoff",
  "reply-list",
  "ack-list",
] as const) {
  test(`recovery fences external effects after ownership loss at ${boundary}`, async () => {
    setSystemTime(new Date(at));
    const state = await StateDb.open(":memory:");
    const raw = (state as unknown as { db: Database }).db;
    let owns = true;
    const effects: string[] = [];
    try {
      expect(
        state.claimPrCommand({
          ...key,
          command: "fix",
          actor: "member",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: stale,
          claim_token: "token",
        }),
      ).toBe(true);
      expect(
        state.markPrCommandDispatched({
          prepared_head: "a".repeat(40),
          ...key,
          claim_token: "token",
          now: at,
        }),
      ).toBe(true);
      expect(
        state.recordPrCommandFixPublication({
          ...key,
          claim_token: "token",
          fix_branch: branch,
          fix_commit: commit,
        }),
      ).toBe(true);
      raw.run("UPDATE pr_commands SET claimed_at = ?", [stale]);
      if (boundary === "eyes") state.recordPrCommandReactionIntent({ ...key, content: "eyes" });
      if (boundary === "publication-read") {
        const read = state.getPrCommandFixPublication.bind(state);
        state.getPrCommandFixPublication = (input) => {
          const result = read(input);
          queueMicrotask(() => {
            owns = false;
          });
          return result;
        };
      }
      if (boundary === "reply-list" || boundary === "ack-list") {
        expect(
          state.finishPrCommand({
            ...key,
            claim_token: "token",
            status: "completed",
            reply: "Fixed.",
          }),
        ).toBe(true);
        if (boundary === "reply-list") raw.run("UPDATE pr_commands SET reply_attempted_at = ?", [stale]);
        else state.markPrCommandReplyPosted({ ...key, reply_comment_id: "reply", reply_kind: "text" });
      }
      const vcs = {
        listIssueCommentReactions: async () => {
          if (boundary === "eyes" || boundary === "ack-list") owns = false;
          return [];
        },
        createRef: async () => {
          effects.push("ref");
          if (boundary === "ref") owns = false;
          if (boundary === "effect-handoff") {
            raw.run("UPDATE command_effect_leases SET owner = 'successor'");
          }
          return { status: "created", sha: commit };
        },
        listIssueComments: async () => {
          owns = false;
          return [];
        },
        postIssueComment: async (_ref: PrInfo, body: string) => {
          effects.push("reply");
          return checkedBotReply("reply", body, at);
        },
        addIssueCommentReaction: async () => {
          effects.push("reaction");
        },
        deleteIssueCommentReaction: async () => {
          effects.push("delete");
          return "deleted";
        },
      } as unknown as VcsProvider;
      await recoverCommandDelivery({
        post: true,
        state,
        vcs,
        ref: { repo: key.repo, number: key.pr } as PrInfo,
        expectedBotLogin: "revu[bot]",
        ownsCommand: () => owns,
        now: () => Date.parse(at),
        acquireReviewLease: () => true,
        review: async () => {
          throw new Error("Recovery must not execute models");
        },
      });
      expect(effects).toEqual(boundary === "ref" || boundary === "effect-handoff" ? ["ref"] : []);
      expect(state.getPrCommand(key)?.status).toBe(
        boundary === "reply-list" || boundary === "ack-list" ? "completed" : "claimed",
      );
      expect(state.getPrCommand(key)?.acked_at).toBeNull();
      if (boundary === "ref" || boundary === "effect-handoff") {
        expect(state.getCommandEffect({ ...key, effect: "fix-ref" })).toMatchObject({
          attempts: 1,
          next_at: "2026-10-31T12:01:00.000Z",
        });
      }
    } finally {
      state.close();
    }
  });
}
