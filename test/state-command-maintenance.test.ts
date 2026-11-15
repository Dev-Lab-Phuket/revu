import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb } from "../src/state/db.ts";

afterEach(() => setSystemTime());

for (const command of ["review", "ultrareview"]) {
  test(`${command} local acknowledgement discovery requires settled cleanup and preserves recovery guards`, async () => {
    setSystemTime(new Date("2026-10-29T12:00:00.000Z"));
    const state = await StateDb.open(":memory:");
    const raw = (state as unknown as { db: Database }).db;
    const at = new Date().toISOString();
    const staleBefore = new Date(Date.now() - 600_000).toISOString();
    const key = { repo: "o/r", pr: 1, comment_id: "42" };
    const discovered = () => ({
      pending: state.listPendingPrCommands(key.repo, key.pr, at).length,
      prs: state.listCommandMaintenancePrs({ at, staleBefore }),
    });
    const expectReady = (ready: boolean) =>
      expect(discovered()).toEqual({
        pending: ready ? 1 : 0,
        prs: ready ? [{ repo: key.repo, pr: key.pr }] : [],
      });
    try {
      expect(
        state.claimPrCommand({
          ...key,
          command,
          actor: "owner",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: at,
          claim_token: "claim",
        }),
      ).toBe(true);
      expect(
        state.finishPrCommand({ ...key, claim_token: "claim", status: "completed", reply_kind: "review" }),
      ).toBe(true);
      state.markPrCommandReplyPosted({ ...key, reply_kind: "review" });
      state.recordPrCommandReactionIntent({ ...key, content: "+1" });
      state.recordPrCommandReactionRemoved({ ...key, content: "+1" });
      // No eyes row is complete only when there is no unresolved POST evidence.
      const effect = { ...key, owner: "effects", at };
      expect(state.acquireCommandEffects(effect)).toBe(true);
      const attempt = state.beginEyesAttempt(effect);
      expectReady(false);
      state.settleEyesAttempt({ id: attempt, at, outcome: "no-write" });
      expectReady(true);
      state.recordPrCommandReactionIntent({ ...key, content: "eyes" });
      expect(state.prepareCommandEffect({ ...effect, effect: "eyes-delete" })).toBe(true);
      state.failCommandEffect({ ...effect, effect: "eyes-delete", error: "backoff" });
      expectReady(false); // A completed +1 cannot bypass unfinished eyes backoff.
      state.recordPrCommandReactionRemoved({ ...key, content: "eyes" });
      expectReady(true); // Completed effects' retry clocks do not delay local persistence.
      state.releaseCommandEffects(effect);
      const removed = state.listPrCommandReactions(key);
      state.recordPrCommandDeliveryError({
        ...key,
        error: "old receipt clock",
        next_delivery_at: "2099-01-01T00:00:00.000Z",
      });
      expectReady(true);
      expect(state.acquirePrCommandDelivery({ ...key, owner: "live", staleBefore })).toBe(true);
      expectReady(false);
      expect(state.retryPrCommandDelivery(key)).toBe(false);
      state.releasePrCommandDelivery({ ...key, owner: "live" });
      state.recordPrCommandDeliveryError({ ...key, error: "operator repair", stuck: true });
      expectReady(false);
      expect(state.retryPrCommandDelivery(key)).toBe(true);
      expectReady(true);
      raw.run("UPDATE pr_commands SET retirement_reason='unconfigured'");
      expectReady(false);
      expect(state.retryPrCommandDelivery(key)).toBe(true);
      expectReady(false); // Retry never revives withdrawn receipts.
      raw.run("UPDATE pr_commands SET retirement_reason=NULL");
      state.markPrCommandAcked(key);
      expectReady(false);
      expect(state.listPrCommandReactions(key)).toEqual(removed);
    } finally {
      state.close();
    }
  });
}

test("cleaned acknowledgement recovery applies the 100-eligible limit after stuck and not-due rows", async () => {
  setSystemTime(new Date("2026-10-29T12:00:00.000Z"));
  const state = await StateDb.open(":memory:");
  const at = new Date().toISOString();
  const staleBefore = new Date(Date.now() - 600_000).toISOString();
  try {
    for (let i = 0; i < 301; i++) {
      const key = { repo: "o/r", pr: 1, comment_id: String(1000 + i) };
      expect(
        state.claimPrCommand({
          ...key,
          command: "review",
          actor: "owner",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: at,
          claim_token: "claim",
        }),
      ).toBe(true);
      expect(
        state.finishPrCommand({ ...key, claim_token: "claim", status: "completed", reply_kind: "review" }),
      ).toBe(true);
      state.markPrCommandReplyPosted({ ...key, reply_kind: "review" });
      if (i < 200) {
        state.recordPrCommandDeliveryError({ ...key, error: "waiting", ...(i < 100 ? { stuck: true } : {}) });
        // Unfinished cleanup retains its independent backoff, not the receipt clock.
        const lease = { ...key, owner: "effects", at };
        expect(state.acquireCommandEffects(lease)).toBe(true);
        expect(state.prepareCommandEffect({ ...lease, effect: "review-success-delete" })).toBe(true);
        state.failCommandEffect({ ...lease, effect: "review-success-delete", error: "waiting" });
        state.releaseCommandEffects(lease);
      } else {
        state.recordPrCommandReactionIntent({ ...key, content: "+1" });
        state.recordPrCommandReactionRemoved({ ...key, content: "+1" });
      }
    }
    const pending = state.listPendingPrCommands("o/r", 1, at) as { comment_id: string }[];
    expect(pending.map((r) => r.comment_id)).toEqual(Array.from({ length: 100 }, (_, i) => String(1200 + i)));
    expect(state.listCommandMaintenancePrs({ at, staleBefore })).toEqual([{ repo: "o/r", pr: 1 }]);
    for (const row of pending) state.markPrCommandAcked({ repo: "o/r", pr: 1, comment_id: row.comment_id });
    expect(state.listPendingPrCommands("o/r", 1, at)).toMatchObject([{ comment_id: "1300" }]);
    state.markPrCommandAcked({ repo: "o/r", pr: 1, comment_id: "1300" });
    expect(state.listPendingPrCommands("o/r", 1, at)).toEqual([]);
    expect(state.listCommandMaintenancePrs({ at, staleBefore })).toEqual([]);
  } finally {
    state.close();
  }
});

test("maintenance PR discovery selects only stale claims or due unfinished delivery", async () => {
  setSystemTime(new Date("2026-10-29T12:00:00.000Z"));
  const dir = await mkdtemp(join(tmpdir(), "revu-command-maintenance-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  const raw = new Database(path);
  const at = "2026-10-29T12:00:00.000Z";
  const staleBefore = "2026-10-29T11:50:00.000Z";
  const claim = (pr: number, comment_id = "42") => {
    const key = { repo: "o/r", pr, comment_id };
    expect(
      state.claimPrCommand({
        ...key,
        command: "ignore",
        actor: "owner",
        target_head: "a".repeat(40),
        body_digest: "b".repeat(64),
        created_at: at,
        claim_token: "poll-claim",
      }),
    ).toBe(true);
    return key;
  };
  const terminal = (pr: number, status: "completed" | "failed" | "refused" = "completed") => {
    const key = claim(pr);
    expect(state.finishPrCommand({ ...key, claim_token: "poll-claim", status, reply: "Reply" })).toBe(true);
    return key;
  };
  try {
    // Exact cutoff is not stale; timestamps without fractional seconds still compare by time.
    claim(1);
    raw.run("UPDATE pr_commands SET claimed_at = ? WHERE pr = 1", ["2026-10-29T11:49:59Z"]);
    claim(2);
    raw.run("UPDATE pr_commands SET claimed_at = ? WHERE pr = 2", [staleBefore]);
    claim(3);
    raw.run("UPDATE pr_commands SET claimed_at = NULL WHERE pr = 3");
    claim(4);
    raw.run("UPDATE pr_commands SET claimed_at = ? WHERE pr = 4", [at]);

    const due = terminal(5);
    state.recordPrCommandDeliveryError({ ...due, error: "retry", next_delivery_at: "2026-10-29T12:00:00Z" });
    const future = terminal(6);
    state.recordPrCommandDeliveryError({
      ...future,
      error: "retry",
      next_delivery_at: "2026-10-29T12:01:00Z",
    });
    const stuck = terminal(7);
    state.recordPrCommandDeliveryError({ ...stuck, error: "permission denied", stuck: true });
    const settled = terminal(8);
    state.markPrCommandReplyPosted(settled);
    const ackKey = settled;
    state.markPrCommandReplyPosted({ ...ackKey, reply_kind: "review" });
    const ackReaction = {
      ...ackKey,
      content: state.getPrCommand(ackKey)?.status === "completed" ? ("+1" as const) : ("confused" as const),
    };
    state.recordPrCommandReactionIntent(ackReaction);
    state.recordPrCommandReactionAdded(ackReaction);
    state.markPrCommandAcked(ackKey);
    const cleanup = terminal(9, "failed");
    state.markPrCommandReplyPosted(cleanup);
    state.recordPrCommandReactionIntent({ ...cleanup, content: "eyes" });
    state.recordPrCommandReactionAdded({ ...cleanup, content: "eyes", reaction_id: "99" });
    const review = terminal(10, "refused");
    raw.run("UPDATE pr_commands SET reply = NULL, reply_kind = 'review' WHERE pr = 10");
    // Historical acknowledged review without confirmed publication remains discoverable.
    raw.run("UPDATE pr_commands SET acked_at = ? WHERE pr = 10", [at]);

    const leased = terminal(11);
    expect(state.acquirePrCommandDelivery({ ...leased, owner: "live", staleBefore })).toBe(true);
    raw.run("UPDATE pr_commands SET delivery_claimed_at = ? WHERE pr = 11", [at]);
    const abandoned = terminal(12);
    expect(state.acquirePrCommandDelivery({ ...abandoned, owner: "dead", staleBefore })).toBe(true);
    raw.run("UPDATE pr_commands SET delivery_claimed_at = ? WHERE pr = 12", ["2026-10-29T11:49:59Z"]);
    // Multiple actionable receipts on the same PR require only one metadata fetch.
    const duplicate = claim(5, "43");
    state.finishPrCommand({ ...duplicate, claim_token: "poll-claim", status: "completed", reply: "Reply" });

    expect(state.listCommandMaintenancePrs({ at, staleBefore })).toEqual(
      [1, 3, 5, 9, 10, 12].map((pr) => ({ repo: "o/r", pr })),
    );
    expect(state.retryPrCommandDelivery(stuck)).toBe(true);
    expect(state.listCommandMaintenancePrs({ at, staleBefore })).toContainEqual({ repo: "o/r", pr: 7 });
    expect(state.listCommandMaintenancePrs({ at: "2026-10-29T12:01:00.000Z", staleBefore })).toContainEqual({
      repo: "o/r",
      pr: 6,
    });
    expect(() => state.listCommandMaintenancePrs({ at: "invalid", staleBefore })).toThrow(
      "invalid command cursor",
    );
    expect(() => state.listCommandMaintenancePrs({ at, staleBefore: "invalid" })).toThrow(
      "invalid command cursor",
    );
  } finally {
    raw.close();
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});
