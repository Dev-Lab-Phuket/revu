import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as routing from "../src/runner/routing.ts";
import { StateDb } from "../src/state/db.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const at = "2026-10-01T00:00:00.000Z";
const raw = "2026-10-01T00:00:00Z";
const receipt = {
  repo: "owner/repo",
  pr: 1,
  comment_id: "9",
  command: "review",
  actor: "owner",
  target_head: "a".repeat(40),
  body_digest: "b".repeat(64),
  created_at: raw,
  claim_token: "poll-claim",
};

for (const [pollId, webhookId, winner] of [
  ["9", "10", "9"],
  ["10", "9", "10"],
] as const) {
  test(`same-second claimed poll ${pollId} blocks webhook ${webhookId} regardless of numeric ID`, async () => {
    const f = await webhookWorkerFixture();
    try {
      f.state.claimPrCommand({ ...receipt, comment_id: pollId });
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      f.delivery(webhookId, { created_at: raw });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: webhookId, lane: "ack", owner: "worker", now: at }),
      ).not.toBeNull();
      expect(f.state.getWebhookDelivery(webhookId)?.spend_blocked_by).toBe(winner === pollId ? pollId : null);
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery(webhookId)),
        delivery_id: webhookId,
        owner: "worker",
        now: at,
        status: "queued",
      });
      expect(f.state.firstWebhookSpend(receipt)?.comment_id).toBe(winner);
      expect(f.state.getPrCommand({ ...receipt, comment_id: pollId })?.created_at).toBe(at);
    } finally {
      await f.close();
    }
  });
}

test("existing mixed timestamps normalize on reopen without changing receipt lifecycle", async () => {
  const f = await webhookWorkerFixture();
  try {
    f.state.claimPrCommand(receipt);
    f.delivery("10");
    const db = new Database(f.env.REVU_STATE_PATH);
    try {
      db.run("UPDATE pr_commands SET created_at = ?", [raw]);
      db.run("UPDATE webhook_deliveries SET created_at = ?", ["2026-10-01T01:00:00+01:00"]);
    } finally {
      db.close();
    }
    const before = f.state.getPrCommand(receipt);
    if (!before) throw new Error("missing poll receipt");
    for (let reopen = 0; reopen < 2; reopen++) {
      const state = await StateDb.open(f.env.REVU_STATE_PATH);
      try {
        expect(state.getPrCommand(receipt)).toEqual({ ...before, created_at: at });
        expect(state.getWebhookDelivery("10")?.created_at).toBe(at);
        state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
        if (reopen === 0) {
          expect(
            state.claimWebhookDelivery({ delivery_id: "10", lane: "ack", owner: "worker", now: at }),
          ).not.toBeNull();
          state.transitionWebhookDelivery({
            ...webhookClaimFence(state.getWebhookDelivery("10")),
            delivery_id: "10",
            owner: "worker",
            now: at,
            status: "queued",
          });
        }
        expect(state.firstWebhookSpend(receipt)?.comment_id).toBe("9");
        expect(state.getWebhookDelivery("10")?.spend_blocked_by).toBe("9");
      } finally {
        state.close();
      }
    }
  } finally {
    await f.close();
  }
});

for (const dispatched of [false, true]) {
  test(`delayed older webhook retains arbitration only if the newer ${dispatched ? "dispatched" : "running"} webhook dispatched before completion`, async () => {
    const f = await serviceFixture();
    const construct = spyOn(routing, "createRunner").mockImplementation(() => {
      throw new Error("Runner forbidden");
    });
    try {
      const repo = f.config.repos[0];
      if (!repo) throw new Error("missing repository");
      f.state.admitWebhookDelivery(
        {
          delivery_id: "newer",
          repo: f.key.repo,
          pr: f.key.pr,
          comment_id: "124",
          event: "issue_comment",
          actor: "owner",
          command: "review",
          body_digest: "c".repeat(64),
          created_at: "2026-10-01T00:01:00Z",
          received_at: f.at,
        },
        { status: "pending_ack" },
      );
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "newer", owner: "worker", lane: "ack", now: f.at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("newer")),
        delivery_id: "newer",
        owner: "worker",
        status: "queued",
        now: f.at,
      });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "newer", owner: "worker", lane: "execution", now: f.at }),
      ).not.toBeNull();
      f.state.claimWebhookPrCommand({
        ...webhookClaimFence(f.state.getWebhookDelivery("newer")),
        delivery_id: "newer",
        owner: "worker",
        repo: f.key.repo,
        pr: f.key.pr,
        comment_id: "124",
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "newer-claim",
      });
      if (dispatched)
        f.state.markWebhookDispatched({
          prepared_head: "a".repeat(40),
          ...webhookClaimFence(f.state.getWebhookDelivery("newer")),
          delivery_id: "newer",
          owner: "worker",
          now: f.at,
        });
      f.enqueue();
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("d")),
        delivery_id: "d",
        owner: "worker",
        status: "queued",
        now: f.at,
      });
      f.state.finishPrCommand({
        repo: f.key.repo,
        pr: f.key.pr,
        comment_id: "124",
        claim_token: "newer-claim",
        status: "completed",
        reply: "Completed",
      });
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("newer")),
        delivery_id: "newer",
        owner: "worker",
        status: "done",
        now: f.at,
      });
      const delivery = f.state.claimWebhookDelivery({
        delivery_id: "d",
        owner: "worker",
        lane: "execution",
        now: f.at,
      });
      if (!delivery) throw new Error("missing execution claim");
      await executeWebhook(
        {
          mode: "execute",
          state: f.state,
          now: f.clock.now,
          host: {
            config: f.config,
            repo,
            repoPath: ".",
            provider: f.provider,
            state: f.state,
            expectedBotLogin: "revu[bot]",
          },
        },
        delivery,
        {
          owner: "worker",
          signal: new AbortController().signal,
          owns: () => f.state.ownsWebhookWorker("worker"),
        },
      );
      expect(f.state.getPrCommand(f.key)?.status).toBe(dispatched ? "refused" : "failed");
      if (dispatched) {
        expect(f.state.getPrCommand(f.key)?.reply).toContain("already queued (comment #124)");
        expect(construct).not.toHaveBeenCalled();
      } else {
        expect(f.state.getPrCommand(f.key)?.reply).not.toContain("already queued");
        expect(f.state.commandSpendBlocker(f.key)).toBeNull();
      }
      expect(f.effects).toEqual(dispatched ? ["reply", "confused"] : ["eyes", "reply", "confused", "delete"]);
    } finally {
      construct.mockRestore();
      f.state.close();
    }
  });
}

test("newer poll blocker survives polling completion before older webhook execution", async () => {
  const f = await serviceFixture();
  const construct = spyOn(routing, "createRunner").mockImplementation(() => {
    throw new Error("Runner forbidden");
  });
  const poll = { ...receipt, repo: f.key.repo, pr: f.key.pr, created_at: "2026-10-01T00:01:00Z" };
  const context = {
    owner: "worker",
    signal: new AbortController().signal,
    owns: () => f.state.ownsWebhookWorker("worker"),
  };
  try {
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repository");
    f.state.claimPrCommand(poll);
    f.enqueue();
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      status: "queued",
      now: f.at,
    });
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...poll, now: f.at })).toBe(true);
    f.state.finishPrCommand({ ...poll, status: "completed" });
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "execution",
      now: f.at,
    });
    if (!delivery) throw new Error("missing execution claim");
    await executeWebhook(
      {
        mode: "execute",
        state: f.state,
        now: f.clock.now,
        host: {
          config: f.config,
          repo,
          repoPath: ".",
          provider: f.provider,
          state: f.state,
          expectedBotLogin: "revu[bot]",
        },
      },
      delivery,
      context,
    );
    expect(f.state.getPrCommand(f.key)?.status).toBe("refused");
    expect(f.state.getPrCommand(f.key)?.reply).toContain("already queued (comment #9)");
    expect(f.effects).toEqual(["reply", "confused"]);
    expect(construct).not.toHaveBeenCalled();
  } finally {
    construct.mockRestore();
    f.state.close();
  }
});
