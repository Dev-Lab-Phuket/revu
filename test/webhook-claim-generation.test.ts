import { expect, spyOn, test } from "bun:test";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { startWebhookWorker } from "../src/webhook/worker.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

for (const dispatched of [false, true]) {
  test(`stale acknowledgement settlement leaves next execution claim intact (dispatched: ${dispatched})`, async () => {
    const f = await webhookWorkerFixture();
    const at = () => new Date(f.clock.now()).toISOString();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const errors: unknown[] = [];
    let settlements = 0;
    const settle = f.state.settleWebhookCallback.bind(f.state);
    const fault = spyOn(f.state, "settleWebhookCallback").mockImplementation((input) => {
      if (++settlements === 1) throw new Error("ambiguous acknowledgement settlement");
      settle(input);
    });
    const worker = startWebhookWorker({
      state: f.state,
      clock: f.clock,
      owner: "worker",
      onError: (error) => errors.push(error),
      acknowledge: async (delivery, context) => {
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(delivery),
            delivery_id: delivery.delivery_id,
            owner: context.owner,
            status: "queued",
            now: at(),
          }),
        ).toBe(true);
      },
      execute: async (delivery, context) => {
        expect(
          f.state.claimWebhookPrCommand({
            ...delivery,
            owner: context.owner,
            target_head: "b".repeat(40),
            claim_token: "execution",
          }),
        ).toBe(true);
        if (dispatched)
          expect(
            f.state.markWebhookDispatched({
              prepared_head: "a".repeat(40),
              ...delivery,
              owner: context.owner,
              now: at(),
            }),
          ).toBe(true);
        await held;
      },
      maintain: async () => {},
    });
    try {
      f.delivery("1");
      worker.notify("ack");
      await f.clock.advance(0);
      expect(settlements).toBe(1);
      expect(f.state.getWebhookDelivery("1")?.status).toBe("queued");
      const ack = f.state.getWebhookDelivery("1");
      if (!ack) throw new Error("missing acknowledged delivery");
      expect(ack.claim_generation).toBe(1);
      expect(ack.attempts).toBe(0);
      worker.notify("execution");
      await f.clock.advance(0);
      const execution = f.state.getWebhookDelivery("1");
      const receipt = f.state.getPrCommand({ repo: "owner/repo", pr: 1, comment_id: "1" });
      expect(execution?.status).toBe("running");
      expect(receipt?.status).toBe("claimed");
      expect(execution?.claim_generation).toBe(2);
      expect(execution?.claim_lane).toBe("execution");
      expect(!!execution?.dispatched_at).toBe(dispatched);
      await f.clock.advance(60_000);
      expect(settlements).toBe(2);
      expect(f.state.getWebhookDelivery("1")).toEqual(execution);
      expect(f.state.getPrCommand({ repo: "owner/repo", pr: 1, comment_id: "1" })).toEqual(receipt);
      // A stale no-op is successfully settled, not retried each heartbeat.
      await f.clock.advance(60_000);
      expect(settlements).toBe(2);
      expect(errors).toHaveLength(1);
    } finally {
      release();
      fault.mockRestore();
      await worker.stop();
      await f.close();
    }
  });
}
