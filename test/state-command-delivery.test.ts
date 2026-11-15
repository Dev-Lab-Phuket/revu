import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb } from "../src/state/db.ts";

const key = { repo: "o/r", pr: 7, comment_id: "42" };
const reaction = { ...key, content: "eyes" as const };

afterEach(() => setSystemTime());

for (const skewDays of [-2, 2]) {
  test(`terminal receipt CAS uses lifecycle time with ${skewDays} day host skew`, async () => {
    const at = "2026-10-29T12:00:00.000Z";
    const state = await StateDb.open(":memory:");
    setSystemTime(Date.parse(at) + skewDays * 86_400_000);
    try {
      expect(
        state.claimPrCommand({
          ...key,
          command: "review",
          actor: "member",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: at,
          claim_token: "clock-token",
        }),
      ).toBe(true);
      const finish = { ...key, status: "refused" as const, reply: "Refused", at };
      expect(state.finishPrCommand({ ...finish, claim_token: "stale" })).toBe(false);
      expect(state.getPrCommand(key)?.delivery_started_at).toBeNull();
      expect(state.finishPrCommand({ ...finish, claim_token: "clock-token" })).toBe(true);
      expect(state.getPrCommand(key)?.delivery_started_at).toBe(at);
      const lease = { ...key, owner: "delivery", staleBefore: at };
      expect(state.acquirePrCommandDelivery(lease)).toBe(true);
      expect(state.getPrCommand(key)?.delivery_started_at).toBe(at);
      expect(() => state.markPrCommandReplyPosted({ ...key, owner: "stale", at })).toThrow(
        "persistence rejected",
      );
      expect(state.getPrCommand(key)?.reply_posted_at).toBeNull();
      state.markPrCommandReplyPosted({ ...key, owner: lease.owner, at });
      expect(state.getPrCommand(key)?.reply_posted_at).toBe(at);
      expect(
        state.finishPrCommand({ ...finish, at: "2026-11-02T00:00:00.000Z", claim_token: "clock-token" }),
      ).toBe(false);
      expect(state.getPrCommand(key)?.delivery_started_at).toBe(at);
    } finally {
      state.close();
    }
  });
}

test("command lifecycle evidence survives repeated migrations and reopening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-delivery-"));
  const path = join(dir, "state.db");
  let state = await StateDb.open(path);
  try {
    state.claimPrCommand({
      ...key,
      command: "review",
      actor: "member",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: new Date().toISOString(),
      claim_token: "claim",
    });
    state.recordPrCommandReactionIntent(reaction);
    const intended = state.getPrCommandReaction(reaction);
    expect(intended).toMatchObject({ reaction_id: null, added_at: null, removed_at: null, last_error: null });
    expect(intended?.intent_at).toBeTruthy();
    state.recordPrCommandReactionError({ ...reaction, error: "temporary add failure" });
    state.close();
    state = await StateDb.open(path);
    expect(state.getPrCommandReaction(reaction)?.last_error).toBe("temporary add failure");
    state.recordPrCommandReactionIntent(reaction);
    expect(state.getPrCommandReaction(reaction)?.intent_at).toBe(intended?.intent_at);
    state.recordPrCommandReactionIdentity({ ...reaction, reaction_id: "99" });
    expect(state.getPrCommandReaction(reaction)).toMatchObject({ reaction_id: "99", added_at: null });
    state.recordPrCommandReactionAdded({ ...reaction, reaction_id: "99" });
    expect(state.getPrCommandReaction(reaction)).toMatchObject({
      reaction_id: "99",
      removed_at: null,
      last_error: null,
    });
    expect(state.getPrCommandReaction(reaction)?.added_at).toBeTruthy();
    expect(
      state.finishPrCommand({ ...key, claim_token: "claim", status: "completed", reply_kind: "review" }),
    ).toBe(true);
    state.recordPrCommandReplyAttempt({ ...key, reply_kind: "review" });
    state.recordPrCommandDeliveryError({ ...key, error: "retry", next_delivery_at: "2026-11-01T00:00:00Z" });
    state.close();
    state = await StateDb.open(path);
    expect(state.getPrCommand(key)).toMatchObject({
      reply: null,
      reply_kind: "review",
      delivery_attempts: 1,
      delivery_error: "retry",
      next_delivery_at: "2026-11-01T00:00:00Z",
    });
    expect(state.getPrCommand(key)?.reply_attempted_at).toBeTruthy();
    state.recordPrCommandDeliveryError({ ...key, error: "missing permission", stuck: true });
    expect(state.getPrCommand(key)?.stuck_at).toBeTruthy();
    expect(state.retryPrCommandDelivery(key)).toBe(true);
    expect(state.getPrCommand(key)).toMatchObject({
      delivery_attempts: 0,
      delivery_error: null,
      stuck_at: null,
      next_delivery_at: null,
      status: "completed",
    });
    state.markPrCommandReplyPosted({ ...key, reply_kind: "review" });
    expect(state.getPrCommand(key)?.reply_posted_at).toBeTruthy();
    state.recordPrCommandReactionError({ ...reaction, error: "cleanup failed" });
    state.close();
    state = await StateDb.open(path);
    expect(state.getPrCommandReaction(reaction)?.last_error).toBe("cleanup failed");
    state.recordPrCommandReactionRemoved(reaction);
    state.close();
    state = await StateDb.open(path);
    expect(state.getPrCommandReaction(reaction)?.removed_at).toBeTruthy();
    expect(state.getPrCommandReaction(reaction)?.added_at).toBeTruthy();
    expect(state.getPrCommandReaction(reaction)?.last_error).toBeNull();
    expect(state.listPrCommandReactions(key)).toHaveLength(1);
    expect(state.getPrCommand(key)).toMatchObject({
      reply_kind: "review",
      reply: null,
      delivery_attempts: 0,
    });
    const db = new Database(path);
    try {
      const columns = db.query("PRAGMA table_info(pr_command_reactions)").all() as {
        name: string;
        pk: number;
      }[];
      expect(
        columns
          .filter((c) => c.pk)
          .sort((a, b) => a.pk - b.pk)
          .map((c) => c.name),
      ).toEqual(["repo", "pr", "comment_id", "content"]);
    } finally {
      db.close();
    }
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const content of ["eyes", "+1", "confused"] as const)
  test(`${content} DELETE authority cannot be replaced before durable deletion confirmation`, async () => {
    const state = await StateDb.open(":memory:");
    const lease = { ...key, owner: "cleanup-owner", at: new Date().toISOString() };
    const current = { ...lease, content, reaction_id: "original" };
    try {
      expect(state.acquireCommandEffects(lease)).toBe(true);
      state.recordPrCommandReactionIntent(current);
      state.recordPrCommandReactionAdded(current);
      const replacement = { ...current, reaction_id: "discovered" };
      expect(() => state.recordPrCommandReactionIdentity(replacement)).toThrow("DELETE authority");
      expect(state.getPrCommandReaction(current)).toMatchObject({
        reaction_id: "original",
        deleted_reaction_id: null,
      });
      state.recordPrCommandReactionDeleted(current);
      state.recordPrCommandReactionIdentity(replacement);
      expect(state.getPrCommandReaction(current)).toMatchObject({
        reaction_id: "discovered",
        deleted_reaction_id: "original",
      });
      expect(() => state.recordPrCommandReactionIdentity({ ...current, reaction_id: "third" })).toThrow(
        "DELETE authority",
      );
      state.recordPrCommandReactionDeleted(replacement);
      state.recordPrCommandReactionIdentity({ ...current, reaction_id: "third" });
      expect(state.getPrCommandReaction(current)?.reaction_id).toBe("third");
    } finally {
      state.close();
    }
  });

test("delivery lease is durable owner-CAS with stale recovery independent of command execution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-delivery-lease-"));
  const path = join(dir, "state.db");
  const first = await StateDb.open(path);
  const second = await StateDb.open(path);
  try {
    first.claimPrCommand({
      ...key,
      command: "ignore",
      actor: "member",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: new Date().toISOString(),
      claim_token: "execution",
    });
    const staleBefore = new Date(Date.now() - 10 * 60_000).toISOString();
    expect(first.acquirePrCommandDelivery({ ...key, owner: "one", staleBefore })).toBe(false);
    first.finishPrCommand({ ...key, claim_token: "execution", status: "completed", reply: "Ignored" });
    expect(first.acquirePrCommandDelivery({ ...key, owner: "one", staleBefore })).toBe(true);
    expect(second.acquirePrCommandDelivery({ ...key, owner: "two", staleBefore })).toBe(false);
    second.releasePrCommandDelivery({ ...key, owner: "two" });
    expect(first.renewPrCommandDelivery({ ...key, owner: "one" })).toBe(true);
    // Simulate a dead owner without waiting for the lease timeout.
    const raw = new Database(path);
    raw.query("UPDATE pr_commands SET delivery_claimed_at = ?").run("2000-01-01T00:00:00.000Z");
    raw.close();
    expect(second.acquirePrCommandDelivery({ ...key, owner: "two", staleBefore })).toBe(true);
    expect(first.renewPrCommandDelivery({ ...key, owner: "one" })).toBe(false);
    expect(first.normalizePrCommandReply({ ...key, owner: "one", reply: "stale" })).toBe(false);
    first.releasePrCommandDelivery({ ...key, owner: "one" });
    expect(second.getPrCommand(key)?.delivery_owner).toBe("two");
    second.releasePrCommandDelivery({ ...key, owner: "two" });
    expect(first.getPrCommand(key)).toMatchObject({
      status: "completed",
      claim_token: null,
      delivery_owner: null,
    });
  } finally {
    first.close();
    second.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("text delivery preserves confirmed identity and does not clear lifecycle evidence on intent retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-text-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  try {
    expect(
      state.claimPrCommand({
        ...key,
        command: "ignore",
        actor: "member",
        target_head: "a".repeat(40),
        body_digest: "b".repeat(64),
        created_at: new Date().toISOString(),
        claim_token: "claim",
      }),
    ).toBe(true);
    state.finishPrCommand({ ...key, claim_token: "claim", status: "completed", reply: "Ignored" });
    state.recordPrCommandReplyAttempt(key);
    state.recordPrCommandReplyAttempt({ ...key, at: state.getPrCommand(key)?.next_delivery_at ?? "" });
    state.markPrCommandReplyPosted({ ...key, reply_comment_id: "100" });
    const confirmed = state.getPrCommand(key);
    state.markPrCommandReplyPosted(key);
    expect(state.getPrCommand(key)).toMatchObject({
      reply_kind: "text",
      reply_comment_id: "100",
      delivery_attempts: 2,
      reply_posted_at: confirmed?.reply_posted_at,
    });
    state.recordPrCommandReactionIntent(reaction);
    state.recordPrCommandReactionAdded({ ...reaction, reaction_id: "99" });
    state.recordPrCommandReactionRemoved(reaction);
    state.recordPrCommandReactionIntent(reaction);
    expect(state.getPrCommandReaction(reaction)?.removed_at).toBeTruthy();
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});
