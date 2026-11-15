import { expect, spyOn, test } from "bun:test";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import type { WebhookDelivery } from "../src/webhook/types.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

async function fixture() {
  const f = await serviceFixture();
  const context = {
    owner: "worker",
    signal: new AbortController().signal,
    owns: () => f.state.ownsWebhookWorker("worker"),
  };
  const acknowledgement = {
    state: f.state,
    vcs: f.provider,
    expectedBotLogin: "revu[bot]",
    maxCommandAgeHours: 24,
    now: () => f.clock.now(),
  };
  f.enqueue();
  const claim = (lane: "ack" | "execution") => {
    const delivery = f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane, now: f.at });
    if (!delivery) throw new Error("missing claim");
    return delivery;
  };
  const execute = async (delivery: WebhookDelivery, mode: "execute" | "ack-only" = "execute") => {
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repository");
    await executeWebhook(
      {
        mode,
        state: f.state,
        now: () => f.clock.now(),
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
  };
  return { ...f, context, acknowledgement, claim, execute };
}

for (const refusal of [
  "spend-blocked",
  "ack-only",
  "closed",
  "posting-disabled",
  "deadline",
  "pr-outage",
] as const) {
  test(`edited acknowledged command silently retires before ${refusal} refusal`, async () => {
    const f = await fixture();
    try {
      await acknowledgeWebhook(f.acknowledgement, f.claim("ack"), f.context);
      const delivery = f.claim("execution");
      if (refusal === "spend-blocked") delivery.spend_blocked_by = "122";
      if (refusal === "closed") f.pr.state = "CLOSED";
      if (refusal === "posting-disabled" && f.config.repos[0]) f.config.repos[0].post = false;
      if (refusal === "deadline" || refusal === "pr-outage")
        delivery.created_at = new Date(f.clock.now() - 86_400_000).toISOString();
      if (refusal === "pr-outage") {
        delivery.acknowledged_head = f.pr.head_sha;
        f.provider.prInfo = async () => {
          throw new Error("offline");
        };
      }
      f.comment.body = "Never mind";
      await f.execute(delivery, refusal === "ack-only" ? "ack-only" : "execute");
      expect(f.state.getWebhookDelivery("d")?.status).toBe("cancelled");
      expect(f.state.getWebhookDelivery("d")?.retry_phase).toBe("cleanup");
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.effects).toEqual(["eyes", "delete"]);
    } finally {
      f.state.close();
    }
  });
}

for (const reason of [
  "edited",
  "actor",
  "missing",
  "404",
  "untrusted",
  "authorization",
  "expired",
] as const) {
  test(`acknowledgement recovery preserves silent eyes cleanup for ${reason}`, async () => {
    const f = await fixture();
    try {
      const crash = spyOn(f.state, "recordPrCommandReactionAdded").mockImplementationOnce(() => {
        throw new Error("crash after eyes POST");
      });
      await expect(acknowledgeWebhook(f.acknowledgement, f.claim("ack"), f.context)).rejects.toThrow("crash");
      expect(crash).toHaveBeenCalledTimes(1);
      crash.mockRestore();
      expect(f.effects).toEqual(["eyes"]);
      f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: f.at });
      f.state.recoverWebhookDeliveries({ owner: "replacement", now: f.at });
      const delivery = f.state.claimWebhookDelivery({
        delivery_id: "d",
        owner: "replacement",
        lane: "ack",
        now: new Date(Date.parse(f.at) + 3_600_000).toISOString(),
      });
      if (!delivery) throw new Error("missing recovered ack claim");
      const context = {
        ...f.context,
        owner: "replacement",
        owns: () => f.state.ownsWebhookWorker("replacement"),
      };
      if (reason === "edited") f.comment.body = "Never mind";
      if (reason === "actor") f.comment.author.login = "other";
      if (reason === "missing") f.provider.getIssueComment = async () => null;
      if (reason === "404")
        f.provider.getIssueComment = async () => {
          throw Object.assign(new Error("missing"), { status: 404 });
        };
      if (reason === "untrusted" || reason === "authorization") {
        f.comment.author_association = "NONE";
        f.provider.collaboratorPermission = async () => {
          if (reason === "authorization") throw new Error("offline");
          return "read";
        };
        if (reason === "authorization")
          for (let i = 0; i < 3; i++)
            f.state.recordWebhookPermissionFailure({
              ...webhookClaimFence(f.state.getWebhookDelivery("d")),
              delivery_id: "d",
              owner: "replacement",
              now: f.at,
            });
      }
      if (reason === "expired")
        f.provider.deleteIssueCommentReaction = async () => {
          throw new Error("offline");
        };
      await acknowledgeWebhook(
        {
          ...f.acknowledgement,
          ...(reason === "expired" ? { now: () => f.clock.now() + 25 * 3_600_000 } : {}),
        },
        delivery,
        context,
      );
      if (reason === "expired") {
        expect(f.state.pruneWebhookDeliveries(new Date(f.clock.now() + 40 * 86_400_000).toISOString())).toBe(
          0,
        );
        f.provider.prInfo = async () => {
          throw new Error("cleanup must not read PR metadata");
        };
        f.provider.deleteIssueCommentReaction = async () => {
          f.effects.push("delete");
          return "deleted";
        };
        const worker = startWebhookService({
          ...f,
          owner: "replacement",
          mode: "execute",
          now: () => f.clock.now(),
        });
        try {
          await f.clock.advance(26 * 3_600_000);
        } finally {
          await worker.stop();
        }
      }
      expect(f.state.getWebhookDelivery("d")?.status).toBe(
        reason === "expired"
          ? "expired"
          : reason === "untrusted" || reason === "authorization"
            ? "untrusted"
            : "cancelled",
      );
      expect(f.state.getWebhookDelivery("d")?.retry_phase).toBe("cleanup");
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.effects).toEqual(["eyes", "delete"]);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
    } finally {
      f.state.close();
    }
  });
}

for (const reason of ["missing", "404"] as const) {
  test(`execution ${reason} comment persists cleanup when reaction deletion fails`, async () => {
    const f = await fixture();
    try {
      await acknowledgeWebhook(f.acknowledgement, f.claim("ack"), f.context);
      if (reason === "missing") f.provider.getIssueComment = async () => null;
      else
        f.provider.getIssueComment = async () => {
          throw Object.assign(new Error("missing"), { status: 404 });
        };
      f.provider.deleteIssueCommentReaction = async () => {
        throw new Error("offline");
      };
      await f.execute(f.claim("execution"));
      expect(f.state.getWebhookDelivery("d")?.status).toBe("cancelled");
      expect(f.state.getWebhookDelivery("d")?.retry_phase).toBe("cleanup");
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.last_error).toContain("offline");
      expect(f.state.listWebhookEyesCleanup(new Date(f.clock.now() + 3_600_000).toISOString())).toHaveLength(
        1,
      );
    } finally {
      f.state.close();
    }
  });
}

test("queued cancellation retains durable eyes cleanup for maintenance", async () => {
  const f = await fixture();
  try {
    await acknowledgeWebhook(f.acknowledgement, f.claim("ack"), f.context);
    expect(f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: f.at })).toBe(1);
    expect(f.state.getWebhookDelivery("d")?.retry_phase).toBe("cleanup");
    expect(f.state.listWebhookEyesCleanup(f.at)).toHaveLength(1);
    expect(f.state.pruneWebhookDeliveries(new Date(f.clock.now() + 31 * 86_400_000).toISOString())).toBe(0);
  } finally {
    f.state.close();
  }
});
