import { expect, test } from "bun:test";
import { StateDb } from "../src/state/db.ts";
import { matchesWebhookClaim, transitionDelivery, webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

for (const lane of ["ack", "execution"] as const) {
  test(`${lane} transition advances generation independently of retry attempts`, async () => {
    const f = await webhookWorkerFixture();
    try {
      f.delivery("1");
      const stored = f.state.getWebhookDelivery("1");
      if (!stored) throw new Error("missing delivery");
      const prior = {
        ...stored,
        claim_generation: 7,
        attempts: 0,
        ...(lane === "execution"
          ? {
              status: "queued" as const,
              acknowledged_at: new Date(f.clock.now()).toISOString(),
              retry_phase: "execution" as const,
            }
          : {}),
      };
      const next = transitionDelivery(
        { delivery: prior },
        { type: "claim", lane },
        new Date(f.clock.now()).toISOString(),
      );
      expect(next.claim_generation).toBe(8);
      expect(next.claim_lane).toBe(lane);
      expect(next.attempts).toBe(1);
    } finally {
      await f.close();
    }
  });
}

for (const mismatch of ["generation", "lane"] as const) {
  test(`all callback writes reject a stale ${mismatch} with the same worker owner`, async () => {
    const f = await webhookWorkerFixture();
    const now = new Date(f.clock.now()).toISOString();
    try {
      f.delivery("1");
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now });
      const ack = f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "ack", now });
      if (!ack) throw new Error("missing acknowledgement claim");
      expect(
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(ack),
          delivery_id: "1",
          owner: "worker",
          status: "queued",
          now,
        }),
      ).toBe(true);
      const execution = f.state.claimWebhookDelivery({
        delivery_id: "1",
        owner: "worker",
        lane: "execution",
        now,
      });
      if (!execution) throw new Error("missing execution claim");
      const stale = {
        ...webhookClaimFence(execution),
        ...(mismatch === "generation"
          ? { claim_generation: ack.claim_generation }
          : { claim_lane: "ack" as const }),
      };
      const input = { ...stale, delivery_id: "1", owner: "worker", now };
      expect(matchesWebhookClaim(execution, stale)).toBe(false);
      expect(matchesWebhookClaim(execution, webhookClaimFence(execution))).toBe(true);
      expect(f.state.transitionWebhookDelivery({ ...input, status: "superseded" })).toBe(false);
      expect(f.state.recordWebhookHead({ ...input, head: "b".repeat(40) })).toBe(false);
      expect(() => f.state.recordWebhookPermissionFailure(input)).toThrow(
        "Authorization retry ownership rejected",
      );
      expect(f.state.bindWebhookCommandClaim({ ...input, token: "stale" })).toBe(false);
      expect(
        f.state.claimWebhookPrCommand({
          ...execution,
          ...input,
          target_head: "b".repeat(40),
          claim_token: "stale",
        }),
      ).toBe(false);
      expect(
        f.state.claimWebhookPrCommand({
          ...execution,
          owner: "worker",
          target_head: "b".repeat(40),
          claim_token: "live",
        }),
      ).toBe(true);
      expect(f.state.markWebhookDispatched(input)).toBe(false);
      const before = f.state.getWebhookDelivery("1");
      const receipt = f.state.getPrCommand(execution);
      f.state.settleWebhookCallback(input);
      expect(f.state.getWebhookDelivery("1")).toEqual(before);
      expect(f.state.getPrCommand(execution)).toEqual(receipt);
      const reopened = await StateDb.open(f.env.REVU_STATE_PATH);
      try {
        expect(reopened.getWebhookDelivery("1")).toEqual(before);
        reopened.settleWebhookCallback(input);
        expect(reopened.getPrCommand(execution)).toEqual(receipt);
      } finally {
        reopened.close();
      }
    } finally {
      await f.close();
    }
  });
}
