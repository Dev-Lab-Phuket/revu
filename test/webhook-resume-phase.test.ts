import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { classifyWebhookResume } from "../src/state/db.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

const at = "2026-10-01T00:00:00.000Z";
const later = "2026-10-01T01:00:00.000Z";

test("resume classifier covers every phase, acknowledgement, dispatch, receipt and eyes state", () => {
  for (const retry_phase of [null, "authorization", "execution", "metadata", "cleanup"] as const) {
    for (const acknowledged_at of [null, at]) {
      for (const dispatched_at of [null, at]) {
        for (const receipt of [undefined, "pending", "claimed", "completed", "refused", "failed"] as const) {
          for (const eyes of [null, { intent_at: at, removed_at: null }, { intent_at: at, removed_at: at }]) {
            // Eyes intent/removal cannot stand in for durable queue acknowledgement.
            const delivery = { retry_phase, acknowledged_at, dispatched_at, eyes };
            const terminal = receipt === "completed" || receipt === "refused" || receipt === "failed";
            const phase =
              acknowledged_at === null
                ? "authorization"
                : retry_phase === "cleanup" || terminal || dispatched_at !== null
                  ? "cleanup"
                  : retry_phase === "metadata"
                    ? "metadata"
                    : "execution";
            expect(classifyWebhookResume(delivery, receipt)).toEqual({ status: "deferred", phase });
          }
        }
      }
    }
  }
});

for (const recovery of ["callback", "shutdown", "restart"] as const) {
  for (const cleanup of [false, true]) {
    test(`${recovery} keeps an undispatched refusal in cleanup (prior cleanup: ${cleanup})`, async () => {
      const f = await webhookWorkerFixture();
      try {
        const input = f.delivery("1");
        f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "ack", now: at }),
        ).not.toBeNull();
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          status: "queued",
          now: at,
        });
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: at }),
        ).not.toBeNull();
        expect(
          f.state.claimWebhookPrCommand({
            ...webhookClaimFence(f.state.getWebhookDelivery(input.delivery_id)),
            ...input,
            owner: "worker",
            target_head: "a".repeat(40),
            claim_token: "refusal-claim",
          }),
        ).toBe(true);
        expect(
          f.state.finishPrCommand({
            ...input,
            claim_token: "refusal-claim",
            status: "refused",
            reply: "PR is no longer open; not run.",
          }),
        ).toBe(true);
        // Persist the reply attempt, then lose the process before confirming delivery.
        f.state.recordPrCommandReplyAttempt(input);
        // Crash during the first reply, or during a later cleanup-only retry.
        let settledAt = at;
        if (cleanup) {
          expect(
            f.state.transitionWebhookDelivery({
              ...webhookClaimFence(f.state.getWebhookDelivery("1")),
              delivery_id: "1",
              owner: "worker",
              status: "deferred",
              phase: "cleanup",
              now: at,
            }),
          ).toBe(true);
          const due = f.state.getWebhookDelivery("1")?.next_attempt_at;
          if (!due) throw new Error("missing cleanup due time");
          settledAt = due;
          expect(
            f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: due }),
          ).not.toBeNull();
        }
        let owner = "worker";
        if (recovery === "callback")
          f.state.settleWebhookCallback({
            ...webhookClaimFence(f.state.getWebhookDelivery("1")),
            delivery_id: "1",
            owner,
            now: settledAt,
          });
        else if (recovery === "shutdown") f.state.settleWebhookShutdown({ owner, now: settledAt });
        else {
          owner = "replacement";
          f.state.acquireServiceLease({ name: "webhook-worker", owner, now: later });
          expect(f.state.recoverWebhookDeliveries({ owner, now: later })).toBe(1);
        }
        expect(f.state.getWebhookDelivery("1")).toMatchObject({
          status: "deferred",
          retry_phase: "cleanup",
          dispatched_at: null,
        });
        expect(f.state.firstWebhookSpend(input)).toBeNull();
        f.delivery("2");
        expect(
          f.state.claimWebhookDelivery({
            delivery_id: "2",
            owner,
            lane: "ack",
            now: new Date(Date.parse(later) + 3_600_000).toISOString(),
          })?.spend_blocked_by,
        ).toBeNull();
        expect(f.state.getPrCommand(input)?.status).toBe("refused");
      } finally {
        await f.close();
      }
    });
  }
}

for (const recovery of ["callback", "shutdown", "restart"] as const) {
  test(`${recovery} preserves cleanup even without a surviving receipt`, async () => {
    const f = await webhookWorkerFixture();
    try {
      f.delivery("1");
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "ack", now: at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "worker",
        status: "queued",
        now: at,
      });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: at }),
      ).not.toBeNull();
      expect(
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          status: "deferred",
          phase: "cleanup",
          now: at,
        }),
      ).toBe(true);
      const due = f.state.getWebhookDelivery("1")?.next_attempt_at;
      expect(due).toBe(new Date(Date.parse(at) + 60_000).toISOString());
      if (!due) throw new Error("missing cleanup due time");
      expect(
        f.state.claimWebhookDelivery({
          delivery_id: "1",
          owner: "worker",
          lane: "execution",
          now: new Date(Date.parse(due) - 1).toISOString(),
        }),
      ).toBeNull();
      const running = f.state.claimWebhookDelivery({
        delivery_id: "1",
        owner: "worker",
        lane: "execution",
        now: due,
      });
      expect(running).not.toBeNull();
      if (!running) throw new Error("missing cleanup claim");
      expect(running).toMatchObject({ status: "running", retry_phase: "cleanup", attempts: 2 });
      expect(f.state.getPrCommand(running)).toBeNull();
      let settledAt = due;
      if (recovery === "callback")
        f.state.settleWebhookCallback({
          ...webhookClaimFence(running),
          delivery_id: "1",
          owner: "worker",
          now: settledAt,
        });
      else if (recovery === "shutdown") f.state.settleWebhookShutdown({ owner: "worker", now: settledAt });
      else {
        settledAt = new Date(Date.parse(due) + 3_600_000).toISOString();
        expect(
          f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: settledAt }),
        ).toBe(true);
        expect(f.state.recoverWebhookDeliveries({ owner: "replacement", now: settledAt })).toBe(1);
      }
      expect(f.state.getWebhookDelivery("1")).toMatchObject({
        status: "deferred",
        retry_phase: "cleanup",
        attempts: 2,
        worker_owner: null,
        claim_generation: running.claim_generation,
        next_attempt_at: new Date(Date.parse(settledAt) + 300_000).toISOString(),
      });
      expect(f.state.getPrCommand(running)).toBeNull();
    } finally {
      await f.close();
    }
  });
}

for (const recovery of ["callback", "shutdown", "restart"] as const) {
  test(`${recovery} retains metadata retry classification and fenced reason`, async () => {
    const f = await webhookWorkerFixture();
    try {
      f.delivery("1");
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "ack", now: at }),
      ).not.toBeNull();
      expect(
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          status: "queued",
          now: at,
        }),
      ).toBe(true);
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: at }),
      ).not.toBeNull();
      expect(
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          status: "deferred",
          phase: "metadata",
          now: at,
        }),
      ).toBe(true);
      const due = "2026-10-01T00:00:30.000Z";
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: due }),
      ).not.toBeNull();
      if (recovery === "callback")
        f.state.settleWebhookCallback({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          now: due,
        });
      else if (recovery === "shutdown") f.state.settleWebhookShutdown({ owner: "worker", now: due });
      else {
        f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: later });
        f.state.recoverWebhookDeliveries({ owner: "replacement", now: later });
      }
      expect(f.state.getWebhookDelivery("1")).toMatchObject({
        status: "deferred",
        retry_phase: "metadata",
        attempts: 2,
        last_error: "PR_METADATA_UNAVAILABLE",
        next_attempt_at: new Date(Date.parse(recovery === "restart" ? later : due) + 120_000).toISOString(),
      });
    } finally {
      await f.close();
    }
  });
}

for (const recovery of ["callback", "shutdown", "restart"] as const) {
  test(`${recovery} resets dispatched execution backoff before the first cleanup retry`, async () => {
    const f = await webhookWorkerFixture();
    try {
      const input = f.delivery("1");
      let now = at;
      const claim = (lane: "ack" | "execution", owner = "worker") => {
        const delivery = f.state.claimWebhookDelivery({ delivery_id: "1", owner, lane, now });
        if (!delivery) throw new Error("missing delivery claim");
        return delivery;
      };
      expect(f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now })).toBe(true);
      claim("ack");
      expect(
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          status: "queued",
          now,
        }),
      ).toBe(true);
      // Accumulate execution retries so inheriting that count would select D's 5m/15m step.
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect(claim("execution").attempts).toBe(attempt);
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(f.state.getWebhookDelivery("1")),
            delivery_id: "1",
            owner: "worker",
            status: "deferred",
            phase: "execution",
            now,
          }),
        ).toBe(true);
        const due = f.state.getWebhookDelivery("1")?.next_attempt_at;
        if (!due) throw new Error("missing execution due time");
        now = due;
      }
      const running = claim("execution");
      expect(running.attempts).toBe(3);
      expect(
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(running),
          ...input,
          owner: "worker",
          target_head: "a".repeat(40),
          claim_token: "interrupted",
        }),
      ).toBe(true);
      expect(
        f.state.markWebhookDispatched({
          prepared_head: "a".repeat(40),
          ...webhookClaimFence(running),
          delivery_id: "1",
          owner: "worker",
          now,
        }),
      ).toBe(true);
      const dispatchedAt = now;
      if (recovery === "callback")
        f.state.settleWebhookCallback({
          ...webhookClaimFence(running),
          delivery_id: "1",
          owner: "worker",
          now,
        });
      else if (recovery === "shutdown") f.state.settleWebhookShutdown({ owner: "worker", now });
      else {
        now = later;
        expect(f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now })).toBe(true);
        expect(f.state.recoverWebhookDeliveries({ owner: "replacement", now })).toBe(1);
      }
      expect(f.state.getWebhookDelivery("1")).toMatchObject({
        status: "deferred",
        retry_phase: "cleanup",
        attempts: 1,
        next_attempt_at: new Date(Date.parse(now) + 60_000).toISOString(),
        claim_generation: running.claim_generation,
        worker_owner: null,
        dispatched_at: dispatchedAt,
      });
      expect(f.state.getPrCommand(input)?.status).toBe("failed");
    } finally {
      await f.close();
    }
  });
}

for (const lane of ["ack", "execution"] as const) {
  test(`StateDb ${lane} claim persists the lifecycle reset for a legacy NULL phase`, async () => {
    const f = await webhookWorkerFixture();
    try {
      f.delivery("1");
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      // Seed legacy persisted evidence; normal admission starts at zero attempts.
      const db = new Database(f.env.REVU_STATE_PATH);
      try {
        db.run(
          "UPDATE webhook_deliveries SET status = ?, acknowledged_at = ?, attempts = 4 WHERE delivery_id = '1'",
          [lane === "ack" ? "pending_ack" : "queued", lane === "ack" ? null : at],
        );
      } finally {
        db.close();
      }
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane, now: at }),
      ).toMatchObject({
        retry_phase: lane === "ack" ? "authorization" : "execution",
        attempts: 1,
        claim_generation: 1,
      });
    } finally {
      await f.close();
    }
  });
}

test("queued cancellation persists the lifecycle cleanup phase with a fresh counter", async () => {
  const f = await webhookWorkerFixture();
  try {
    const input = f.delivery("1");
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "ack", now: at }),
    ).not.toBeNull();
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "worker",
        status: "queued",
        now: at,
      }),
    ).toBe(true);
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: at }),
    ).not.toBeNull();
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "worker",
        status: "deferred",
        phase: "execution",
        now: at,
      }),
    ).toBe(true);
    expect(f.state.getWebhookDelivery("1")?.attempts).toBe(1);
    f.state.recordPrCommandReactionIntent({ ...input, content: "eyes" });
    expect(f.state.cancelQueuedWebhookDeliveries({ ...input, now: at })).toBe(1);
    expect(f.state.getWebhookDelivery("1")).toMatchObject({
      status: "cancelled",
      retry_phase: "cleanup",
      attempts: 0,
      claim_generation: 2,
    });
  } finally {
    await f.close();
  }
});

for (const status of ["completed", "refused", "failed"] as const) {
  test(`terminal ${status} receipt never blocks spend even before phase settlement`, async () => {
    const f = await webhookWorkerFixture();
    try {
      const input = f.delivery("1");
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "ack", now: at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "worker",
        status: "queued",
        now: at,
      });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: at }),
      ).not.toBeNull();
      expect(
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery(input.delivery_id)),
          ...input,
          owner: "worker",
          target_head: "a".repeat(40),
          claim_token: "terminal-claim",
        }),
      ).toBe(true);
      expect(f.state.finishPrCommand({ ...input, claim_token: "terminal-claim", status })).toBe(true);
      expect(f.state.firstWebhookSpend(input)).toBeNull();
      f.delivery("2");
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "2", owner: "worker", lane: "ack", now: at })
          ?.spend_blocked_by,
      ).toBeNull();
    } finally {
      await f.close();
    }
  });
}
