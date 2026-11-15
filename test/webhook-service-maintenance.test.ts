import type { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { processPrCommands } from "../src/feedback/command-executor.ts";
import { removeCommandEyes } from "../src/feedback/command-reactions.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

test("shared maintenance reaches legacy review cleanup behind 100 stuck and 100 not-due receipts", async () => {
  const f = await serviceFixture();
  const raw = (f.state as unknown as { db: Database }).db;
  const seed = (id: string, command: "review" | "ignore") => {
    const key = { ...f.key, comment_id: id };
    expect(
      f.state.claimPrCommand({
        ...key,
        command,
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: "2000-01-01T00:00:00.000Z",
        claim_token: `claim-${id}`,
      }),
    ).toBe(true);
    expect(
      f.state.finishPrCommand({ ...key, claim_token: `claim-${id}`, status: "completed", reply: "Done" }),
    ).toBe(true);
    return key;
  };
  for (let i = 1; i <= 200; i++) {
    const key = seed(String(i), "ignore");
    f.state.recordPrCommandDeliveryError({
      ...key,
      error: "waiting",
      ...(i <= 100
        ? { stuck: true }
        : { next_delivery_at: new Date(f.clock.now() + 3_600_000).toISOString() }),
    });
  }
  const legacy = seed("999", "review");
  f.state.markPrCommandReplyPosted(legacy);
  f.state.recordPrCommandReactionIntent({ ...legacy, content: "+1" });
  f.state.recordPrCommandReactionAdded({ ...legacy, content: "+1", reaction_id: "old-ack" });
  // Exact historical pre-upgrade state: published/acked and no cleanup effect.
  raw.run(
    "UPDATE pr_commands SET acked_at=?, delivery_started_at='2000-01-01T00:00:00.000Z' WHERE comment_id='999'",
    [f.at],
  );
  const reads = spyOn(f.provider, "prInfo").mockRejectedValue(new Error("must not read PR"));
  let present = true;
  f.provider.listIssueCommentReactions = async (_ref, id, { content }) =>
    id === "999" && content === "+1" && present ? [{ id: "old-ack", user: { login: "revu[bot]" } }] : [];
  f.provider.deleteIssueCommentReaction = async (_ref, id, reaction) => {
    expect(id).toBe("999");
    expect(reaction).toBe("old-ack");
    present = false;
    f.effects.push("delete:old-ack");
    return "deleted";
  };
  const worker = startWebhookService({ ...f, owner: "worker", mode: "execute", now: f.clock.now });
  try {
    await f.clock.advance(60_000);
    expect(f.state.getPrCommandReaction({ ...legacy, content: "+1" })?.removed_at).toBeTruthy();
    expect(f.effects).toEqual(["delete:old-ack"]);
    await f.clock.advance(120_000);
    expect(f.effects).toEqual(["delete:old-ack"]);
    expect(reads).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
    reads.mockRestore();
    f.state.close();
  }
});

for (const attemptedReply of [false, true]) {
  test(`terminal eyes retry is discovered independently of a future ${attemptedReply ? "attempted" : "unattempted"} reply`, async () => {
    const f = await serviceFixture();
    const effectLease = { ...f.key, owner: "eyes-owner" };
    const reads = spyOn(f.provider, "prInfo").mockRejectedValue(new Error("PR metadata unavailable"));
    let worker: ReturnType<typeof startWebhookService> | undefined;
    try {
      expect(
        f.state.claimPrCommand({
          ...f.key,
          command: "review",
          actor: "owner",
          target_head: f.pr.head_sha,
          body_digest: "c".repeat(64),
          created_at: f.at,
          claim_token: "claim",
        }),
      ).toBe(true);
      f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
      expect(f.state.acquireCommandEffects({ ...effectLease, at: f.at })).toBe(true);
      expect(f.state.prepareCommandEffect({ ...effectLease, effect: "eyes-add", at: f.at })).toBe(true);
      f.state.failCommandEffect({
        ...effectLease,
        effect: "eyes-add",
        at: f.at,
        error: "temporary listing failure",
      });
      f.state.releaseCommandEffects(effectLease);
      expect(
        f.state.finishPrCommand({ ...f.key, claim_token: "claim", status: "completed", reply: "Done" }),
      ).toBe(true);
      if (attemptedReply) f.state.recordPrCommandReplyAttempt(f.key);
      const replyDue = new Date(f.clock.now() + 3_600_000).toISOString();
      f.state.recordPrCommandDeliveryError({ ...f.key, error: "reply deferred", next_delivery_at: replyDue });
      const discovery = () =>
        f.state.listCommandMaintenancePrs({
          at: new Date(f.clock.now()).toISOString(),
          staleBefore: new Date(f.clock.now() - 600_000).toISOString(),
        });
      expect(discovery()).toEqual([]);
      worker = startWebhookService({ ...f, owner: "worker", mode: "execute", now: f.clock.now });
      await f.clock.advance(59_999);
      expect(f.effects).toEqual([]);
      await f.clock.advance(1);
      expect(f.effects).toEqual(["eyes"]);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.added_at).toBeTruthy();
      expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeNull();
      expect(f.state.getPrCommand(f.key)?.next_delivery_at).toBe(replyDue);
      expect(discovery()).toEqual([]);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      await worker?.stop();
      reads.mockRestore();
      f.state.close();
    }
  });
}

for (const first of ["+1", "eyes"] as const) {
  for (const dispatch of ["poll", "webhook"] as const) {
    test(`${dispatch} discovers independently due review cleanup with ${first} retry backed off`, async () => {
      const f = await serviceFixture();
      const start = f.clock.now();
      const second = first === "+1" ? "eyes" : "+1";
      const effect = (content: "+1" | "eyes") => (content === "+1" ? "review-success-delete" : "eyes-delete");
      const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
      const opts = {
        post: true,
        state: f.state,
        ref: f.pr,
        vcs: f.provider,
        expectedBotLogin: "revu[bot]",
        now: f.clock.now,
        acquireReviewLease: () => {
          throw new Error("Cleanup cannot acquire a review lease");
        },
        review: async () => {
          throw new Error("Cleanup cannot replay review");
        },
      };
      const discovery = () => {
        const time = new Date(f.clock.now()).toISOString();
        return {
          receipts: f.state.listPendingPrCommands(f.key.repo, f.key.pr, time),
          prs: f.state.listCommandMaintenancePrs({
            at: time,
            staleBefore: new Date(f.clock.now() - 600_000).toISOString(),
          }),
        };
      };
      const expectDiscovered = (due: boolean) => {
        const found = discovery();
        expect(found.receipts).toHaveLength(due ? 1 : 0);
        expect(found.prs).toEqual(due ? [{ repo: f.key.repo, pr: f.key.pr }] : []);
      };
      const remaining = new Set<"+1" | "eyes">(["+1", "eyes"]);
      const attempts = { "+1": 0, eyes: 0 };
      const seed = (content: "+1" | "eyes") => {
        f.state.recordPrCommandReactionIntent({ ...f.key, content });
        f.state.recordPrCommandReactionAdded({ ...f.key, content, reaction_id: content });
      };
      f.provider.listIssueCommentReactions = async (_ref, _id, { content }) =>
        remaining.has(content as "+1" | "eyes") ? [{ id: content, user: { login: "revu[bot]" } }] : [];
      f.provider.deleteIssueCommentReaction = async (_ref, _id, id) => {
        if (id !== "+1" && id !== "eyes") throw new Error("Unexpected reaction");
        f.effects.push(`delete:${id}`);
        if (++attempts[id] <= (id === first ? 2 : 1)) throw new Error("DELETE timeout");
        remaining.delete(id);
        return "deleted";
      };
      const reads = spyOn(f.provider, "prInfo").mockRejectedValue(new Error("No live PR reads"));
      let worker: ReturnType<typeof startWebhookService> | undefined;
      try {
        expect(
          f.state.claimPrCommand({
            ...f.key,
            command: "review",
            actor: "owner",
            target_head: f.pr.head_sha,
            body_digest: "c".repeat(64),
            created_at: f.at,
            claim_token: "cleanup",
          }),
        ).toBe(true);
        expect(
          f.state.finishPrCommand({
            ...f.key,
            claim_token: "cleanup",
            status: "completed",
            reply: "Published",
          }),
        ).toBe(true);
        f.state.markPrCommandReplyPosted(f.key);
        seed(first);
        if (first === "eyes") await removeCommandEyes(opts, f.key.comment_id, () => true);
        else await deliverCommand(opts, f.key.comment_id);
        expect(f.state.getCommandEffect({ ...f.key, effect: effect(first) })?.next_at).toBe(at(60));
        await f.clock.advance(2000);
        seed(second);
        await deliverCommand(opts, f.key.comment_id);
        expect(f.state.getCommandEffect({ ...f.key, effect: effect(second) })?.next_at).toBe(at(62));
        expectDiscovered(false);
        if (dispatch === "webhook")
          worker = startWebhookService({ ...f, owner: "worker", mode: "execute", now: f.clock.now });
        await f.clock.advance(58_000);
        expectDiscovered(true);
        await processPrCommands(opts);
        expect(attempts[first]).toBe(2);
        expect(attempts[second]).toBe(1);
        expect(f.state.getCommandEffect({ ...f.key, effect: effect(first) })?.next_at).toBe(at(360));
        expectDiscovered(false);
        await f.clock.advance(1999);
        expectDiscovered(false);
        await f.clock.advance(1);
        if (dispatch === "poll") {
          expectDiscovered(true);
          expect(f.state.getPrCommand(f.key)?.next_delivery_at).toBe(at(62));
          await processPrCommands(opts);
        }
        expect(attempts[second]).toBe(2);
        expect(attempts[first]).toBe(2);
        expect(f.state.getPrCommandReaction({ ...f.key, content: second })?.removed_at).toBeTruthy();
        expect(f.state.getPrCommand(f.key)?.next_delivery_at).toBe(at(360));
        expectDiscovered(false); // Removed effect cannot make its future counterpart eligible.
        expect(f.effects).toEqual([
          `delete:${first}`,
          `delete:${second}`,
          `delete:${first}`,
          `delete:${second}`,
        ]);
        await worker?.stop();
        worker = undefined;
        await f.clock.advance(298_000);
        expectDiscovered(true);
        await processPrCommands(opts);
        expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
        expectDiscovered(false);
        expect(reads).not.toHaveBeenCalled();
        expect(f.effects).not.toContain("run");
        expect(f.effects).not.toContain("reply");
        expect(f.effects).not.toContain("+1");
      } finally {
        await worker?.stop();
        reads.mockRestore();
        f.state.close();
      }
    });
  }
}

test("maintenance skips settled history and discovers due poll-created delivery", async () => {
  const f = await serviceFixture();
  const claim = (pr: number) => {
    const key = { ...f.key, pr };
    expect(
      f.state.claimPrCommand({
        ...key,
        command: "ignore",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "poll-claim",
      }),
    ).toBe(true);
    expect(
      f.state.finishPrCommand({
        ...key,
        claim_token: "poll-claim",
        status: "completed",
        reply: "Ignored",
      }),
    ).toBe(true);
    return key;
  };
  for (let pr = 1; pr <= 100; pr++) {
    const key = claim(pr);
    f.state.markPrCommandReplyPosted(key);
    f.state.recordPrCommandReactionIntent({ ...key, content: "+1" });
    f.state.recordPrCommandReactionAdded({ ...key, content: "+1" });
    f.state.markPrCommandAcked(key);
  }
  const reads = spyOn(f.provider, "prInfo").mockImplementation(async (ref) => ({
    ...f.pr,
    number: ref.number,
  }));
  const worker = startWebhookService({
    ...f,
    owner: "worker",
    mode: "ack-only",
    now: () => f.clock.now(),
  });
  try {
    await f.clock.advance(120_000);
    expect(reads).toHaveBeenCalledTimes(0);
    expect(f.effects).toEqual([]);

    // This receipt has no webhook delivery and must still be discovered.
    const pending = claim(101);
    f.state.recordPrCommandDeliveryError({
      ...pending,
      error: "temporary outage",
      next_delivery_at: new Date(f.clock.now() + 120_000).toISOString(),
    });
    await f.clock.advance(60_000);
    expect(reads).toHaveBeenCalledTimes(0);
    await f.clock.advance(60_000);
    expect(reads).toHaveBeenCalledTimes(0);
    expect(f.state.getPrCommand(pending)?.acked_at).toBeTruthy();
    expect(f.effects).toEqual(["reply", "+1"]);
    await f.clock.advance(120_000);
    expect(reads).toHaveBeenCalledTimes(0);
  } finally {
    await worker.stop();
    reads.mockRestore();
    f.state.close();
  }
});
