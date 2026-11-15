import { expect, spyOn, test } from "bun:test";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

for (const failure of ["before-delete", "after-delete", "lost-owner"] as const) {
  test(`silent eyes cleanup recovers ${failure} with persisted intent and no execution`, async () => {
    const f = await serviceFixture();
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repository fixture");
    const context = {
      owner: "worker",
      signal: new AbortController().signal,
      owns: () => f.state.ownsWebhookWorker("worker"),
    };
    const restore: (() => void)[] = [];
    let fault: ReturnType<typeof spyOn>;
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
      f.comment.body = "Never mind";
      const originalDelete = f.provider.deleteIssueCommentReaction;
      const deletes: {
        delivery: ReturnType<typeof f.state.getWebhookDelivery>;
        due: string | null | undefined;
      }[] = [];
      f.provider.deleteIssueCommentReaction = async (ref, id, reaction) => {
        deletes.push({
          delivery: f.state.getWebhookDelivery("d"),
          due: f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" })?.next_at,
        });
        return originalDelete?.(ref, id, reaction) ?? "missing";
      };
      if (failure === "before-delete" || failure === "lost-owner") {
        const schedule = f.state.prepareCommandEffect.bind(f.state);
        fault = spyOn(f.state, "prepareCommandEffect").mockImplementationOnce((input) => {
          const changed = schedule(input);
          if (failure === "before-delete") throw new Error("crash before delete");
          f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
          return changed;
        });
        restore.push(() => fault.mockRestore());
      } else {
        fault = spyOn(f.state, "recordPrCommandReactionRemoved").mockImplementationOnce(() => {
          throw new Error("crash after delete");
        });
        restore.push(() => fault.mockRestore());
      }
      const delivery = f.state.claimWebhookDelivery({
        delivery_id: "d",
        owner: "worker",
        lane: "execution",
        now: f.at,
      });
      if (!delivery) throw new Error("missing execution claim");
      const execution = executeWebhook(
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
      if (failure === "before-delete") await expect(execution).rejects.toThrow("crash before delete");
      else await execution;
      expect(fault).toHaveBeenCalledTimes(1);
      expect(deletes).toHaveLength(failure === "after-delete" ? 1 : 0);
      for (const captured of deletes) {
        expect(captured.delivery).toMatchObject({ status: "cancelled", retry_phase: "cleanup" });
        expect(captured.due).toBe(new Date(f.clock.now() + 60_000).toISOString());
      }
      for (const undo of restore) undo();
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeNull();
      expect(f.effects).toEqual(failure === "after-delete" ? ["eyes", "delete"] : ["eyes"]);
      f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: f.at });
      f.provider.deleteIssueCommentReaction = async () => {
        f.effects.push("cleanup");
        return "missing";
      };
      worker = startWebhookService({ ...f, owner: "replacement", mode: "execute", now: () => f.clock.now() });
      await f.clock.advance(60_000);
      expect(f.effects.at(-1)).toBe("cleanup");
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.effects).not.toContain("run");
      expect(f.effects).not.toContain("reply");
    } finally {
      for (const undo of restore) undo();
      await worker?.stop();
      f.state.close();
    }
  });
}
