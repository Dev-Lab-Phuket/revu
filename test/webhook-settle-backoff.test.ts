import { expect, spyOn, test } from "bun:test";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { startWebhookWorker } from "../src/webhook/worker.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

for (const lane of ["ack", "execution"] as const) {
  for (const claimFails of [false, true]) {
    test(`${lane} settlement failure waits for heartbeat with due work (claim fails: ${claimFails})`, async () => {
      const f = await webhookWorkerFixture();
      let busy = true;
      let attempts = 0;
      const calls: string[] = [];
      const settle = f.state.settleWebhookCallback.bind(f.state);
      const fault = spyOn(f.state, "settleWebhookCallback").mockImplementation((input) => {
        attempts++;
        if (busy) throw new Error("DB busy");
        settle(input);
      });
      const complete = async (
        row: import("../src/webhook/types.ts").WebhookDelivery,
        context: { owner: string },
      ) => {
        calls.push(row.delivery_id);
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(row),
            delivery_id: row.delivery_id,
            owner: context.owner,
            status: "superseded",
            now: new Date(f.clock.now()).toISOString(),
          }),
        ).toBe(true);
      };
      const worker = startWebhookWorker({
        state: f.state,
        clock: f.clock,
        owner: "worker",
        acknowledge: complete,
        execute: complete,
        maintain: async () => {},
      });
      let claimFault: ReturnType<typeof spyOn> | undefined;
      try {
        for (const id of ["1", "2"]) {
          f.delivery(id);
          if (lane === "execution") {
            const now = new Date(f.clock.now()).toISOString();
            expect(
              f.state.claimWebhookDelivery({ delivery_id: id, owner: "worker", lane: "ack", now }),
            ).not.toBeNull();
            f.state.transitionWebhookDelivery({
              ...webhookClaimFence(f.state.getWebhookDelivery(id)),
              delivery_id: id,
              owner: "worker",
              status: "queued",
              now,
            });
          }
        }
        if (claimFails)
          claimFault = spyOn(f.state, "claimWebhookDelivery").mockImplementationOnce(() => {
            throw new Error("claim DB busy");
          });
        worker.notify();
        await f.clock.advance(0);
        expect(attempts).toBe(1);
        await f.clock.advance(1_000);
        expect(attempts).toBe(1);
        await f.clock.advance(59_000);
        expect(attempts).toBe(2);
        expect(calls).toEqual(claimFails ? [] : ["1"]);
        await f.clock.advance(59_999);
        expect(attempts).toBe(2);
        busy = false;
        await f.clock.advance(3);
        expect(calls).toEqual(["1", "2"]);
        expect(f.state.getWebhookDelivery("1")?.status).toBe("superseded");
        expect(f.state.getWebhookDelivery("2")?.status).toBe("superseded");
        expect(worker.ownershipLost).toBe(false);
      } finally {
        claimFault?.mockRestore();
        fault.mockRestore();
        await worker.stop();
        expect(f.clock.pending).toBe(0);
        await f.close();
      }
    });
  }
}
