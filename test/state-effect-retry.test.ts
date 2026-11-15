import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { StateDb } from "../src/state/db.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";
import { EFFECT_RETRY_TABLE, retryDelay } from "../src/webhook/lifecycle.ts";

const key = { repo: "o/r", pr: 7, comment_id: "42" };
const start = Date.parse("2026-10-31T00:00:00.000Z");
beforeEach(() => setSystemTime(start));
afterEach(() => setSystemTime());
const iso = (ms: number) => new Date(ms).toISOString();
async function terminal(state: StateDb) {
  state.claimPrCommand({
    ...key,
    command: "review",
    actor: "owner",
    target_head: "a".repeat(40),
    body_digest: "b".repeat(64),
    created_at: iso(start),
    claim_token: "claim",
  });
  state.finishPrCommand({ ...key, claim_token: "claim", status: "completed", reply: "Completed" });
}

test("reply attempt atomically persists backoff and rejects stale owner or early retry", async () => {
  const state = await StateDb.open(":memory:");
  try {
    await terminal(state);
    expect(
      state.acquirePrCommandDelivery({ ...key, owner: "owner", staleBefore: iso(start - 600_000) }),
    ).toBe(true);
    expect(() => state.recordPrCommandReplyAttempt({ ...key, owner: "stale", at: iso(start) })).toThrow(
      "recordPrCommandReplyAttempt persistence rejected; reread ownership and retry",
    );
    expect(state.getPrCommand(key)?.delivery_attempts).toBe(0);
    let at = start;
    for (let attempt = 1; attempt <= 4; attempt++) {
      state.recordPrCommandReplyAttempt({ ...key, owner: "owner", at: iso(at) });
      const saved = state.getPrCommand(key);
      const due = iso(at + retryDelay("D", attempt));
      expect(saved).toMatchObject({
        delivery_attempts: attempt,
        reply_attempted_at: iso(at),
        next_delivery_at: due,
      });
      expect(() => state.recordPrCommandReplyAttempt({ ...key, owner: "owner", at: iso(at) })).toThrow(
        "recordPrCommandReplyAttempt persistence rejected; reread ownership and retry",
      );
      expect(state.getPrCommand(key)).toEqual(saved);
      at = Date.parse(due);
    }
  } finally {
    state.close();
  }
});

test("crash during third reply POST retains fifteen-minute due time across reopen and takeover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-effect-retry-"));
  const path = join(dir, "state.db");
  let state = await StateDb.open(path);
  let at = start;
  try {
    await terminal(state);
    state.acquirePrCommandDelivery({ ...key, owner: "dead", staleBefore: iso(start - 600_000) });
    for (let attempt = 1; attempt <= 3; attempt++) {
      state.recordPrCommandReplyAttempt({ ...key, owner: "dead", at: iso(at) });
      if (attempt < 3) at += retryDelay("D", attempt);
    }
    const due = at + 900_000;
    // The process dies while POST is in flight, with no caught-error write.
    state.close();
    state = await StateDb.open(path);
    let posts = 0;
    const opts = {
      state,
      ref: {
        repo: key.repo,
        number: key.pr,
        base_sha: "a".repeat(40),
        head_sha: "b".repeat(40),
        base_ref: "main",
        head_ref: "feature",
        author: "owner",
      },
      post: true,
      expectedBotLogin: "revu[bot]",
      now: () => at,
      review: async () => {
        throw new Error("Delivery cannot execute review");
      },
      acquireReviewLease: async () => {
        throw new Error("Delivery cannot acquire review capacity");
      },
      vcs: {
        listIssueComments: async () => [],
        postIssueComment: async () => {
          posts++;
          throw new Error("offline POST failure");
        },
      } as unknown as VcsProvider,
    };
    at += 600_001; // Even a replacement eligible for the ten-minute lease must wait.
    setSystemTime(at);
    await deliverCommand(opts, key.comment_id);
    expect(posts).toBe(0);
    expect(state.getPrCommand(key)).toMatchObject({ delivery_attempts: 3, next_delivery_at: iso(due) });
    at = due;
    setSystemTime(at);
    await deliverCommand(opts, key.comment_id);
    expect(posts).toBe(1);
    expect(state.getPrCommand(key)).toMatchObject({
      delivery_attempts: 4,
      next_delivery_at: iso(at + 3_600_000),
    });
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [phase, effects] of Object.entries(EFFECT_RETRY_TABLE)) {
  for (const [effect, lane] of Object.entries(effects)) {
    if (lane === "I" || lane === "X" || effect === "reply") continue;
    test(`retry intent is durable before ${phase}/${effect}/${lane} effects`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "revu-effect-intent-"));
      const path = join(dir, "state.db");
      let state = await StateDb.open(path);
      try {
        state.acquireCommandEffects({ ...key, owner: "owner", at: iso(start) });
        let at = start;
        for (let attempt = 1; attempt <= 4; attempt++) {
          expect(state.prepareCommandEffect({ ...key, effect, owner: "stale", at: iso(at) })).toBe(false);
          expect(state.prepareCommandEffect({ ...key, effect, owner: "owner", at: iso(at) })).toBe(true);
          const saved = state.getCommandEffect({ ...key, effect });
          const due = iso(at + retryDelay("D", attempt));
          state.close();
          state = await StateDb.open(path);
          expect(state.getCommandEffect({ ...key, effect })).toMatchObject({
            attempts: attempt,
            next_at: due,
          });
          expect(state.prepareCommandEffect({ ...key, effect, owner: "owner", at: iso(at) })).toBe(false);
          expect(state.getCommandEffect({ ...key, effect })).toEqual(saved);
          at = Date.parse(due);
          state.acquireCommandEffects({ ...key, owner: "owner", at: iso(at) });
        }
      } finally {
        state.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}
