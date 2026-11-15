import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { processPrCommand, recoverCommandDelivery } from "../src/feedback/command-executor.ts";
import { addCommandEyes, recoverCommandEyes, removeCommandEyes } from "../src/feedback/command-reactions.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import {
  compositePhase,
  fixRecoveryPolicy,
  participatingWebhook,
  pollDispatchPolicy,
} from "../src/webhook/lifecycle.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { WEBHOOK_FINISHED_STATUSES, WEBHOOK_NONTERMINAL_STATUSES } from "../src/webhook/types.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

const receiptStates = [
  "absent",
  "pending",
  "claimed",
  "completed",
  "refused",
  "failed",
  "reply-confirmed",
  "acknowledged",
  "stuck",
] as const;

for (const status of [...WEBHOOK_FINISHED_STATUSES, ...WEBHOOK_NONTERMINAL_STATUSES]) {
  for (const receiptState of [null, "pending", "claimed", "completed", "refused", "failed"] as const) {
    test(`participation table: ${status} x ${receiptState ?? "absent"}`, () => {
      for (const bound of [false, true]) {
        const w = { status, command_claim_token: bound ? "claim" : null };
        const c = receiptState ? { status: receiptState, claim_token: "claim" } : null;
        expect(participatingWebhook(w, c)).toBe(
          !c || (bound && WEBHOOK_NONTERMINAL_STATUSES.includes(status)) ? w : null,
        );
      }
    });
  }
}

for (const status of WEBHOOK_FINISHED_STATUSES) {
  for (const receiptState of receiptStates) {
    test(`finished history readers: ${status} x ${receiptState}`, async () => {
      const f = await serviceFixture();
      setSystemTime(new Date(f.at));
      const raw = (f.state as unknown as { db: Database }).db;
      const claim = {
        ...f.key,
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "poll-token",
      };
      const opts = {
        post: true,
        state: f.state,
        vcs: f.provider,
        ref: f.pr,
        expectedBotLogin: "revu[bot]",
        now: f.clock.now,
      };
      try {
        f.enqueue();
        raw.run(
          `UPDATE webhook_deliveries SET status = ?, worker_owner = NULL,
          retry_phase = 'cleanup', acknowledged_at = ?, dispatched_at = ?,
          spend_blocked_by = '100', spend_blocked_committed = 1, updated_at = ?`,
          [
            status,
            f.at,
            f.at,
            receiptState === "absent" ? f.at : new Date(Date.parse(f.at) - 3 * 86_400_000).toISOString(),
          ],
        );
        const history = f.state.getWebhookDelivery("d");
        if (receiptState !== "absent") {
          expect(f.state.claimPrCommand(claim)).toBe(true);
          // Claim-time copying and subsequent blocker reads must use C, never finished W.
          expect(f.state.getPrCommand(f.key)?.spend_blocked_by).toBeNull();
          const terminal = !["pending", "claimed"].includes(receiptState);
          if (terminal) {
            expect(
              f.state.finishPrCommand({
                ...claim,
                status:
                  receiptState === "refused" ? "refused" : receiptState === "failed" ? "failed" : "completed",
                reply: "Done",
              }),
            ).toBe(true);
          }
          if (receiptState === "pending")
            raw.run("UPDATE pr_commands SET status = 'pending', claim_token = NULL");
          if (["reply-confirmed", "acknowledged"].includes(receiptState))
            raw.run("UPDATE pr_commands SET reply_posted_at = ?", [f.at]);
          if (receiptState === "acknowledged") raw.run("UPDATE pr_commands SET acked_at = ?", [f.at]);
          if (receiptState === "stuck") raw.run("UPDATE pr_commands SET stuck_at = ?", [f.at]);
          expect(participatingWebhook(history, f.state.getPrCommand(f.key))).toBeNull();
          expect(f.state.commandSpendBlocker(f.key)).toBeNull();
          expect(f.state.firstWebhookSpend(f.key)?.comment_id ?? null).toBe(
            receiptState === "claimed" ? "123" : null,
          );
          const c = f.state.getPrCommand(f.key);
          expect(compositePhase(history, c)).toBe(
            terminal
              ? ["reply-confirmed", "acknowledged"].includes(receiptState)
                ? "reply-confirmed"
                : "reply-pending"
              : "execution",
          );
          expect(pollDispatchPolicy(history, f.at)).toBe("receipt");
          expect(
            fixRecoveryPolicy(
              {
                phase: compositePhase(history, { status: "claimed", dispatched_at: f.at }),
                fixPublication: true,
              },
              f.at,
            ),
          ).toBe("attempt");
          await addCommandEyes(opts, "123", () => true);
          const canAdd = !["reply-confirmed", "acknowledged", "stuck"].includes(receiptState);
          expect(!!f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toBe(canAdd);
          expect(f.effects.includes("eyes")).toBe(canAdd);
          if (receiptState === "claimed") {
            expect(f.state.releaseUndispatchedPrCommand({ ...claim, claim_token: "wrong" })).toBe(false);
            expect(f.state.releaseUndispatchedPrCommand(claim)).toBe(true);
            expect(f.state.claimPrCommand(claim)).toBe(true);
            expect(
              f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at }),
            ).toBe(true);
            expect(await removeCommandEyes(opts, "123", () => true)).toBe(false);
            expect(f.effects).not.toContain("delete");
          }
          if (["completed", "refused", "failed", "reply-confirmed"].includes(receiptState)) {
            expect(f.state.listCommandMaintenancePrs({ at: f.at, staleBefore: f.at })).toContainEqual({
              repo: "o/r",
              pr: 1,
            });
            await deliverCommand(opts, "123");
            expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
          }
        } else if (["cancelled", "untrusted", "expired"].includes(status)) {
          // The S exception must survive when no C supersedes W.
          f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
          f.state.recordPrCommandReactionAdded({ ...f.key, content: "eyes", reaction_id: "4" });
          expect(f.state.listCommandEyesWork(f.at)).toContainEqual(f.key);
          await recoverCommandEyes(opts, () => true);
          expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
          expect(f.state.getPrCommand(f.key)).toBeNull();
        }
        expect(f.state.getWebhookDelivery("d")).toEqual(history);
      } finally {
        f.state.close();
      }
    });
  }
}

for (const status of WEBHOOK_NONTERMINAL_STATUSES) {
  for (const receiptState of receiptStates.filter((s) => s !== "absent")) {
    test(`live unbound readers: ${status} x ${receiptState}`, async () => {
      const f = await serviceFixture();
      setSystemTime(new Date(f.at));
      const raw = (f.state as unknown as { db: Database }).db;
      const claim = {
        ...f.key,
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "poll-claim",
      };
      const opts = {
        post: true,
        state: f.state,
        vcs: f.provider,
        ref: f.pr,
        expectedBotLogin: "revu[bot]",
        now: f.clock.now,
      };
      try {
        expect(f.state.claimPrCommand(claim)).toBe(true);
        const terminal = !["pending", "claimed"].includes(receiptState);
        if (terminal)
          expect(
            f.state.finishPrCommand({
              ...claim,
              status:
                receiptState === "refused" ? "refused" : receiptState === "failed" ? "failed" : "completed",
              reply: "Done",
            }),
          ).toBe(true);
        if (receiptState === "pending")
          raw.run("UPDATE pr_commands SET status = 'pending', claim_token = NULL");
        if (["reply-confirmed", "acknowledged"].includes(receiptState))
          raw.run("UPDATE pr_commands SET reply_posted_at = ?", [f.at]);
        if (receiptState === "acknowledged") raw.run("UPDATE pr_commands SET acked_at = ?", [f.at]);
        if (receiptState === "stuck") raw.run("UPDATE pr_commands SET stuck_at = ?", [f.at]);
        f.enqueue();
        raw.run(
          "UPDATE webhook_deliveries SET status = ?, retry_phase = 'execution', acknowledged_at = ?, spend_blocked_by = '100', spend_blocked_committed = 1",
          [status, f.at],
        );
        const late = f.state.getWebhookDelivery("d");
        expect(participatingWebhook(late, f.state.getPrCommand(f.key))).toBeNull();
        expect(f.state.commandSpendBlocker(f.key)).toBeNull();
        expect(f.state.firstWebhookSpend(f.key)?.comment_id ?? null).toBe(
          receiptState === "claimed" ? "123" : null,
        );
        expect(compositePhase(late, f.state.getPrCommand(f.key))).toBe(
          terminal
            ? ["reply-confirmed", "acknowledged"].includes(receiptState)
              ? "reply-confirmed"
              : "reply-pending"
            : "execution",
        );
        // Raw live W still gates first dispatch, independent of participation in C effects.
        expect(pollDispatchPolicy(late, f.at)).toBe(
          ["queued", "deferred"].includes(status) ? "dispatch" : "release",
        );
        await addCommandEyes(opts, "123", () => true);
        expect(f.effects.includes("eyes")).toBe(
          !["reply-confirmed", "acknowledged", "stuck"].includes(receiptState),
        );
        if (["completed", "refused", "failed", "reply-confirmed"].includes(receiptState)) {
          expect(f.state.listCommandMaintenancePrs({ at: f.at, staleBefore: f.at })).toContainEqual({
            repo: "o/r",
            pr: 1,
          });
          await deliverCommand(opts, "123");
          expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
        }
        expect(f.state.getWebhookDelivery("d")).toEqual(late);
      } finally {
        f.state.close();
      }
    });
  }
}

test("late unbound webhook cannot downgrade poll fix publication recovery", async () => {
  const f = await serviceFixture();
  setSystemTime(new Date(f.at));
  const claim = {
    ...f.key,
    command: "fix",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "poll-claim",
  };
  const branch = "revu/fix/1/poll";
  const commit = "d".repeat(40);
  let publications = 0;
  f.provider.createRef = async (_repo, actualBranch, actualCommit) => {
    expect(actualBranch).toBe(branch);
    expect(actualCommit).toBe(commit);
    publications++;
    return { status: "created", sha: commit };
  };
  const opts = {
    post: true,
    state: f.state,
    vcs: f.provider,
    ref: f.pr,
    expectedBotLogin: "revu[bot]",
    now: f.clock.now,
    acquireReviewLease: () => {
      throw new Error("must not execute twice");
    },
    review: async () => {
      throw new Error("must not execute twice");
    },
  };
  try {
    expect(f.state.claimPrCommand(claim)).toBe(true);
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at })).toBe(
      true,
    );
    expect(f.state.recordPrCommandFixPublication({ ...claim, fix_branch: branch, fix_commit: commit })).toBe(
      true,
    );
    // Crash before createRef; poll's claim becomes stale before the delayed W arrives.
    await f.clock.advance(11 * 60_000);
    setSystemTime(new Date(f.clock.now()));
    f.enqueue();
    const late = f.state.getWebhookDelivery("d");
    expect(late?.status).toBe("pending_ack");
    expect(participatingWebhook(late, f.state.getPrCommand(f.key))).toBeNull();
    expect(compositePhase(late, f.state.getPrCommand(f.key))).toBe("dispatched");
    expect(f.state.releaseUndispatchedPrCommand(claim)).toBe(false);
    expect(
      f.state.markPrCommandDispatched({
        prepared_head: "a".repeat(40),
        ...claim,
        now: new Date(f.clock.now()).toISOString(),
      }),
    ).toBe(true);
    expect(
      f.state.markPrCommandDispatched({
        prepared_head: "a".repeat(40),
        ...claim,
        claim_token: "wrong",
        now: f.at,
      }),
    ).toBe(false);
    expect(
      f.state.listCommandMaintenancePrs({
        at: new Date(f.clock.now()).toISOString(),
        staleBefore: new Date(f.clock.now() - 10 * 60_000).toISOString(),
      }),
    ).toContainEqual({ repo: "o/r", pr: 1 });
    await recoverCommandDelivery(opts);
    expect(publications).toBe(1);
    expect(f.state.getPrCommand(f.key)).toMatchObject({
      status: "completed",
      fix_branch: branch,
      fix_commit: commit,
      dispatched_at: f.at,
    });
    expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
    expect(f.state.getWebhookDelivery("d")).toEqual(late);
    const w = f.state.claimWebhookDelivery({
      delivery_id: "d",
      lane: "ack",
      owner: "worker",
      now: new Date(f.clock.now()).toISOString(),
    });
    if (!w) throw new Error("missing late acknowledgement claim");
    await acknowledgeWebhook({ ...opts, maxCommandAgeHours: 24 }, w, {
      owner: "worker",
      owns: () => true,
      signal: new AbortController().signal,
    });
    expect(f.state.getWebhookDelivery("d")?.status).toBe("superseded");
    await recoverCommandDelivery(opts);
    const result = await processPrCommand(opts, { ...f.comment, body: "@revu fix" });
    expect(result.reviewRan).toBe(false);
    expect(publications).toBe(1);
    expect(f.effects).not.toContain("run");
  } finally {
    f.state.close();
  }
});

for (const historyStatus of WEBHOOK_FINISHED_STATUSES) {
  test(`live delivery is not hidden by older ${historyStatus} history`, async () => {
    const f = await serviceFixture();
    const raw = (f.state as unknown as { db: Database }).db;
    try {
      f.enqueue("a-history");
      raw.run(
        "UPDATE webhook_deliveries SET status = ?, retry_phase = 'cleanup', spend_blocked_by = '100', spend_blocked_committed = 1",
        [historyStatus],
      );
      f.enqueue("z-live");
      expect(f.state.getCommandWebhook(f.key)?.delivery_id).toBe("z-live");
      expect(
        f.state.claimPrCommand({
          ...f.key,
          command: "review",
          actor: "owner",
          target_head: f.pr.head_sha,
          body_digest: "c".repeat(64),
          created_at: f.at,
          claim_token: "poll",
        }),
      ).toBe(false);
      expect(f.state.commandSpendBlocker(f.key)).toBeNull();
    } finally {
      f.state.close();
    }
  });
}

test("permission-exhausted webhook blocker cannot refuse an independently authorized poll review", async () => {
  const f = await serviceFixture();
  setSystemTime(new Date(f.at));
  const winner = {
    ...f.key,
    comment_id: "100",
    command: "review",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "winner",
  };
  try {
    expect(f.state.claimPrCommand(winner)).toBe(true);
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...winner, now: f.at })).toBe(
      true,
    );
    f.enqueue();
    f.comment.author_association = "NONE";
    f.provider.collaboratorPermission = async () => {
      throw new Error("lookup unavailable");
    };
    for (const wait of [0, 30_000, 120_000, 600_000]) {
      await f.clock.advance(wait);
      setSystemTime(new Date(f.clock.now()));
      const d = f.state.claimWebhookDelivery({
        delivery_id: "d",
        lane: "ack",
        owner: "worker",
        now: new Date(f.clock.now()).toISOString(),
      });
      if (!d) throw new Error("missing ack claim");
      expect(d.spend_blocked_by).toBe("100");
      await acknowledgeWebhook(
        {
          state: f.state,
          vcs: f.provider,
          expectedBotLogin: "revu[bot]",
          maxCommandAgeHours: 24,
          now: f.clock.now,
        },
        d,
        { owner: "worker", owns: () => true, signal: new AbortController().signal },
      );
    }
    expect(f.state.getWebhookDelivery("d")?.status).toBe("untrusted");
    expect(f.state.finishPrCommand({ ...winner, status: "completed", reply: "Winner done" })).toBe(true);
    f.provider.collaboratorPermission = async () => "write";
    let reviews = 0;
    const history = f.state.getWebhookDelivery("d");
    const result = await processPrCommand(
      {
        post: true,
        state: f.state,
        vcs: f.provider,
        ref: f.pr,
        expectedBotLogin: "revu[bot]",
        now: f.clock.now,
        acquireReviewLease: () => true,
        onClaim: (claim_token, comment_id) => {
          expect(
            f.state.markPrCommandDispatched({
              prepared_head: "a".repeat(40),
              ...f.key,
              comment_id,
              claim_token,
              now: new Date(f.clock.now()).toISOString(),
            }),
          ).toBe(true);
        },
        review: async () => {
          reviews++;
          return { posted: true };
        },
      },
      f.comment,
    );
    expect(reviews).toBe(1);
    expect(result.reviewRan).toBe(true);
    expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
    expect(f.state.getPrCommand(f.key)?.spend_blocked_by).toBeNull();
    expect(f.state.getWebhookDelivery("d")).toEqual(history);
  } finally {
    f.state.close();
  }
});

for (const status of WEBHOOK_FINISHED_STATUSES) {
  for (const receiptState of ["pending", "claimed", "completed", "refused", "failed"] as const) {
    test(`eyes intent and recovery ignore ${status} history with ${receiptState} C`, async () => {
      const f = await serviceFixture();
      setSystemTime(new Date(f.at));
      const raw = (f.state as unknown as { db: Database }).db;
      try {
        f.enqueue();
        raw.run("UPDATE webhook_deliveries SET status = ?, worker_owner = NULL", [status]);
        const claim = {
          ...f.key,
          command: "review",
          actor: "owner",
          target_head: f.pr.head_sha,
          body_digest: "c".repeat(64),
          created_at: f.at,
          claim_token: "poll",
        };
        expect(f.state.claimPrCommand(claim)).toBe(true);
        if (receiptState === "pending")
          raw.run("UPDATE pr_commands SET status = 'pending', claim_token = NULL");
        else if (receiptState !== "claimed")
          expect(f.state.finishPrCommand({ ...claim, status: receiptState, reply: "Done" })).toBe(true);
        const opts = {
          post: true,
          state: f.state,
          vcs: f.provider,
          ref: f.pr,
          expectedBotLogin: "revu[bot]",
          now: f.clock.now,
        };
        const post = f.provider.addIssueCommentReaction;
        if (!post) throw new Error("missing fake reaction post");
        f.provider.addIssueCommentReaction = async () => {
          throw Object.assign(new Error("busy"), { status: 429 });
        };
        await addCommandEyes(opts, "123", () => true);
        expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.intent_at).toBeTruthy();
        expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-add" })?.attempts).toBe(1);
        f.provider.addIssueCommentReaction = post;
        await f.clock.advance(60_000);
        setSystemTime(new Date(f.clock.now()));
        if (["claimed", "pending"].includes(receiptState)) {
          expect(f.state.listCommandEyesWork(new Date(f.clock.now()).toISOString())).toContainEqual(f.key);
          const worker = startWebhookService({ ...f, owner: "worker", mode: "ack-only", now: f.clock.now });
          try {
            await f.clock.advance(60_000);
          } finally {
            await worker.stop();
          }
        } else {
          await deliverCommand(opts, "123");
        }
        expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.added_at).toBeTruthy();
        expect(f.effects).toContain("eyes");
      } finally {
        f.state.close();
      }
    });
  }
}
