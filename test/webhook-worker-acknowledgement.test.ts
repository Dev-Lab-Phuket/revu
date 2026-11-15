import { afterEach, expect, setSystemTime, test } from "bun:test";
import { StateDb } from "../src/state/db.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import type { WebhookWorkContext } from "../src/webhook/worker.ts";

afterEach(() => setSystemTime());

const at = Date.parse("2026-10-29T12:00:00.000Z");
async function fixture(age = 0, body: string | null = "@revu review", priorReceipt?: boolean) {
  setSystemTime(at);
  const state = await StateDb.open(":memory:");
  if (priorReceipt !== undefined) pollReceipt(state, priorReceipt);
  state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: new Date(at).toISOString() });
  const input = {
    delivery_id: "d",
    event: "issue_comment",
    repo: "o/r",
    pr: 1,
    comment_id: "123",
    actor: "human",
    command: "review" as const,
    body_digest: "a".repeat(64),
    created_at: new Date(at - age).toISOString(),
    received_at: new Date(at).toISOString(),
  };
  state.admitWebhookDelivery(input, { status: "pending_ack" });
  const delivery = state.claimWebhookDelivery({
    delivery_id: "d",
    owner: "worker",
    lane: "ack",
    now: new Date(at).toISOString(),
  });
  if (!delivery) throw new Error("missing claim");
  const effects: string[] = [];
  const vcs = {
    getIssueComment: async () =>
      body === null
        ? null
        : {
            id: "123",
            body,
            author: { login: "human", type: "User" },
            created_at: input.created_at,
            updated_at: input.created_at,
          },
    prInfo: async () => ({
      repo: "o/r",
      number: 1,
      author: "other",
      head_sha: "b".repeat(40),
      base_sha: "c".repeat(40),
      base_ref: "main",
      head_ref: "branch",
    }),
    collaboratorPermission: async () => "write",
    listIssueCommentReactions: async () => [],
    addIssueCommentReaction: async () => {
      expect(
        state.getPrCommandReaction({ repo: "o/r", pr: 1, comment_id: "123", content: "eyes" })?.intent_at,
      ).toBeTruthy();
      effects.push("eyes");
      return { id: "9" };
    },
  } as unknown as VcsProvider;
  const context: WebhookWorkContext = {
    owner: "worker",
    signal: new AbortController().signal,
    owns: () => state.ownsWebhookWorker("worker"),
  };
  const run = () =>
    acknowledgeWebhook(
      { state, vcs, maxCommandAgeHours: 24, now: () => at, expectedBotLogin: "revu[bot]" },
      delivery,
      context,
    );
  return { state, delivery, effects, vcs, run };
}

function pollReceipt(state: StateDb, terminal = false) {
  const key = { repo: "o/r", pr: 1, comment_id: "123" };
  expect(
    state.claimPrCommand({
      ...key,
      command: "review",
      actor: "human",
      target_head: "b".repeat(40),
      body_digest: "a".repeat(64),
      created_at: new Date(at).toISOString(),
      claim_token: "poll-claim",
    }),
  ).toBe(true);
  if (terminal)
    state.finishPrCommand({ ...key, claim_token: "poll-claim", status: "completed", reply: "Completed" });
  return key;
}

for (const status of ["expired", "cancelled", "untrusted"] as const)
  for (const terminal of [false, true])
    test(`ack CAS preserves ${terminal ? "terminal" : "claimed"} receipt over ${status}`, async () => {
      const f = await fixture(86_400_001, "@revu review", terminal);
      try {
        const key = { repo: "o/r", pr: 1, comment_id: "123" };
        f.state.recordPrCommandReactionIntent({ ...key, content: "eyes" });
        f.state.recordPrCommandReactionAdded({ ...key, content: "eyes", reaction_id: "own-eyes" });
        const receipt = f.state.getPrCommand(key);
        const reaction = f.state.getPrCommandReaction({ ...key, content: "eyes" });
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(f.state.getWebhookDelivery("d")),
            delivery_id: "d",
            owner: "other",
            status,
            now: new Date(at).toISOString(),
          }),
        ).toBe(false);
        expect(f.state.getWebhookDelivery("d")?.status).toBe("running");
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(f.state.getWebhookDelivery("d")),
            delivery_id: "d",
            owner: "worker",
            status,
            now: new Date(at).toISOString(),
          }),
        ).toBe(true);
        expect(f.state.getWebhookDelivery("d")).toMatchObject({
          status: "superseded",
          worker_owner: null,
          next_attempt_at: null,
          acknowledged_at: null,
        });
        expect(f.state.getPrCommand(key)).toEqual(receipt);
        expect(f.state.getPrCommandReaction({ ...key, content: "eyes" })).toEqual(reaction);
      } finally {
        f.state.close();
      }
    });

test("delayed expired acknowledgement yields to polling receipt without effects", async () => {
  const f = await fixture(86_400_001, "@revu review", false);
  try {
    const key = { repo: "o/r", pr: 1, comment_id: "123" };
    const receipt = f.state.getPrCommand(key);
    f.vcs.getIssueComment = async () => {
      throw new Error("receipt needs no live reads");
    };
    await f.run();
    expect(f.state.getWebhookDelivery("d")).toMatchObject({
      status: "superseded",
      worker_owner: null,
      next_attempt_at: null,
    });
    expect(f.state.getPrCommand(key)).toEqual(receipt);
    expect(f.effects).toEqual([]);
  } finally {
    f.state.close();
  }
});

for (const status of ["cancelled", "untrusted"] as const)
  test(`poll claim during ${status} lookup leaves retirement to acknowledgement`, async () => {
    const f = await fixture();
    const key = { repo: "o/r", pr: 1, comment_id: "123" };
    const claims: boolean[] = [];
    try {
      f.vcs.getIssueComment = async () => {
        claims.push(
          f.state.claimPrCommand({
            ...key,
            command: "review",
            actor: "human",
            target_head: "b".repeat(40),
            body_digest: "a".repeat(64),
            created_at: new Date(at).toISOString(),
            claim_token: "poll",
          }),
        );
        return status === "cancelled"
          ? null
          : {
              id: "123",
              body: "@revu review",
              author: { login: "human", type: "Bot" },
              author_association: "NONE",
              created_at: new Date(at).toISOString(),
              updated_at: new Date(at).toISOString(),
            };
      };
      let cleanups = 0;
      f.vcs.listIssueCommentReactions = async () => {
        cleanups++;
        return [{ id: "own-eyes", user: { login: "revu[bot]" } }];
      };
      f.vcs.deleteIssueCommentReaction = async () => {
        cleanups++;
        return "deleted";
      };
      await f.run();
      expect(claims).toEqual([false]);
      expect(cleanups).toBe(0);
      expect(f.state.getWebhookDelivery("d")?.status).toBe(status);
      expect(f.state.getPrCommand(key)).toBeNull();
      expect(f.state.getPrCommandReaction({ ...key, content: "eyes" })).toBeNull();
      expect(f.effects).toEqual([]);
    } finally {
      f.state.close();
    }
  });

for (const age of [86_399_999, 86_400_000, 86_400_001]) {
  test(`command age ${age} respects strict older-than boundary`, async () => {
    const f = await fixture(age);
    try {
      await f.run();
      expect(f.state.getWebhookDelivery("d")?.status).toBe(age > 86_400_000 ? "expired" : "queued");
      expect(f.effects).toEqual(age > 86_400_000 ? [] : ["eyes"]);
      expect(f.state.getPrCommand({ repo: "o/r", pr: 1, comment_id: "123" })).toBeNull();
    } finally {
      f.state.close();
    }
  });
}
for (const body of [null, "removed", "@revu ignore", "@revu review extra", "x".repeat(8193)]) {
  test(`deleted or changed command cancels silently (${body === null ? "missing" : body.length})`, async () => {
    const f = await fixture(0, body);
    try {
      await f.run();
      expect(f.state.getWebhookDelivery("d")?.status).toBe("cancelled");
      expect(f.effects).toEqual([]);
    } finally {
      f.state.close();
    }
  });
}
for (const authorType of ["User", "Bot"]) {
  test(`definite authorization denial rejects ${authorType} without eyes or queueing`, async () => {
    const f = await fixture();
    const lookup = f.vcs.getIssueComment;
    if (!lookup) throw new Error("missing comment lookup");
    f.vcs.getIssueComment = async (ref, id) => {
      const comment = await lookup(ref, id);
      return comment ? { ...comment, author: { ...comment.author, type: authorType } } : null;
    };
    f.vcs.collaboratorPermission = async () => (authorType === "Bot" ? "write" : "read");
    try {
      await f.run();
      expect(f.state.getWebhookDelivery("d")?.status).toBe("untrusted");
      expect(f.effects).toEqual([]);
      expect(
        f.state.getPrCommandReaction({ repo: "o/r", pr: 1, comment_id: "123", content: "eyes" }),
      ).toBeNull();
    } finally {
      f.state.close();
    }
  });
}

for (const status of [401, 403, 500]) {
  test(`live read HTTP ${status} remains deferred, never untrusted`, async () => {
    const f = await fixture();
    try {
      f.vcs.getIssueComment = async () => {
        throw Object.assign(new Error("read unavailable"), { status });
      };
      await f.run();
      expect(f.state.getWebhookDelivery("d")?.status).toBe("deferred");
      expect(f.state.getWebhookDelivery("d")?.last_error).toContain("read");
    } finally {
      f.state.close();
    }
  });
}

test("ownership loss during permission lookup prevents acknowledgement writes", async () => {
  const f = await fixture();
  let entered!: () => void;
  const pendingLookup = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let resolvePermission!: (permission: import("../src/vcs/provider.ts").CollaboratorPermission) => void;
  f.vcs.collaboratorPermission = () => {
    entered();
    return new Promise((resolve) => {
      resolvePermission = resolve;
    });
  };
  try {
    const pending = f.run();
    await pendingLookup;
    expect(
      f.state.acquireServiceLease({
        name: "webhook-worker",
        owner: "replacement",
        now: "2099-01-01T00:00:00Z",
      }),
    ).toBe(true);
    const before = f.state.getWebhookDelivery("d");
    resolvePermission("write");
    await pending;
    expect(f.effects).toEqual([]);
    expect(f.state.getWebhookDelivery("d")).toEqual(before);
    expect(
      f.state.getPrCommandReaction({ repo: "o/r", pr: 1, comment_id: "123", content: "eyes" }),
    ).toBeNull();
    expect(f.state.ownsWebhookWorker("replacement")).toBe(true);
  } finally {
    f.state.close();
  }
});

test("eyes transport failure still queues authorized delivery", async () => {
  const f = await fixture();
  f.vcs.addIssueCommentReaction = async () => {
    throw new Error("offline");
  };
  try {
    await f.run();
    expect(f.state.getWebhookDelivery("d")?.status).toBe("queued");
  } finally {
    f.state.close();
  }
});
test("permission lookup failure persists first retry without eyes", async () => {
  const f = await fixture();
  f.vcs.collaboratorPermission = async () => {
    throw new Error("sensitive provider detail");
  };
  try {
    await f.run();
    const row = f.state.getWebhookDelivery("d");
    expect(row?.status).toBe("deferred");
    expect(row?.retry_phase).toBe("authorization");
    expect(row?.next_attempt_at).toBe(new Date(at + 30_000).toISOString());
    expect(row?.last_error).toBe("Live command authorization unavailable");
    expect(f.effects).toEqual([]);
  } finally {
    f.state.close();
  }
});
