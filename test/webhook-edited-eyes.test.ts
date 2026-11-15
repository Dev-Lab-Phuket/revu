import { expect, spyOn, test } from "bun:test";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

for (const reason of ["edited", "actor", "untrusted"] as const) {
  test(`${reason} after acknowledgement silently removes only stored eyes`, async () => {
    const f = await serviceFixture();
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repository fixture");
    const context = {
      owner: "worker",
      signal: new AbortController().signal,
      owns: () => f.state.ownsWebhookWorker("worker"),
    };
    try {
      f.enqueue();
      const ack = f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at });
      if (!ack) throw new Error("missing ack claim");
      await acknowledgeWebhook(
        {
          state: f.state,
          vcs: f.provider,
          expectedBotLogin: "revu[bot]",
          maxCommandAgeHours: 24,
          now: () => f.clock.now(),
        },
        ack,
        context,
      );
      expect(f.effects).toEqual(["eyes"]);
      if (reason === "edited") f.comment.body = "Never mind";
      if (reason === "actor") f.comment.author.login = "someone-else";
      if (reason === "untrusted") {
        f.comment.author_association = "NONE";
        f.provider.collaboratorPermission = async () => "read";
      }
      const remove = spyOn(f.provider, "deleteIssueCommentReaction");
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
      expect(f.state.getWebhookDelivery("d")?.status).toBe(
        reason === "untrusted" ? "untrusted" : "cancelled",
      );
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.effects).toEqual(["eyes", "delete"]);
      expect(remove).toHaveBeenCalledWith({ repo: f.pr.repo, number: f.pr.number }, f.comment.id, "4", {
        beforeWrite: expect.any(Function),
      });
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
      remove.mockRestore();
    } finally {
      f.state.close();
    }
  });
}

for (const reason of ["edited", "untrusted"] as const) {
  test(`${reason} eyes cleanup survives failure, retention and restart without a receipt or PR read`, async () => {
    const f = await serviceFixture();
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repository fixture");
    const context = {
      owner: "worker",
      signal: new AbortController().signal,
      owns: () => f.state.ownsWebhookWorker("worker"),
    };
    let worker: ReturnType<typeof startWebhookService> | undefined;
    try {
      f.enqueue();
      const ack = f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at });
      if (!ack) throw new Error("missing ack claim");
      await acknowledgeWebhook(
        {
          state: f.state,
          vcs: f.provider,
          expectedBotLogin: "revu[bot]",
          maxCommandAgeHours: 24,
          now: () => f.clock.now(),
        },
        ack,
        context,
      );
      if (reason === "edited") f.comment.body = "Never mind";
      else {
        f.comment.author_association = "NONE";
        f.provider.collaboratorPermission = async () => "read";
      }
      f.provider.deleteIssueCommentReaction = async () => {
        throw new Error("offline");
      };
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
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.last_error).toContain("offline");
      expect(f.state.pruneWebhookDeliveries(new Date(f.clock.now() + 31 * 86_400_000).toISOString())).toBe(0);
      f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: f.at });
      f.provider.prInfo = async () => {
        throw new Error("PR read must not gate silent cleanup");
      };
      const deletedIds: string[] = [];
      f.provider.deleteIssueCommentReaction = async (_ref, _commentId, id) => {
        deletedIds.push(id);
        f.effects.push("delete");
        return "deleted";
      };
      worker = startWebhookService({ ...f, owner: "replacement", mode: "execute", now: () => f.clock.now() });
      await f.clock.advance(60_000);
      expect(deletedIds).toEqual(["4"]);
      expect(f.effects).toEqual(["eyes", "delete"]);
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
      await f.clock.advance(60_000);
      expect(deletedIds).toEqual(["4"]);
      expect(f.effects).toEqual(["eyes", "delete"]);
      expect(f.state.pruneWebhookDeliveries(new Date(f.clock.now() + 31 * 86_400_000).toISOString())).toBe(1);
    } finally {
      await worker?.stop();
      f.state.close();
    }
  });
}
