import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  commandDeliveryDelay,
  deliverCommand,
  markedCommandReply,
} from "../src/feedback/command-delivery.ts";
import { type CommandExecutorOptions, processPrCommand } from "../src/feedback/command-executor.ts";
import { StateDb } from "../src/state/db.ts";
import {
  type IssueComment,
  type IssueCommentReaction,
  type PrRef,
  type VcsProvider,
  VcsWriteNotDispatched,
} from "../src/vcs/provider.ts";
import { checkedIssueComment } from "./helpers/webhook-worker/gh-responses.ts";

afterEach(() => setSystemTime());

async function fixture(status = "completed") {
  let clock = Date.parse("2026-10-29T12:00:00Z");
  setSystemTime(clock);
  const state = await StateDb.open(":memory:");
  const key = { repo: "o/r", pr: 1, comment_id: "123" };
  const comment: IssueComment = {
    id: key.comment_id,
    body: "@revu review",
    author: { login: "member", type: "User" },
    author_association: "MEMBER",
    created_at: new Date(clock).toISOString(),
    updated_at: new Date(clock).toISOString(),
  };
  let executions = 0;
  let posts = 0;
  const replies: IssueComment[] = [];
  const effects: string[] = [];
  const opts: CommandExecutorOptions = {
    state,
    post: true,
    now: () => clock,
    expectedBotLogin: "revu[bot]",
    replyAuthorLogin: "Revu[bot]",
    ref: {
      repo: "o/r",
      number: 1,
      head_sha: "a".repeat(40),
      base_sha: "b".repeat(40),
      head_ref: "work",
      base_ref: "main",
      author: "human",
    },
    acquireReviewLease: () => true,
    review: async () => {
      executions++;
      return {};
    },
    vcs: {
      name: "fake",
      check: async () => ({ ok: true, detail: "offline" }),
      collaboratorPermission: async () => "write",
      listIssueComments: async () => replies,
      listIssueCommentReactions: async () => [],
      addIssueCommentReaction: async (_ref: PrRef, _id: string, content: IssueCommentReaction) => {
        effects.push(content);
        return { id: content === "eyes" ? "7" : "8" };
      },
      deleteIssueCommentReaction: async () => {
        effects.push("delete");
        return "deleted";
      },
      postIssueComment: async (_ref: PrRef, body: string) => {
        posts++;
        // Terminal state and marked intent must already be durable at POST time.
        expect(state.getPrCommand(key)).toMatchObject({
          status,
          reply: body,
          reply_kind: "text",
        });
        const reply = await checkedIssueComment({
          ...comment,
          id: String(900 + posts),
          body,
          author: { login: "revu[bot]", type: "Bot" },
        });
        replies.push(reply);
        return reply;
      },
    } as unknown as VcsProvider,
  };
  return {
    state,
    key,
    comment,
    opts,
    replies,
    effects,
    executions: () => executions,
    posts: () => posts,
    tick(ms: number) {
      clock += ms;
      setSystemTime(clock);
    },
  };
}

test("ambiguous successful POST is adopted by trusted marker without repeating execution", async () => {
  const f = await fixture();
  const mark = spyOn(f.state, "markPrCommandReplyPosted").mockImplementationOnce(() => {
    throw new Error("crash after POST");
  });
  try {
    await expect(processPrCommand(f.opts, f.comment)).rejects.toThrow("crash after POST");
    expect(mark).toHaveBeenCalledTimes(1);
    expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeNull();
    expect(f.effects).toEqual(["eyes"]);
    mark.mockRestore();
    f.tick(60_000); // Crash recovery still obeys the persisted first-attempt due time.
    await deliverCommand(f.opts, f.comment.id);
    await deliverCommand(f.opts, f.comment.id);
    expect(f.posts()).toBe(1);
    expect(f.executions()).toBe(1);
    expect(f.effects).toEqual(["eyes", "delete"]);
  } finally {
    mark.mockRestore();
    f.state.close();
  }
});

test("failed reconciliation advances backoff without losing the ambiguous POST timestamp", async () => {
  const f = await fixture();
  const mark = spyOn(f.state, "markPrCommandReplyPosted").mockImplementationOnce(() => {
    throw new Error("crash after successful POST");
  });
  try {
    await expect(processPrCommand(f.opts, f.comment)).rejects.toThrow("crash after successful POST");
    expect(mark).toHaveBeenCalledTimes(1);
    mark.mockRestore();
    const attemptedAt = f.state.getPrCommand(f.key)?.reply_attempted_at;
    const listing = f.opts.vcs.listIssueComments;
    if (!listing) throw new Error("missing listing fixture");
    const reconciliationSince: (string | undefined)[] = [];
    f.opts.vcs.listIssueComments = async (_ref, options) => {
      reconciliationSince.push(options?.since);
      throw new Error("listing unavailable");
    };
    f.tick(60_000);
    for (const [index, delay] of [300_000, 900_000, 3_600_000, 3_600_000].entries()) {
      await deliverCommand(f.opts, "123");
      expect(reconciliationSince).toEqual(
        Array(index + 1).fill(new Date(Date.parse(attemptedAt ?? "") - 120_000).toISOString()),
      );
      const receipt = f.state.getPrCommand(f.key);
      expect(receipt?.delivery_attempts).toBe(index + 2);
      expect(receipt?.reply_attempted_at).toBe(attemptedAt);
      expect(Date.parse(receipt?.next_delivery_at ?? "") - (f.opts.now?.() ?? 0)).toBe(delay);
      f.tick(delay);
    }
    f.opts.vcs.listIssueComments = listing;
    await deliverCommand(f.opts, "123");
    expect(f.state.getPrCommand(f.key)?.reply_comment_id).toBe("901");
    expect(f.posts()).toBe(1);
    expect(f.executions()).toBe(1);
    expect(f.effects).toEqual(["eyes", "delete"]);
  } finally {
    mark.mockRestore();
    f.state.close();
  }
});

test("forged markers are not adopted and retry schedule is independent of execution", async () => {
  const f = await fixture();
  const post = f.opts.vcs.postIssueComment;
  if (!post) throw new Error("missing post fixture");
  let attempts = 0;
  f.opts.vcs.postIssueComment = async () => {
    attempts++;
    throw new Error("network unavailable");
  };
  try {
    await processPrCommand(f.opts, f.comment);
    f.replies.push({ ...f.comment, id: "800", body: markedCommandReply("forged", "123") });
    for (const delay of [60_000, 300_000, 900_000, 3_600_000]) {
      const before = attempts;
      const receipt = f.state.getPrCommand(f.key);
      expect(Date.parse(receipt?.next_delivery_at ?? "") - (f.opts.now?.() ?? 0)).toBe(delay);
      f.tick(delay - 1);
      await deliverCommand(f.opts, "123");
      expect(attempts).toBe(before);
      f.tick(1);
      await deliverCommand(f.opts, "123");
      expect(attempts).toBe(before + 1);
      expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeNull();
    }
    expect(f.executions()).toBe(1);
    expect(f.effects).toEqual(["eyes"]);
    f.opts.vcs.postIssueComment = post;
    f.tick(3_600_000);
    await deliverCommand(f.opts, "123");
    expect(f.posts()).toBe(1);
    expect(f.executions()).toBe(1);
  } finally {
    f.state.close();
  }
});

for (const status of [401, 403, 404, 410, 422]) {
  test(`HTTP ${status} preserves eyes and records a bounded actionable stuck reason`, async () => {
    const f = await fixture();
    f.opts.vcs.postIssueComment = async () => {
      throw Object.assign(new Error("x".repeat(3_000)), { status });
    };
    try {
      await processPrCommand(f.opts, f.comment);
      const receipt = f.state.getPrCommand(f.key);
      expect(receipt?.reply_posted_at).toBeNull();
      expect(receipt?.stuck_at).toBeTruthy();
      expect(receipt?.delivery_error).toContain("Issues:write");
      expect(receipt?.delivery_error).toContain("re-arm terminal delivery");
      expect(receipt?.next_delivery_at).toBeNull();
      f.tick(3_600_000);
      await deliverCommand(f.opts, "123");
      expect(f.effects).toEqual(["eyes"]);
      expect(f.executions()).toBe(1);
    } finally {
      f.state.close();
    }
  });
}

test("24-hour retry exhaustion becomes stuck but still reconciles remote success first", async () => {
  const f = await fixture();
  f.opts.vcs.postIssueComment = async () => {
    throw new Error("network unavailable");
  };
  try {
    await processPrCommand(f.opts, f.comment);
    f.tick(24 * 3_600_000);
    await deliverCommand(f.opts, "123");
    expect(f.state.getPrCommand(f.key)).toMatchObject({ reply_posted_at: null, next_delivery_at: null });
    expect(f.state.getPrCommand(f.key)?.stuck_at).toBeTruthy();
    expect(f.state.getPrCommand(f.key)?.delivery_error).toContain("24 hours");
    expect(f.effects).toEqual(["eyes"]);
    expect(f.executions()).toBe(1);
  } finally {
    f.state.close();
  }
});

for (const reconciled of [false, true]) {
  test(`invalid delivery start ${reconciled ? "reconciles trusted remote success" : "becomes stuck without another POST"}`, async () => {
    const f = await fixture();
    let attempts = 0;
    f.opts.vcs.postIssueComment = async () => {
      attempts++;
      throw new Error("ambiguous network failure");
    };
    try {
      await processPrCommand(f.opts, f.comment);
      const receipt = f.state.getPrCommand(f.key);
      expect(Number.isFinite(Date.parse(receipt?.reply_attempted_at ?? ""))).toBe(true);
      const raw = (f.state as unknown as { db: Database }).db;
      raw.run("UPDATE pr_commands SET delivery_started_at = ? WHERE repo = ? AND pr = ? AND comment_id = ?", [
        "invalid-date",
        f.key.repo,
        f.key.pr,
        f.key.comment_id,
      ]);
      expect(f.state.getPrCommand(f.key)?.delivery_started_at).toBe("invalid-date");
      if (reconciled) {
        f.replies.push({
          ...f.comment,
          id: "999",
          body: markedCommandReply("delivered", f.comment.id),
          author: { login: "revu[bot]", type: "Bot" },
        });
      }
      f.tick(60_000);
      await deliverCommand(f.opts, f.comment.id);
      const recovered = f.state.getPrCommand(f.key);
      expect(attempts).toBe(1);
      expect(f.executions()).toBe(1);
      expect(recovered?.next_delivery_at).toBeNull();
      if (reconciled) {
        expect(recovered?.reply_posted_at).toBeTruthy();
        expect(recovered?.reply_comment_id).toBe("999");
        expect(recovered?.stuck_at).toBeNull();
        expect(f.effects).toEqual(["eyes", "delete"]);
      } else {
        expect(recovered?.reply_posted_at).toBeNull();
        expect(recovered?.stuck_at).toBeTruthy();
        expect(recovered?.delivery_error).toContain("24 hours");
        expect(f.effects).toEqual(["eyes"]);
      }
    } finally {
      f.state.close();
    }
  });
}

test("ack failures follow reply retry schedule and become stuck after 24h", async () => {
  const f = await fixture("failed");
  const review = f.opts.review;
  f.opts.review = async (...args) => {
    await review(...args);
    throw new Error("review failed");
  };
  let attempts = 0;
  const react = f.opts.vcs.addIssueCommentReaction;
  if (!react) throw new Error("missing reaction fixture");
  f.opts.vcs.addIssueCommentReaction = async (ref, id, content) => {
    if (content === "eyes") {
      await react(ref, id, content);
      return { id: "7" };
    }
    attempts++;
    throw new Error("ack unavailable");
  };
  try {
    await processPrCommand(f.opts, f.comment);
    for (const delay of [60_000, 300_000, 900_000, 3_600_000]) {
      expect(
        Date.parse(f.state.getPrCommand(f.key)?.next_delivery_at ?? "") - (f.opts.now?.() ?? Date.now()),
      ).toBe(delay);
      const before = attempts;
      await deliverCommand(f.opts, "123");
      expect(attempts).toBe(before);
      f.tick(delay);
      await deliverCommand(f.opts, "123");
      expect(attempts).toBe(before + 1);
    }
    f.tick(24 * 3_600_000);
    await deliverCommand(f.opts, "123");
    expect(f.state.getPrCommand(f.key)?.stuck_at).toBeTruthy();
    expect(f.executions()).toBe(1);
    expect(f.effects).toEqual(["eyes"]);
  } finally {
    f.state.close();
  }
});

for (const matched of [true, false]) {
  test(`capped legacy ack ${matched ? "adopts and deletes owned match before complete post-settlement discovery" : "without owned match preserves unresolved POST evidence"}`, async () => {
    const f = await fixture();
    const at = new Date(f.opts.now?.() ?? 0).toISOString();
    try {
      expect(
        f.state.claimPrCommand({
          ...f.key,
          command: "review",
          actor: "member",
          created_at: at,
          claim_token: "legacy",
          body_digest: "c".repeat(64),
          target_head: "a".repeat(40),
        }),
      ).toBe(true);
      expect(
        f.state.finishPrCommand({
          ...f.key,
          claim_token: "legacy",
          status: "completed",
          reply: "Published",
          at,
        }),
      ).toBe(true);
      f.state.markPrCommandReplyPosted({ ...f.key, at });
      const reactionKey = { ...f.key, content: "+1" as const };
      f.state.recordPrCommandReactionIntent(reactionKey);
      const db = (f.state as unknown as { db: Database }).db;
      db.run(
        "INSERT INTO command_effects(repo,pr,comment_id,effect,started_at,attempted_at,attempts) VALUES (?,?,?,'ack-add',?,?,1)",
        [f.key.repo, f.key.pr, f.key.comment_id, at, at],
      );
      const originalAck = f.state.getCommandEffect({ ...f.key, effect: "ack-add" });
      f.opts.vcs.listIssueCommentReactions = async (_ref, _comment, { content }) =>
        content === "+1"
          ? Array.from({ length: 100 }, (_, i) => ({
              id: String(i + 1),
              user: { login: matched && i === 0 ? "Revu[bot]" : "human" },
            }))
          : [];
      f.opts.vcs.deleteIssueCommentReaction = async (_ref, _comment, id, options) => {
        options?.beforeWrite?.();
        expect(id).toBe("1");
        f.effects.push(`delete:${id}`);
        return "deleted";
      };
      await deliverCommand(f.opts, f.key.comment_id);
      expect(f.effects).toEqual(matched ? ["delete:1"] : []);
      expect(f.state.getPrCommandReaction(reactionKey)).toMatchObject({
        reaction_id: matched ? "1" : null,
        added_at: matched ? expect.any(String) : null,
        deleted_reaction_id: matched ? "1" : null,
        removed_at: null,
        last_error: expect.stringContaining("100-item cap"),
      });
      expect(f.state.getPrCommand(f.key)?.acked_at).toBeNull();
      expect(f.state.getCommandEffect({ ...f.key, effect: "ack-add" })).toEqual(originalAck);
      f.opts.vcs.listIssueCommentReactions = async () => [];
      f.tick(60_000);
      await deliverCommand(f.opts, f.key.comment_id);
      expect(f.state.getPrCommandReaction(reactionKey)?.removed_at).toEqual(
        matched ? expect.any(String) : null,
      );
      expect(f.state.getPrCommand(f.key)?.acked_at).toEqual(matched ? expect.any(String) : null);
      expect(f.executions()).toBe(0);
      expect(f.posts()).toBe(0);
      expect(f.effects.every((effect) => effect === "delete:1")).toBe(true);
    } finally {
      f.state.close();
    }
  });
}

for (const command of ["review", "ultrareview"] as const) {
  test(`poll-only acknowledged legacy ${command} cleanup stays withdrawn after policy re-add`, async () => {
    const f = await fixture();
    const at = new Date(f.opts.now?.() ?? 0).toISOString();
    try {
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      expect(
        f.state.claimPrCommand({
          ...f.key,
          command,
          actor: "member",
          created_at: at,
          claim_token: "legacy",
          body_digest: "c".repeat(64),
          target_head: "a".repeat(40),
        }),
      ).toBe(true);
      expect(
        f.state.finishPrCommand({
          ...f.key,
          claim_token: "legacy",
          status: "completed",
          reply: "Published",
          at,
        }),
      ).toBe(true);
      f.state.markPrCommandReplyPosted({ ...f.key, at });
      const reactionKey = { ...f.key, content: "+1" as const };
      f.state.recordPrCommandReactionIntent(reactionKey);
      f.state.recordPrCommandReactionAdded({ ...reactionKey, reaction_id: "81" });
      const db = (f.state as unknown as { db: Database }).db;
      db.run("UPDATE pr_commands SET acked_at=? WHERE repo=? AND pr=? AND comment_id=?", [
        at,
        f.key.repo,
        f.key.pr,
        f.key.comment_id,
      ]);
      // A fully settled historical review must not be retired as cleanup work.
      const settledKey = { ...f.key, comment_id: "124" };
      expect(
        f.state.claimPrCommand({
          ...settledKey,
          command,
          actor: "member",
          created_at: at,
          claim_token: "settled",
          body_digest: "c".repeat(64),
          target_head: "a".repeat(40),
        }),
      ).toBe(true);
      expect(
        f.state.finishPrCommand({
          ...settledKey,
          claim_token: "settled",
          status: "completed",
          reply: "Published",
          at,
        }),
      ).toBe(true);
      f.state.markPrCommandReplyPosted({ ...settledKey, at });
      f.state.recordPrCommandReactionIntent({ ...settledKey, content: "+1" });
      f.state.recordPrCommandReactionRemoved({ ...settledKey, content: "+1" });
      f.state.markPrCommandAcked(settledKey);
      const settled = f.state.getPrCommand(settledKey);
      const before = f.state.getPrCommand(f.key);
      const evidence = f.state.getPrCommandReaction(reactionKey);
      expect(f.state.listPendingPrCommands(f.key.repo, f.key.pr, at)).toHaveLength(1);
      f.state.retireUnconfiguredWebhookRepositories({ owner: "worker", configuredRepos: [], now: at });
      const retired = f.state.getPrCommand(f.key);
      expect(retired).toMatchObject({
        retirement_reason: "unconfigured",
        status: "completed",
        acked_at: before?.acked_at,
        reply_posted_at: before?.reply_posted_at,
        stuck_at: expect.any(String),
        delivery_owner: null,
      });
      expect(f.state.getPrCommandReaction(reactionKey)).toEqual(evidence);
      expect(f.state.listPendingPrCommands(f.key.repo, f.key.pr, at)).toEqual([]);
      f.state.retireUnconfiguredWebhookRepositories({
        owner: "worker",
        configuredRepos: [f.key.repo],
        now: at,
      });
      await deliverCommand(f.opts, f.key.comment_id);
      expect(f.state.getPrCommand(f.key)).toEqual(retired);
      expect(f.state.getPrCommand(settledKey)).toEqual(settled);
      expect(f.state.getPrCommandReaction(reactionKey)).toEqual(evidence);
      expect(f.effects).toEqual([]);
      expect(f.executions()).toBe(0);
      expect(f.posts()).toBe(0);
    } finally {
      f.state.close();
    }
  });
}

test("withdrawal fences receipt-only legacy success DELETE already awaiting transport authentication", async () => {
  const f = await fixture();
  const at = new Date(f.opts.now?.() ?? 0).toISOString();
  try {
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
    expect(
      f.state.claimPrCommand({
        ...f.key,
        command: "review",
        actor: "member",
        created_at: at,
        claim_token: "legacy",
        body_digest: "c".repeat(64),
        target_head: "a".repeat(40),
      }),
    ).toBe(true);
    expect(
      f.state.finishPrCommand({
        ...f.key,
        claim_token: "legacy",
        status: "completed",
        reply: "Published",
        at,
      }),
    ).toBe(true);
    f.state.markPrCommandReplyPosted({ ...f.key, at });
    const reactionKey = { ...f.key, content: "+1" as const };
    f.state.recordPrCommandReactionIntent(reactionKey);
    f.state.recordPrCommandReactionAdded({ ...reactionKey, reaction_id: "81" });
    const db = (f.state as unknown as { db: Database }).db;
    db.run("UPDATE pr_commands SET acked_at=? WHERE repo=? AND pr=? AND comment_id=?", [
      at,
      f.key.repo,
      f.key.pr,
      f.key.comment_id,
    ]);
    const authenticating = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let rejection: unknown;
    f.opts.vcs.deleteIssueCommentReaction = async (_ref, _comment, _id, options) => {
      authenticating.resolve();
      await resume.promise;
      try {
        options?.beforeWrite?.();
      } catch (error) {
        rejection = error;
        throw new VcsWriteNotDispatched(error);
      }
      f.effects.push("delete");
      return "deleted";
    };
    const delivery = deliverCommand(f.opts, f.key.comment_id);
    await authenticating.promise;
    const evidence = f.state.getPrCommandReaction(reactionKey);
    f.state.retireUnconfiguredWebhookRepositories({ owner: "worker", configuredRepos: [], now: at });
    f.state.retireUnconfiguredWebhookRepositories({
      owner: "worker",
      configuredRepos: [f.key.repo],
      now: at,
    });
    resume.resolve();
    await delivery;
    expect(rejection).toBeDefined();
    expect(f.state.getPrCommand(f.key)).toMatchObject({
      retirement_reason: "unconfigured",
      delivery_owner: null,
      stuck_at: expect.any(String),
    });
    expect(f.state.getPrCommandReaction(reactionKey)).toEqual(evidence);
    await deliverCommand(f.opts, f.key.comment_id);
    expect(f.effects).toEqual([]);
    expect(f.executions()).toBe(0);
    expect(f.posts()).toBe(0);
  } finally {
    f.state.close();
  }
});

test("posted reviews need no text while non-posting successes do", async () => {
  for (const posted of [true, false]) {
    const f = await fixture();
    f.opts.review = async () => ({ posted });
    try {
      await processPrCommand(f.opts, f.comment);
      await deliverCommand(f.opts, "123");
      expect(f.posts()).toBe(posted ? 0 : 1);
      expect(f.state.getPrCommand(f.key)?.reply_kind).toBe(posted ? "review" : "text");
      expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeTruthy();
      expect(f.effects).toEqual(["eyes", "delete"]);
    } finally {
      f.state.close();
    }
  }
  expect([1, 2, 3, 4, 20].map(commandDeliveryDelay)).toEqual([
    60_000, 300_000, 900_000, 3_600_000, 3_600_000,
  ]);
});
