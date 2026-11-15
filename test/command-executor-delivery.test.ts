import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverCommand, markedCommandReply } from "../src/feedback/command-delivery.ts";
import {
  type CommandExecutorOptions,
  processPrCommand,
  processPrCommands,
} from "../src/feedback/command-executor.ts";
import { StateDb } from "../src/state/db.ts";
import { GITHUB_COMMENT_BODY_LIMIT, type IssueComment, type VcsProvider } from "../src/vcs/provider.ts";

const comment: IssueComment = {
  id: "123",
  body: "@revu review",
  author: { login: "member", type: "User" },
  author_association: "MEMBER",
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};
async function fixture(statePath = ":memory:") {
  const state = await StateDb.open(statePath);
  const writes: string[] = [];
  const replies: IssueComment[] = [];
  let executions = 0;
  let clock = Date.now();
  const remote = new Map<string, { id: string; user: { login: string } }>();
  const opts: CommandExecutorOptions = {
    post: true,
    state,
    expectedBotLogin: "revu[bot]",
    now: () => clock,
    ref: {
      repo: "o/r",
      number: 1,
      head_sha: "a".repeat(40),
      base_sha: "b".repeat(40),
      base_ref: "main",
      head_ref: "work",
      author: "author",
    },
    acquireReviewLease: () => true,
    review: async () => {
      executions++;
      return {};
    },
    vcs: {
      name: "fake",
      prInfo: async () => {
        throw new Error("unused");
      },
      prDiff: async () => "",
      listOpenPrs: async () => [],
      checkoutWorktree: async () => {},
      postReview: async () => {
        throw new Error("unused");
      },
      currentUser: async () => "revu[bot]",
      listThreads: async () => ({ status: "ok", threads: [], notes: [] }),
      reply: async () => {},
      resolveThread: async () => {},
      checkRunAnnotations: async () => {
        throw new Error("unused");
      },
      downloadArtifact: async () => "missing",
      check: async () => ({ ok: true, detail: "fake" }),
      collaboratorPermission: async () => "write",
      listIssueComments: async () => replies,
      addIssueCommentReaction: async (_ref, _id, content) => {
        writes.push(content);
        const reaction = { id: content === "eyes" ? "7" : "8", user: { login: "revu[bot]" } };
        remote.set(content, reaction);
        return reaction;
      },
      deleteIssueCommentReaction: async (_ref, _id, id) => {
        writes.push(`delete:${id}`);
        remote.delete("eyes");
        return "deleted";
      },
      listIssueCommentReactions: async (_ref, _id, { content }) => [
        { id: "human", user: { login: "human" } },
        ...[...remote.entries()].filter(([key]) => key === content).map(([, value]) => value),
      ],
      postIssueComment: async (_ref, body) => {
        writes.push("reply");
        const reply = { ...comment, id: "999", body, author: { login: "revu[bot]", type: "Bot" } };
        replies.push(reply);
        return reply;
      },
    } as VcsProvider,
  };
  const key = { repo: "o/r", pr: 1, comment_id: "123" };
  return {
    state,
    opts,
    writes,
    replies,
    key,
    executions: () => executions,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

test("single intake skips cutoff/listing, deduplicates execution, and orders reply/ack/eyes cleanup", async () => {
  const f = await fixture();
  try {
    f.opts.vcs.listIssueComments = async () => {
      throw new Error("must not list intake");
    };
    await processPrCommand(f.opts, comment);
    await processPrCommand(f.opts, comment);
    expect(f.executions()).toBe(1);
    expect(f.writes).toEqual(["eyes", "reply", "delete:7"]);
    expect(f.state.getPrCommand(f.key)).toMatchObject({
      status: "completed",
      reply_kind: "text",
      reply_comment_id: "999",
      delivery_attempts: 1,
    });
    expect(f.state.getPrState("o/r", 1)?.commands_after_id ?? null).toBeNull();
    expect(f.replies[0]?.body.endsWith("<!-- revu:command-reply:123 -->")).toBe(true);
  } finally {
    f.state.close();
  }
});

test("overlapping delivery callers share durable ownership while POST is in flight", async () => {
  const f = await fixture();
  try {
    let started!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      started = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const post = f.opts.vcs.postIssueComment;
    if (!post) throw new Error("missing fake POST");
    f.opts.vcs.postIssueComment = async (ref, body) => {
      started();
      await barrier;
      return post(ref, body);
    };
    const first = processPrCommand(f.opts, comment);
    await inFlight;
    expect(f.state.getPrCommand(f.key)?.delivery_owner).toBeTruthy();
    await deliverCommand(f.opts, "123");
    release();
    await first;
    expect(f.replies).toHaveLength(1);
    expect(f.state.getPrCommand(f.key)?.delivery_owner).toBeNull();
    expect(f.executions()).toBe(1);
  } finally {
    f.state.close();
  }
});

for (const remoteSuccess of [true, false]) {
  test(`old delivery reconciles before expiry and explicit retry resets its window (${remoteSuccess})`, async () => {
    const f = await fixture();
    try {
      const post = f.opts.vcs.postIssueComment;
      if (!post) throw new Error("missing fake POST");
      f.opts.vcs.postIssueComment = async (ref, body) => {
        if (remoteSuccess) await post(ref, body);
        throw new Error("ambiguous transport failure");
      };
      await processPrCommand(f.opts, comment);
      f.tick(25 * 60 * 60_000);
      f.opts.vcs.postIssueComment = post;
      await deliverCommand(f.opts, "123");
      expect(f.state.getPrCommand(f.key)?.stuck_at).toBeTruthy();
      setSystemTime(f.opts.now?.() ?? Date.now());
      f.state.retryPrCommandDelivery(f.key);
      await deliverCommand(f.opts, "123");
      expect(f.replies).toHaveLength(1);
      expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeTruthy();
      expect(f.state.getPrCommand(f.key)?.stuck_at).toBeNull();
      expect(f.executions()).toBe(1);
    } finally {
      setSystemTime();
      f.state.close();
    }
  });
}

test("legacy unmarked pending reply is durably upgraded and adopted after persistence failure", async () => {
  const f = await fixture();
  try {
    f.state.claimPrCommand({
      ...f.key,
      command: "ignore",
      actor: "member",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: new Date().toISOString(),
      claim_token: "legacy",
    });
    f.state.finishPrCommand({
      ...f.key,
      claim_token: "legacy",
      status: "completed",
      reply: "Ignored until @revu review.",
    });
    const persist = f.state.markPrCommandReplyPosted.bind(f.state);
    f.state.markPrCommandReplyPosted = () => {
      throw new Error("crash after legacy POST");
    };
    await expect(deliverCommand(f.opts, "123")).rejects.toThrow("crash after legacy POST");
    const marked = markedCommandReply("Ignored until @revu review.", "123");
    expect(f.state.getPrCommand(f.key)?.reply).toBe(marked);
    expect(f.replies[0]?.body).toBe(marked);
    expect(markedCommandReply(marked, "123")).toBe(marked);
    f.state.markPrCommandReplyPosted = persist;
    const due = Date.parse(f.state.getPrCommand(f.key)?.next_delivery_at ?? "");
    f.opts.now = () => due;
    await deliverCommand(f.opts, "123");
    expect(f.replies).toHaveLength(1);
    expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeTruthy();
    expect(f.executions()).toBe(0);
  } finally {
    f.state.close();
  }
});

for (const command of ["review", "ultrareview"] as const) {
  test(`upgrade recovers legacy completed ${command} acknowledgement without rerunning review`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-legacy-review-delivery-"));
    const path = join(dir, "state.db");
    const seed = await fixture(path);
    try {
      seed.state.claimPrCommand({
        ...seed.key,
        command,
        actor: "member",
        target_head: "a".repeat(40),
        body_digest: "b".repeat(64),
        created_at: "2000-01-01T00:00:00.000Z",
        claim_token: "legacy",
      });
      seed.state.finishPrCommand({ ...seed.key, claim_token: "legacy", status: "completed" });
    } finally {
      seed.state.close();
    }
    // Restore the pre-M1 schema: completed reviews had no reply or posted-review evidence.
    const raw = new Database(path);
    try {
      for (const column of [
        "reply_kind",
        "reply_attempted_at",
        "reply_comment_id",
        "delivery_attempts",
        "delivery_started_at",
        "delivery_owner",
        "delivery_claimed_at",
        "next_delivery_at",
        "delivery_error",
        "stuck_at",
      ])
        raw.exec(`ALTER TABLE pr_commands DROP COLUMN ${column}`);
      raw.exec("UPDATE pr_commands SET updated_at = created_at");
      expect(raw.query("SELECT reply, reply_posted_at, acked_at FROM pr_commands").get()).toEqual({
        reply: null,
        reply_posted_at: null,
        acked_at: null,
      });
    } finally {
      raw.close();
    }
    const f = await fixture(path);
    try {
      const listing = f.opts.vcs.listIssueCommentReactions;
      if (!listing) throw new Error("missing fake reaction listing");
      f.opts.vcs.listIssueCommentReactions = async () => {
        throw new Error("temporary cleanup discovery failure");
      };
      await processPrCommands(f.opts);
      expect(f.executions()).toBe(0);
      expect(f.replies).toHaveLength(1);
      expect(f.replies[0]?.body).toBe(
        markedCommandReply("Review command completed before delivery tracking was available.", "123"),
      );
      expect(f.state.getPrCommand(f.key)).toMatchObject({
        status: "completed",
        reply_kind: "text",
        reply_posted_at: expect.any(String),
        acked_at: null,
        stuck_at: null,
      });
      f.state.close();
      f.opts.state = await StateDb.open(path);
      f.opts.vcs.listIssueCommentReactions = listing;
      f.opts.now = () => Date.parse(f.opts.state.getPrCommand(f.key)?.next_delivery_at ?? "");
      await processPrCommands(f.opts);
      expect(f.replies).toHaveLength(1);
      expect(f.executions()).toBe(0);
      expect(f.opts.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
      expect(f.opts.state.listPendingPrCommands("o/r", 1)).toEqual([]);
      expect(f.writes).toEqual(["reply"]);
      expect(f.opts.state.getPrCommandReaction({ ...f.key, content: "+1" })?.added_at).toBeNull();
    } finally {
      (f.opts.state as StateDb).close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const { command, status, reply } of [
  { command: "ignore", status: "completed", reply: "Ignored until @revu review." },
  { command: "fix", status: "completed", reply: "Fix prompts for open findings." },
  { command: "review", status: "refused", reply: "Review refused by the cost guard." },
  { command: "ultrareview", status: "failed", reply: "Review failed before publication." },
] as const) {
  for (const alreadyAcked of [false, true]) {
    test(`upgrade delivers old ${status} ${command} text without execution (acked=${alreadyAcked})`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "revu-legacy-text-delivery-"));
      const path = join(dir, "state.db");
      const seed = await fixture(path);
      try {
        seed.state.claimPrCommand({
          ...seed.key,
          command,
          actor: "member",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: "2000-01-01T00:00:00.000Z",
          claim_token: "owner",
        });
        seed.state.finishPrCommand({ ...seed.key, claim_token: "owner", status, reply });
        if (alreadyAcked) {
          const rawSeed = new Database(path);
          rawSeed.run("UPDATE pr_commands SET acked_at = ? WHERE comment_id = ?", [
            new Date().toISOString(),
            seed.key.comment_id,
          ]);
          rawSeed.close();
        }
      } finally {
        seed.state.close();
      }
      const raw = new Database(path);
      try {
        for (const column of [
          "reply_kind",
          "reply_attempted_at",
          "reply_comment_id",
          "delivery_attempts",
          "delivery_started_at",
          "delivery_owner",
          "delivery_claimed_at",
          "next_delivery_at",
          "delivery_error",
          "stuck_at",
        ])
          raw.exec(`ALTER TABLE pr_commands DROP COLUMN ${column}`);
        raw.exec("UPDATE pr_commands SET updated_at = created_at");
      } finally {
        raw.close();
      }
      const f = await fixture(path);
      try {
        const migrated = f.state.getPrCommand(f.key);
        expect(migrated).toMatchObject({ status, reply, reply_kind: "text", reply_attempted_at: null });
        expect(Date.parse(migrated?.delivery_started_at ?? "")).toBeGreaterThanOrEqual(
          (f.opts.now?.() ?? Date.now()) - 1_000,
        );
        // Opening the DB again must not refresh the durable upgrade window.
        f.state.close();
        f.tick(60 * 60_000);
        setSystemTime(f.opts.now?.() ?? Date.now());
        f.opts.state = await StateDb.open(path);
        expect(f.opts.state.getPrCommand(f.key)?.delivery_started_at).toBe(migrated?.delivery_started_at);
        let fixExecutions = 0;
        f.opts.fix = async () => {
          fixExecutions++;
          throw new Error("pending delivery must not execute fix");
        };
        await processPrCommands(f.opts);
        expect(f.executions()).toBe(0);
        expect(fixExecutions).toBe(0);
        expect(f.replies.map((item) => item.body)).toEqual([markedCommandReply(reply, "123")]);
        expect(f.opts.state.getPrCommand(f.key)).toMatchObject({
          status,
          reply_posted_at: expect.any(String),
          acked_at: expect.any(String),
          stuck_at: null,
          delivery_started_at: migrated?.delivery_started_at,
        });
        expect(f.writes).toEqual(
          alreadyAcked ? ["reply"] : ["reply", status === "completed" ? "+1" : "confused"],
        );
        await processPrCommands(f.opts);
        expect(f.replies).toHaveLength(1);
        expect(f.executions()).toBe(0);
        expect(f.opts.state.listPendingPrCommands("o/r", 1)).toEqual([]);
      } finally {
        setSystemTime();
        (f.opts.state as StateDb).close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}

test("posting disabled and dry run perform no work or writes", async () => {
  const f = await fixture();
  try {
    f.opts.post = false;
    await processPrCommand(f.opts, comment);
    f.opts.post = true;
    f.opts.dryRun = true;
    await processPrCommand(f.opts, comment);
    expect(f.executions()).toBe(0);
    expect(f.writes).toEqual([]);
  } finally {
    f.state.close();
  }
});

test("posted review evidence suppresses fallback text", async () => {
  const f = await fixture();
  try {
    f.opts.review = async () => ({ posted: true });
    await processPrCommand(f.opts, comment);
    expect(f.writes).toEqual(["eyes", "delete:7"]);
    expect(f.state.getPrCommand(f.key)).toMatchObject({
      reply_kind: "review",
      reply: null,
      reply_posted_at: expect.any(String),
    });
  } finally {
    f.state.close();
  }
});

test("ambiguous reply POST is reconciled by exact marker and expected author without execution replay", async () => {
  const f = await fixture();
  try {
    const post = f.opts.vcs.postIssueComment;
    if (!post) throw new Error("missing fake POST");
    f.opts.vcs.postIssueComment = async (ref, body) => {
      await post(ref, body);
      throw new Error("timeout");
    };
    await processPrCommand(f.opts, comment);
    expect(f.writes).toEqual(["eyes", "reply"]);
    expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeNull();
    await deliverCommand(f.opts, "123");
    expect(f.writes).toEqual(["eyes", "reply"]);
    f.tick(60_000);
    let since: string | undefined;
    f.opts.vcs.listIssueComments = async (_ref, options) => {
      if (options?.since) since = options.since;
      return f.replies;
    };
    await processPrCommands(f.opts);
    expect(since).toBeDefined();
    expect(f.executions()).toBe(1);
    expect(f.writes).toEqual(["eyes", "reply", "delete:7"]);
    expect(f.state.getPrCommand(f.key)?.reply_comment_id).toBe("999");
  } finally {
    f.state.close();
  }
});

for (const error of [new Error("offline"), new Error("403 permission denied"), new Error("timeout")]) {
  test(`eyes creation ${error.message} is best effort`, async () => {
    const f = await fixture();
    try {
      const add = f.opts.vcs.addIssueCommentReaction;
      if (!add) throw new Error("missing fake reaction");
      f.opts.vcs.addIssueCommentReaction = async (ref, id, content) => {
        if (content === "eyes") throw error;
        return (await add(ref, id, content)) || undefined;
      };
      await processPrCommand(f.opts, comment);
      expect(f.executions()).toBe(1);
      expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
    } finally {
      f.state.close();
    }
  });
}

test("undefined reaction identity retains intent and cleans up only expected bot eyes", async () => {
  const f = await fixture();
  try {
    f.opts.vcs.addIssueCommentReaction = async () => undefined;
    f.opts.vcs.listIssueCommentReactions = async (_ref, _id, { content }) =>
      content === "eyes" && f.writes.includes("reply") ? [{ id: "7", user: { login: "revu[bot]" } }] : [];
    await processPrCommand(f.opts, comment);
    const eyes = f.state.getPrCommandReaction({ ...f.key, content: "eyes" });
    expect(eyes).toMatchObject({
      reaction_id: "7",
      intent_at: expect.any(String),
      removed_at: expect.any(String),
    });
    expect(f.writes).toEqual(["reply", "delete:7"]);
  } finally {
    f.state.close();
  }
});

test("reply persistence crash adopts one remote reply on recovery", async () => {
  const f = await fixture();
  try {
    const persist = f.state.markPrCommandReplyPosted.bind(f.state);
    f.state.markPrCommandReplyPosted = () => {
      throw new Error("crash after POST");
    };
    await expect(processPrCommand(f.opts, comment)).rejects.toThrow("crash after POST");
    expect(f.replies).toHaveLength(1);
    expect(f.state.getPrCommand(f.key)?.reply_attempted_at).not.toBeNull();
    f.state.markPrCommandReplyPosted = persist;
    const due = Date.parse(f.state.getPrCommand(f.key)?.next_delivery_at ?? "");
    f.opts.now = () => due;
    await deliverCommand(f.opts, "123");
    expect(f.replies).toHaveLength(1);
    expect(f.executions()).toBe(1);
    expect(f.state.getPrCommand(f.key)?.reply_posted_at).not.toBeNull();
  } finally {
    f.state.close();
  }
});

test("eyes persistence crash leaves cleanup intent before the remote write", async () => {
  const f = await fixture();
  try {
    const persist = f.state.recordPrCommandReactionAdded.bind(f.state);
    f.state.recordPrCommandReactionAdded = () => {
      throw new Error("crash after eyes");
    };
    await expect(processPrCommand(f.opts, comment)).rejects.toThrow("crash after eyes");
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toMatchObject({
      intent_at: expect.any(String),
      reaction_id: null,
    });
    f.state.recordPrCommandReactionAdded = persist;
    const token = f.state.getPrCommand(f.key)?.claim_token ?? null;
    expect(
      f.state.finishPrCommand({
        ...f.key,
        claim_token: token,
        status: "failed",
        reply: markedCommandReply("Interrupted", "123"),
      }),
    ).toBe(true);
    await deliverCommand(f.opts, "123");
    expect(f.executions()).toBe(0);
    expect(f.writes).toContain("delete:7");
  } finally {
    f.state.close();
  }
});

for (const mismatch of ["author", "marker"]) {
  test(`reply recovery rejects mismatched ${mismatch}`, async () => {
    const f = await fixture();
    try {
      const post = f.opts.vcs.postIssueComment;
      if (!post) throw new Error("missing fake POST");
      f.opts.vcs.postIssueComment = async (ref, body) => {
        await post(ref, body);
        throw new Error("timeout");
      };
      await processPrCommand(f.opts, comment);
      const remote = f.replies[0];
      if (!remote) throw new Error("missing remote reply");
      if (mismatch === "author") remote.author.login = "someone-else";
      else remote.body = markedCommandReply("Other command", "124");
      f.opts.vcs.postIssueComment = post;
      f.tick(60_000);
      await deliverCommand(f.opts, "123");
      expect(f.replies).toHaveLength(2);
      expect(f.executions()).toBe(1);
    } finally {
      f.state.close();
    }
  });
}

test("expected bot marked reply cannot recurse into command execution", async () => {
  const f = await fixture();
  try {
    await processPrCommand(f.opts, {
      ...comment,
      body: markedCommandReply("@revu review", "122"),
      author: { login: "revu[bot]", type: "User" },
    });
    expect(f.executions()).toBe(0);
    expect(f.writes).toEqual([]);
  } finally {
    f.state.close();
  }
});

test("reply bounds reserve the complete marker including multibyte text", () => {
  const body = markedCommandReply("😀".repeat(GITHUB_COMMENT_BODY_LIMIT), "123");
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(GITHUB_COMMENT_BODY_LIMIT);
  expect(body.endsWith("\n\n<!-- revu:command-reply:123 -->")).toBe(true);
});

test("retry schedule is 1m, 5m, 15m, hourly and sticks after 24h without replay", async () => {
  const f = await fixture();
  try {
    let posts = 0;
    f.opts.vcs.postIssueComment = async () => {
      posts++;
      throw new Error("offline");
    };
    await processPrCommand(f.opts, comment);
    for (const delay of [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]) {
      const receipt = f.state.getPrCommand(f.key);
      const due = Date.parse(receipt?.next_delivery_at ?? "");
      expect(due - (f.opts.now?.() ?? 0)).toBe(delay);
      await deliverCommand(f.opts, "123");
      expect(f.state.getPrCommand(f.key)?.delivery_attempts).toBe(posts);
      f.tick(delay);
      await deliverCommand(f.opts, "123");
    }
    f.tick(24 * 60 * 60_000);
    await deliverCommand(f.opts, "123");
    expect(f.state.getPrCommand(f.key)?.stuck_at).not.toBeNull();
    expect(f.executions()).toBe(1);
    expect(f.writes).toEqual(["eyes"]);
  } finally {
    f.state.close();
  }
});

test("reconciliation failures advance backoff without changing the ambiguous POST timestamp", async () => {
  const f = await fixture();
  try {
    const post = f.opts.vcs.postIssueComment;
    if (!post) throw new Error("missing fake POST");
    f.opts.vcs.postIssueComment = async (ref, body) => {
      await post(ref, body);
      throw new Error("ambiguous POST timeout");
    };
    await processPrCommand(f.opts, comment);
    const attemptedAt = f.state.getPrCommand(f.key)?.reply_attempted_at;
    expect(attemptedAt).toEqual(expect.any(String));
    const since = new Date(Date.parse(attemptedAt ?? "") - 2 * 60_000).toISOString();
    const reconciliations: (string | undefined)[] = [];
    f.opts.vcs.listIssueComments = async (_ref, options) => {
      reconciliations.push(options?.since);
      throw new Error("reconciliation offline");
    };
    for (const delay of [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]) {
      const receipt = f.state.getPrCommand(f.key);
      expect(Date.parse(receipt?.next_delivery_at ?? "") - (f.opts.now?.() ?? 0)).toBe(delay);
      expect(receipt?.reply_attempted_at).toBe(attemptedAt);
      expect(receipt?.delivery_attempts).toBe(reconciliations.length + 1);
      f.tick(delay);
      setSystemTime(f.opts.now?.() ?? Date.now());
      await deliverCommand(f.opts, "123");
      expect(f.state.getPrCommand(f.key)?.reply_attempted_at).toBe(attemptedAt);
    }
    expect(f.state.getPrCommand(f.key)?.delivery_attempts).toBe(5);
    expect(reconciliations).toEqual(Array(4).fill(since));
    f.opts.vcs.listIssueComments = async (_ref, options) => {
      reconciliations.push(options?.since);
      return f.replies;
    };
    f.tick(60 * 60_000);
    await deliverCommand(f.opts, "123");
    expect(reconciliations).toEqual(Array(5).fill(since));
    expect(f.state.getPrCommand(f.key)?.reply_comment_id).toBe("999");
    expect(f.state.getPrCommand(f.key)?.reply_attempted_at).toBe(attemptedAt);
    expect(f.executions()).toBe(1);
    expect(f.replies).toHaveLength(1);
    expect(f.writes).toEqual(["eyes", "reply", "delete:7"]);
  } finally {
    setSystemTime();
    f.state.close();
  }
});

test("permanent rejection leaves eyes and actionable stuck state", async () => {
  const f = await fixture();
  try {
    f.opts.vcs.postIssueComment = async () => {
      throw new Error("HTTP 422 conversation locked");
    };
    await processPrCommand(f.opts, comment);
    await deliverCommand(f.opts, "123");
    expect(f.state.getPrCommand(f.key)).toMatchObject({
      reply_posted_at: null,
      stuck_at: expect.any(String),
      delivery_error: expect.stringContaining("re-arm"),
    });
    expect(f.writes).toEqual(["eyes"]);
    expect(f.executions()).toBe(1);
  } finally {
    f.state.close();
  }
});

test("capped reaction listing keeps cleanup pending until bot eyes can be confirmed", async () => {
  const f = await fixture();
  try {
    f.opts.vcs.addIssueCommentReaction = async () => undefined;
    const reactions = Array.from({ length: 100 }, (_, i) => ({
      id: String(i + 100),
      user: { login: `human-${i}` },
    }));
    reactions.push({ id: "7", user: { login: "revu[bot]" } });
    f.opts.vcs.listIssueCommentReactions = async () => reactions.slice(0, 100);
    await processPrCommand(f.opts, comment);
    const eyesKey = { ...f.key, content: "eyes" as const };
    expect(f.state.getPrCommandReaction(eyesKey)).toMatchObject({
      reaction_id: null,
      removed_at: null,
      last_error: expect.stringContaining("100-item cap"),
    });
    expect(f.state.getPrCommand(f.key)).toMatchObject({
      reply_posted_at: expect.any(String),
      acked_at: null,
    });
    expect(f.state.listPendingPrCommands("o/r", 1)).toContainEqual(
      expect.objectContaining({ comment_id: "123" }),
    );
    expect(f.writes).toEqual(["reply"]);
    // Polling must retain the cleanup obligation, without replaying the command.
    await processPrCommands(f.opts);
    expect(f.state.getPrCommand(f.key)?.acked_at).toBeNull();
    expect(f.writes).toEqual(["reply"]);
    // Once a bounded listing includes the bot, adopt and delete only its eyes.
    f.opts.vcs.listIssueCommentReactions = async (_ref, _id, { content }) =>
      content === "eyes" ? reactions.slice(2) : [];
    const next = Date.parse(f.state.getPrCommand(f.key)?.next_delivery_at ?? "");
    f.opts.now = () => next;
    await processPrCommands(f.opts);
    expect(f.state.getPrCommandReaction(eyesKey)).toMatchObject({
      reaction_id: "7",
      removed_at: expect.any(String),
      last_error: null,
    });
    expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
    expect(f.writes).toEqual(["reply", "delete:7"]);
    expect(f.executions()).toBe(1);
  } finally {
    f.state.close();
  }
});

for (const { repo, pr } of [
  ...[401, 403, 404, 410, 422].map((pr) => ({ repo: "o/r", pr })),
  { repo: "owner/permissions", pr: 7 },
]) {
  for (const phase of ["post", "reconcile"]) {
    test(`transient ${phase} error containing ${repo} PR #${pr} retries without execution replay`, async () => {
      const f = await fixture();
      try {
        f.opts.ref.repo = repo;
        f.opts.ref.number = pr;
        const key = { ...f.key, repo, pr };
        const post = f.opts.vcs.postIssueComment;
        if (!post) throw new Error("missing fake POST");
        f.opts.vcs.postIssueComment = async () => {
          throw new Error(
            phase === "post"
              ? `gh api repos/${repo}/issues/${pr}/comments --method POST --input - failed: connection reset`
              : "connection reset",
          );
        };
        await processPrCommand(f.opts, comment);
        if (phase === "reconcile") {
          f.tick(60_000);
          f.opts.vcs.listIssueComments = async () => {
            throw new Error(
              `gh api --method GET repos/${repo}/issues/${pr}/comments --paginate failed: connection reset`,
            );
          };
          await deliverCommand(f.opts, "123");
          f.opts.vcs.listIssueComments = async () => f.replies;
        }
        expect(f.state.getPrCommand(key)).toMatchObject({
          stuck_at: null,
          reply_posted_at: null,
          next_delivery_at: expect.any(String),
          delivery_error: expect.stringContaining("connection reset"),
        });
        expect(f.state.getPrCommandReaction({ ...key, content: "eyes" })?.removed_at).toBeNull();
        f.opts.vcs.postIssueComment = post;
        const due = Date.parse(f.state.getPrCommand(key)?.next_delivery_at ?? "");
        f.tick(due - (f.opts.now?.() ?? 0));
        await deliverCommand(f.opts, "123");
        expect(f.state.getPrCommand(key)).toMatchObject({
          stuck_at: null,
          reply_posted_at: expect.any(String),
          acked_at: expect.any(String),
        });
        expect(f.executions()).toBe(1);
        expect(f.replies).toHaveLength(1);
        expect(f.writes).toEqual(["eyes", "reply", "delete:7"]);
      } finally {
        f.state.close();
      }
    });
  }
}

for (const status of [401, 403, 404, 410, 422]) {
  for (const structured of [true, false]) {
    test(`permanent ${structured ? "structured" : "HTTP diagnostic"} status ${status} stops delivery`, async () => {
      const f = await fixture();
      try {
        f.opts.vcs.postIssueComment = async () => {
          throw structured
            ? Object.assign(new Error("request rejected"), { status })
            : new Error(`gh: request rejected (HTTP ${status})`);
        };
        await processPrCommand(f.opts, comment);
        expect(f.state.getPrCommand(f.key)).toMatchObject({
          stuck_at: expect.any(String),
          reply_posted_at: null,
          delivery_error: expect.stringContaining("re-arm"),
        });
        const error = f.state.getPrCommand(f.key)?.delivery_error;
        expect(error).toContain("Issues:write");
        expect(error).toContain("unlock the conversation");
        expect(f.writes).toEqual(["eyes"]);
      } finally {
        f.state.close();
      }
    });
  }
}

test("reaction listing failures keep cleanup pending and never delete human eyes", async () => {
  const f = await fixture();
  try {
    f.opts.vcs.addIssueCommentReaction = async () => undefined;
    f.opts.vcs.listIssueCommentReactions = async () => {
      throw new Error("listing offline");
    };
    await processPrCommand(f.opts, comment);
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.last_error).toContain(
      "listing offline",
    );
    f.opts.vcs.listIssueCommentReactions = async () => [{ id: "human", user: { login: "human" } }];
    const next = Date.parse(f.state.getPrCommand(f.key)?.next_delivery_at ?? "");
    f.opts.now = () => next;
    await processPrCommands(f.opts);
    expect(f.writes).toEqual(["reply"]);
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).not.toBeNull();
    expect(f.executions()).toBe(1);
  } finally {
    f.state.close();
  }
});

test("cleanup failure retries on polling cycle without re-acknowledgement or execution", async () => {
  const f = await fixture();
  try {
    f.opts.vcs.deleteIssueCommentReaction = async () => {
      throw new Error("offline");
    };
    await processPrCommand(f.opts, comment);
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.last_error).toContain("offline");
    f.opts.vcs.deleteIssueCommentReaction = async () => {
      f.writes.push("missing");
      return "missing";
    };
    const next = Date.parse(f.state.getPrCommand(f.key)?.next_delivery_at ?? "");
    f.opts.now = () => next;
    await processPrCommands(f.opts);
    expect(f.writes).toEqual(["eyes", "reply", "missing"]);
    expect(f.executions()).toBe(1);
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.last_error).toBeNull();
  } finally {
    f.state.close();
  }
});
