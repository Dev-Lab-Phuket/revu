import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { buildCommandHost } from "../src/feedback/command-host.ts";
import * as routing from "../src/runner/routing.ts";
import { StateDb } from "../src/state/db.ts";
import type { PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { WEBHOOK_SHUTDOWN_REPLY, executeWebhook } from "../src/webhook/execution.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const now = Date.parse("2026-10-29T12:00:00Z");
const key = { repo: "o/r", pr: 1, comment_id: "123" };

afterEach(() => setSystemTime());

async function executionFixture() {
  setSystemTime(now);
  const state = await StateDb.open(":memory:");
  const at = new Date(now).toISOString();
  let time = now;
  const effects: string[] = [];
  const construct = spyOn(routing, "createRunner").mockImplementation(() => {
    throw new Error("Runner forbidden");
  });
  const provider = {
    prInfo: async () => pr,
    getIssueComment: async () => ({
      id: key.comment_id,
      body: "@revu review",
      author: { login: "owner", type: "User" },
      author_association: "OWNER",
      created_at: at,
      updated_at: at,
    }),
    postIssueComment: async (_ref: unknown, body: string) => {
      effects.push(body);
      return checkedBotReply("999", body, at);
    },
    listIssueCommentReactions: async () => [],
    addIssueCommentReaction: async (_ref: unknown, _id: string, content: string) => {
      effects.push(content);
      return { id: "5" };
    },
    deleteIssueCommentReaction: async () => {
      effects.push("delete");
      return "deleted";
    },
  } as unknown as VcsProvider;
  state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
  state.admitWebhookDelivery(
    {
      ...key,
      delivery_id: "d",
      event: "issue_comment",
      actor: "owner",
      command: "review",
      body_digest: "c".repeat(64),
      created_at: at,
      received_at: at,
    },
    { status: "pending_ack" },
  );
  expect(
    state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: at }),
  ).not.toBeNull();
  state.transitionWebhookDelivery({
    ...webhookClaimFence(state.getWebhookDelivery("d")),
    delivery_id: "d",
    owner: "worker",
    status: "queued",
    now: at,
  });
  const claim = (claimTime = time) => {
    const delivery = state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "execution",
      now: new Date(claimTime).toISOString(),
    });
    if (!delivery) throw new Error("missing execution claim");
    return delivery;
  };
  const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
  const repo = config.repos[0];
  if (!repo) throw new Error("missing repo");
  const context = {
    owner: "worker",
    signal: new AbortController().signal,
    owns: () => state.ownsWebhookWorker("worker"),
  };
  return {
    state,
    effects,
    provider,
    context,
    claim,
    construct,
    options: {
      mode: "ack-only" as const,
      state,
      now: () => time,
      host: { config, repo, repoPath: ".", provider, state, expectedBotLogin: "revu[bot]" },
    },
    advance: (ms = 3_600_000) => {
      time += ms;
      setSystemTime(time);
    },
    close: () => {
      construct.mockRestore();
      state.close();
    },
  };
}
const pr: PrInfo = {
  repo: "o/r",
  number: 1,
  author: "owner",
  head_sha: "a".repeat(40),
  base_sha: "b".repeat(40),
  base_ref: "main",
  head_ref: "feature",
};

for (const state of ["CLOSED", "MERGED"] as const) {
  test(`execute refuses a live ${state} PR without constructing Runner`, async () => {
    const f = await executionFixture();
    try {
      f.provider.prInfo = async () => ({ ...pr, state });
      await executeWebhook({ ...f.options, mode: "execute" }, f.claim(), f.context);
      expect(f.state.getPrCommand(key)?.status).toBe("refused");
      expect(f.state.getPrCommand(key)?.reply).toContain("PR is no longer open; not run.");
      expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      expect(f.construct).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
}

test("missing PR state retries metadata and expires without blaming capacity", async () => {
  const f = await executionFixture();
  try {
    const delivery = f.claim();
    expect(
      f.state.recordWebhookHead({
        ...webhookClaimFence(delivery),
        delivery_id: "d",
        owner: "worker",
        head: pr.head_sha,
      }),
    ).toBe(true);
    await executeWebhook({ ...f.options, mode: "execute" }, delivery, f.context);
    expect(f.state.getWebhookDelivery("d")).toMatchObject({
      status: "deferred",
      retry_phase: "metadata",
      attempts: 1,
      next_attempt_at: new Date(now + 30_000).toISOString(),
      last_error: "PR_METADATA_UNAVAILABLE",
    });
    expect(f.state.getPrCommand(key)).toBeNull();
    expect(f.effects).toEqual([]);
    f.advance(86_400_000);
    await executeWebhook({ ...f.options, mode: "execute" }, f.claim(), f.context);
    const receipt = f.state.getPrCommand(key);
    expect(receipt?.status).toBe("failed");
    expect(receipt?.reply).toContain("PR metadata unavailable");
    expect(receipt?.reply).not.toContain("capacity");
    expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
    expect(f.construct).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

test("fresh CLOSED metadata after a metadata retry still refuses as non-open", async () => {
  const f = await executionFixture();
  try {
    await executeWebhook({ ...f.options, mode: "execute" }, f.claim(), f.context);
    expect(f.state.getWebhookDelivery("d")?.retry_phase).toBe("metadata");
    f.advance();
    f.provider.prInfo = async () => ({ ...pr, state: "CLOSED" });
    await executeWebhook({ ...f.options, mode: "execute" }, f.claim(), f.context);
    expect(f.state.getPrCommand(key)).toMatchObject({
      status: "refused",
      reply: expect.stringContaining("PR is no longer open; not run."),
    });
  } finally {
    f.close();
  }
});

test("missing PR state transition rejects a stale generation without writing retry evidence", async () => {
  const f = await executionFixture();
  try {
    const delivery = f.claim();
    await expect(
      executeWebhook(
        { ...f.options, mode: "execute" },
        {
          ...delivery,
          claim_generation: delivery.claim_generation - 1,
        },
        f.context,
      ),
    ).rejects.toThrow("Webhook execution transition rejected");
    expect(f.state.getWebhookDelivery("d")).toMatchObject({
      status: "running",
      retry_phase: "execution",
      last_error: null,
    });
    expect(f.state.getPrCommand(key)).toBeNull();
    expect(f.effects).toEqual([]);
  } finally {
    f.close();
  }
});

test("newer spend command is refused in favor of an older deferred command", async () => {
  const f = await executionFixture();
  try {
    f.provider.prInfo = async () => ({ ...pr, state: "OPEN" });
    f.state.admitWebhookDelivery(
      {
        ...key,
        delivery_id: "older",
        comment_id: "100",
        event: "issue_comment",
        actor: "owner",
        command: "ultrareview",
        body_digest: "a".repeat(64),
        created_at: new Date(now - 1000).toISOString(),
        received_at: new Date(now).toISOString(),
      },
      { status: "pending_ack" },
    );
    expect(
      f.state.claimWebhookDelivery({
        delivery_id: "older",
        owner: "worker",
        lane: "ack",
        now: new Date(now).toISOString(),
      }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("older")),
      delivery_id: "older",
      owner: "worker",
      status: "queued",
      now: new Date(now).toISOString(),
    });
    expect(
      f.state.claimWebhookDelivery({
        delivery_id: "older",
        owner: "worker",
        lane: "execution",
        now: new Date(now).toISOString(),
      }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("older")),
      delivery_id: "older",
      owner: "worker",
      status: "deferred",
      phase: "execution",
      now: new Date(now).toISOString(),
    });
    const delivery = f.claim();
    await executeWebhook({ ...f.options, mode: "execute" }, delivery, f.context);
    expect(f.state.getPrCommand(key)?.reply).toContain("already queued (comment #100)");
    expect(f.construct).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

for (const sameTime of [false, true]) {
  test(`reverse arrival persists spend refusal after oldest completes (${sameTime ? "numeric ID tie" : "creation time"})`, async () => {
    const f = await serviceFixture();
    setSystemTime(f.clock.now());
    const older = {
      ...f.comment,
      id: "9",
      created_at: sameTime ? f.at : new Date(Date.parse(f.at) - 1000).toISOString(),
    };
    const newer = { ...f.comment, id: "10" };
    f.provider.getIssueComment = async (_ref, id) => (id === older.id ? older : newer);
    const context = {
      owner: "worker",
      signal: new AbortController().signal,
      owns: () => f.state.ownsWebhookWorker("worker"),
    };
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repo");
    const options = {
      mode: "execute" as const,
      state: f.state,
      now: () => f.clock.now(),
      host: {
        config: f.config,
        repo,
        repoPath: ".",
        provider: f.provider,
        state: f.state,
        deps: {
          runner: f.runner,
          review: async (
            input: Parameters<NonNullable<import("../src/cli/poll.ts").PollDeps["review"]>>[0],
          ) => {
            if (!input.runner || !input.wrapRunner) throw new Error("missing bound runner");
            await input
              .wrapRunner(input.runner, "a".repeat(40))
              .run({ agent: "reviewer", prompt: "", cwd: "." });
            return { exitCode: 0, text: "", posted: true, findings: 0, inline: 0, overflow: 0 };
          },
        },
      },
    };
    try {
      // Acknowledge the newer delivery before the older delivery even exists.
      for (const comment of [newer, older]) {
        f.state.admitWebhookDelivery(
          {
            ...f.key,
            comment_id: comment.id,
            delivery_id: comment.id,
            event: "issue_comment",
            actor: "owner",
            command: "review",
            body_digest: "c".repeat(64),
            created_at: comment.created_at,
            received_at: f.at,
          },
          { status: "pending_ack" },
        );
        expect(
          f.state.claimWebhookDelivery({ delivery_id: comment.id, lane: "ack", owner: "worker", now: f.at }),
        ).not.toBeNull();
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery(comment.id)),
          delivery_id: comment.id,
          owner: "worker",
          status: "queued",
          now: f.at,
        });
      }
      expect(f.state.getWebhookDelivery(newer.id)?.spend_blocked_by).toBeNull();
      const first = f.state.claimWebhookDelivery({
        delivery_id: older.id,
        lane: "execution",
        owner: "worker",
        now: f.at,
      });
      if (!first) throw new Error("missing oldest claim");
      await executeWebhook(options, first, context);
      expect(f.state.getWebhookDelivery(older.id)?.status).toBe("done");
      expect(f.state.getPrCommand({ ...f.key, comment_id: older.id })?.status).toBe("completed");
      expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
      const second = f.state.claimWebhookDelivery({
        delivery_id: newer.id,
        lane: "execution",
        owner: "worker",
        now: f.at,
      });
      if (!second) throw new Error("missing newer claim");
      await executeWebhook(options, second, context);
      expect(f.state.getPrCommand({ ...f.key, comment_id: newer.id })).toMatchObject({
        status: "refused",
        reply: expect.stringContaining("already queued (comment #9)"),
      });
      expect(f.state.getWebhookDelivery(newer.id)?.status).toBe("done");
      expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
    } finally {
      f.state.close();
    }
  });
}

test("24h PR read outage finishes failed using the trusted acknowledgement head", async () => {
  const f = await executionFixture();
  try {
    const delivery = f.claim();
    f.state.recordWebhookHead({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      head: pr.head_sha,
    });
    const row = f.state.getWebhookDelivery("d");
    if (!row) throw new Error("missing row");
    f.provider.prInfo = async () => {
      throw new Error("offline");
    };
    f.advance(86_400_000);
    await executeWebhook({ ...f.options, mode: "execute" }, row, f.context);
    expect(f.state.getPrCommand(key)?.status).toBe("failed");
    expect(f.state.getPrCommand(key)?.reply).toContain("Could not start within 24h");
    expect(f.state.getWebhookDelivery(delivery.delivery_id)?.status).toBe("done");
  } finally {
    f.close();
  }
});

test("execute posting-disabled refusal runs terminal lifecycle", async () => {
  const f = await executionFixture();
  try {
    f.options.host.repo.post = false;
    await executeWebhook({ ...f.options, mode: "execute" }, f.claim(), f.context);
    expect(f.state.getPrCommand(key)?.reply).toContain(
      "revu received `@revu review`; posting is disabled for this repository.",
    );
    expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
    expect(f.construct).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

for (const terminal of [false, true]) {
  test(`PR lookup failure ${terminal ? "does not gate terminal cleanup" : "defers undispatched execution"}`, async () => {
    const f = await executionFixture();
    try {
      const delivery = f.claim();
      if (terminal) {
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery("d")),
          delivery_id: "d",
          owner: f.context.owner,
          ...key,
          command: "review",
          actor: "owner",
          target_head: pr.head_sha,
          body_digest: delivery.body_digest,
          claim_token: "t",
          created_at: delivery.created_at,
        });
        f.state.finishPrCommand({
          ...key,
          claim_token: "t",
          status: "refused",
          reply: "refused",
          result: "refused",
        });
      }
      f.provider.prInfo = async () => {
        throw new Error("SENSITIVE lookup failure");
      };
      await executeWebhook(f.options, delivery, f.context);
      const row = f.state.getWebhookDelivery("d");
      if (terminal) {
        expect(row?.status).toBe("done");
        expect(f.state.getPrCommand(key)?.acked_at).toBeTruthy();
        expect(f.effects).toContain("confused");
        expect(f.construct).not.toHaveBeenCalled();
        return;
      }
      expect(row?.status).toBe("deferred");
      expect(row?.retry_phase).toBe("metadata");
      expect(row?.next_attempt_at).toBe(new Date(now + 30_000).toISOString());
      expect(row?.last_error ?? "").not.toContain("SENSITIVE");
      expect(f.effects).toEqual([]);
      if (!terminal) expect(f.state.getPrCommand(key)).toBeNull();
      f.advance();
      f.provider.prInfo = async () => pr;
      await executeWebhook(f.options, f.claim(), f.context);
      expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      expect(f.construct).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
}

test("incomplete terminal receipt defers cleanup and retries without repeating confirmed effects", async () => {
  const f = await executionFixture();
  // Set the skew after the fixture, which resets the host clock to its date.
  setSystemTime(now - 2 * 86_400_000);
  let deletes = 0;
  try {
    f.state.recordPrCommandReactionIntent({ ...key, content: "eyes" });
    f.state.recordPrCommandReactionAdded({ ...key, content: "eyes", reaction_id: "4" });
    f.provider.deleteIssueCommentReaction = async () => {
      deletes++;
      if (deletes <= 1) throw new Error("offline");
      f.effects.push("delete");
      return "deleted";
    };
    expect(Date.now()).toBe(now - 2 * 86_400_000);
    await executeWebhook(f.options, f.claim(), f.context);
    const receipt = f.state.getPrCommand(key);
    expect(receipt?.stuck_at).toBeNull();
    expect(receipt?.delivery_started_at).toBe(new Date(now).toISOString());
    expect(receipt?.reply_posted_at).toBe(new Date(now).toISOString());
    expect(receipt?.acked_at).toBeNull();
    expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
    expect(f.state.getPrCommand(key)?.next_delivery_at).toBeTruthy();
    const confirmed = [...f.effects];
    expect(confirmed).toHaveLength(2);
    f.advance();
    const host = buildCommandHost({ ...f.options.host, pr, now: f.options.now });
    await deliverCommand(host.opts, "123");
    f.advance();
    await deliverCommand(host.opts, "123");
    host.release();
    expect(f.effects).toEqual([...confirmed, "delete"]);
    expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
    expect(f.state.getPrCommand(key)?.acked_at).toBe(new Date(now + 3_600_000).toISOString());
    expect(f.construct).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

for (const phase of ["dispatched", "cleanup"] as const) {
  test(`${phase} recovery without a receipt fails with shutdown reply and never executes commands`, async () => {
    const f = await executionFixture();
    try {
      let delivery = f.claim();
      if (phase === "dispatched") {
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery("d")),
          ...key,
          delivery_id: "d",
          owner: "worker",
          command: "review",
          actor: delivery.actor,
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: delivery.created_at,
          claim_token: "dispatch",
        });
        f.state.markWebhookDispatched({
          prepared_head: "a".repeat(40),
          ...webhookClaimFence(f.state.getWebhookDelivery("d")),
          delivery_id: "d",
          owner: "worker",
          now: new Date(now).toISOString(),
        });
        const dispatched = f.state.getWebhookDelivery("d");
        if (!dispatched) throw new Error("missing dispatched delivery");
        delivery = dispatched;
        // Simulate historical loss of the receipt after dispatch, not invalid new dispatch.
        const raw = (f.state as unknown as { db: import("bun:sqlite").Database }).db;
        raw.run("DELETE FROM pr_commands WHERE comment_id = ?", [key.comment_id]);
      } else {
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("d")),
          delivery_id: "d",
          owner: "worker",
          status: "deferred",
          phase: "cleanup",
          now: new Date(now).toISOString(),
        });
        delivery = f.claim(now + 60_000);
      }
      await executeWebhook(f.options, delivery, f.context);
      expect(f.state.getPrCommand(key)?.status).toBe("failed");
      expect(f.state.getPrCommand(key)?.reply).toBe(
        `${WEBHOOK_SHUTDOWN_REPLY}\n\n<!-- revu:command-reply:123 -->`,
      );
      expect(f.effects).toEqual([`${WEBHOOK_SHUTDOWN_REPLY}\n\n<!-- revu:command-reply:123 -->`, "confused"]);
      expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      expect(f.construct).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
}

test("ack-only consumes receipt: eyes, exact refusal, confused, eyes removal; no Runner construction", async () => {
  setSystemTime(now);
  const state = await StateDb.open(":memory:");
  const construct = spyOn(routing, "createRunner").mockImplementation(() => {
    throw new Error("Runner forbidden");
  });
  const at = new Date(now).toISOString();
  const effects: string[] = [];
  const comment = {
    id: "123",
    body: "@revu review",
    author: { login: "owner", type: "User" },
    author_association: "OWNER",
    created_at: at,
    updated_at: at,
  };
  const replyStatuses: (string | undefined)[] = [];
  const deletedIds: string[] = [];
  const provider = {
    prInfo: async () => pr,
    getIssueComment: async () => comment,
    listIssueCommentReactions: async () => [],
    addIssueCommentReaction: async (_ref: unknown, _id: string, content: string) => {
      effects.push(content);
      return { id: content === "eyes" ? "4" : "5" };
    },
    postIssueComment: async (_ref: unknown, body: string) => {
      replyStatuses.push(state.getPrCommand({ repo: "o/r", pr: 1, comment_id: "123" })?.status);
      effects.push(body);
      return checkedBotReply("999", body, at);
    },
    deleteIssueCommentReaction: async (_ref: unknown, _id: string, reaction: string) => {
      deletedIds.push(reaction);
      effects.push("delete");
      return "deleted";
    },
  } as unknown as VcsProvider;
  const context = {
    owner: "worker",
    signal: new AbortController().signal,
    owns: () => state.ownsWebhookWorker("worker"),
  };
  const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
  try {
    state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
    state.admitWebhookDelivery(
      {
        delivery_id: "d",
        repo: "o/r",
        pr: 1,
        comment_id: "123",
        actor: "owner",
        command: "review",
        body_digest: "c".repeat(64),
        created_at: at,
        received_at: at,
        event: "issue_comment",
      },
      { status: "pending_ack" },
    );
    const ack = state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: at });
    expect(ack).not.toBeNull();
    if (!ack) throw new Error("missing acknowledgement claim");
    await acknowledgeWebhook(
      { state, vcs: provider, maxCommandAgeHours: 24, expectedBotLogin: "revu[bot]", now: () => now },
      ack,
      context,
    );
    const delivery = state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "execution",
      now: at,
    });
    if (!delivery) throw new Error("missing execution claim");
    const repo = config.repos[0];
    if (!repo) throw new Error("missing repository");
    const options = {
      mode: "ack-only" as const,
      state,
      now: () => now,
      host: { config, repo, repoPath: ".", provider, state, expectedBotLogin: "revu[bot]" },
    };
    await executeWebhook(options, delivery, context);
    expect(replyStatuses).toEqual(["refused"]);
    expect(deletedIds).toEqual(["4"]);
    expect(effects).toEqual([
      "eyes",
      "revu received `@revu review`; execution disabled (ack-only mode).\n\n<!-- revu:command-reply:123 -->",
      "confused",
      "delete",
    ]);
    expect(state.getWebhookDelivery("d")?.status).toBe("done");
    expect(state.getPrCommand({ repo: "o/r", pr: 1, comment_id: "123" })?.acked_at).toBeTruthy();
    expect(construct).not.toHaveBeenCalled();
    await executeWebhook(options, delivery, context);
    expect(effects).toHaveLength(4);
    expect(construct).not.toHaveBeenCalled();
  } finally {
    construct.mockRestore();
    state.close();
  }
});
