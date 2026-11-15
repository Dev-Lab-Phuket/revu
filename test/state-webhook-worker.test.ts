import { expect, spyOn, test } from "bun:test";
import { StateDb } from "../src/state/db.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

const at = "2026-10-01T00:00:00.000Z";
test("due claims preserve acknowledgement phase, attempts and owner fencing across restart", async () => {
  const f = await webhookWorkerFixture();
  try {
    f.delivery("b");
    f.delivery("a");
    f.state.admitWebhookDelivery({ ...f.delivery("source"), delivery_id: "observed" });
    expect(f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at })).toBe(true);
    expect(f.state.nextWebhookDelivery("ack", at)?.delivery_id).toBe("a");
    expect(f.state.claimWebhookDelivery({ delivery_id: "b", lane: "ack", owner: "a", now: at })).toBeNull();
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "a", lane: "ack", owner: "a", now: at })?.attempts,
    ).toBe(1);
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("a")),
        delivery_id: "a",
        owner: "a",
        now: at,
        status: "deferred",
        phase: "execution",
      }),
    ).toBe(false);
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("a")),
        delivery_id: "a",
        owner: "a",
        now: at,
        status: "deferred",
        phase: "authorization",
      }),
    ).toBe(true);
    expect(f.state.nextWebhookDelivery("execution", at)).toBeNull();
    const reopened = await StateDb.open(f.env.REVU_STATE_PATH);
    try {
      expect(reopened.getWebhookDelivery("a")?.attempts).toBe(1);
      expect(reopened.nextWebhookDelivery("ack", at)?.delivery_id).toBe("b");
    } finally {
      reopened.close();
    }
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "b", lane: "ack", owner: "a", now: at }),
    ).not.toBeNull();
    expect(
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "b", now: "2026-10-01T00:10:00.000Z" }),
    ).toBe(true);
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("b")),
        delivery_id: "b",
        owner: "a",
        now: at,
        status: "queued",
      }),
    ).toBe(false);
    expect(f.state.recoverWebhookDeliveries({ owner: "a", now: at })).toBe(0);
    expect(f.state.recoverWebhookDeliveries({ owner: "b", now: at })).toBe(1);
    expect(f.state.getWebhookDelivery("b")?.retry_phase).toBe("authorization");
    expect(f.state.getWebhookDelivery("observed")?.status).toBe("observed");
  } finally {
    await f.close();
  }
});

for (const command of ["ignore", "fix"] as const) {
  for (const recovery of ["shutdown", "crash", "callback"] as const) {
    test(`${recovery} releases only the bound undispatched ${command} claim for replay`, async () => {
      const f = await webhookWorkerFixture();
      const key = { repo: "owner/repo", pr: 1, comment_id: "1" };
      try {
        f.delivery("1", { command });
        f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "1", lane: "ack", owner: "a", now: at }),
        ).not.toBeNull();
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "a",
          now: new Date(Date.parse(at) + 3_600_000).toISOString(),
          status: "queued",
        });
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "1", lane: "execution", owner: "a", now: at }),
        ).not.toBeNull();
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "a",
          ...key,
          command,
          actor: "owner",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: at,
          claim_token: "bound",
        });
        f.state.bindWebhookCommandClaim({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "a",
          token: "bound",
        });
        expect(f.state.releaseUndispatchedPrCommand({ ...key, claim_token: "stale" })).toBe(false);
        if (recovery === "shutdown") f.state.settleWebhookShutdown({ owner: "a", now: at });
        else if (recovery === "callback")
          f.state.settleWebhookCallback({
            ...webhookClaimFence(f.state.getWebhookDelivery("1")),
            delivery_id: "1",
            owner: "a",
            now: at,
          });
        else {
          f.state.acquireServiceLease({
            name: "webhook-worker",
            owner: "b",
            now: "2026-10-01T00:10:00.000Z",
          });
          f.state.recoverWebhookDeliveries({ owner: "b", now: at });
        }
        expect(f.state.getPrCommand(key)).toBeNull();
        expect(f.state.getWebhookDelivery("1")).toMatchObject({
          status: "deferred",
          retry_phase: "execution",
          dispatched_at: null,
        });
        const row = f.state.claimWebhookDelivery({
          delivery_id: "1",
          lane: "execution",
          owner: recovery === "crash" ? "b" : "a",
          now: "2026-10-01T01:00:00.000Z",
        });
        expect(row).not.toBeNull();
        expect(
          f.state.claimWebhookPrCommand({
            ...webhookClaimFence(f.state.getWebhookDelivery("1")),
            delivery_id: "1",
            owner: recovery === "crash" ? "b" : "a",
            ...key,
            command,
            actor: "owner",
            target_head: "a".repeat(40),
            body_digest: "b".repeat(64),
            created_at: at,
            claim_token: "resumed",
          }),
        ).toBe(true);
        expect(f.state.finishPrCommand({ ...key, claim_token: "bound", status: "completed" })).toBe(false);
      } finally {
        await f.close();
      }
    });
  }
}

for (const failure of ["throw", "false", "after-binding"] as const) {
  test(`atomic webhook receipt rolls back on ${failure} binding failure and retries after recovery`, async () => {
    const f = await webhookWorkerFixture();
    const key = { repo: "owner/repo", pr: 1, comment_id: "1" };
    const receipt = {
      ...key,
      command: "review",
      actor: "owner",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: at,
      claim_token: "original-claim",
    };
    const bind = f.state.bindWebhookCommandClaim.bind(f.state);
    let fault: ReturnType<typeof spyOn> | undefined;
    try {
      f.delivery("1");
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", lane: "ack", owner: "a", now: at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "a",
        now: at,
        status: "queued",
      });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "1", lane: "execution", owner: "a", now: at }),
      ).not.toBeNull();
      fault = spyOn(f.state, "bindWebhookCommandClaim").mockImplementation((input) => {
        expect(f.state.getPrCommand(key)?.status).toBe("claimed");
        if (failure === "after-binding") expect(bind(input)).toBe(true);
        if (failure === "false") return false;
        throw new Error("injected binding crash");
      });
      expect(() =>
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          ...receipt,
          delivery_id: "1",
          owner: "a",
        }),
      ).toThrow(failure === "false" ? "Webhook claim ownership lost" : "injected binding crash");
      expect(fault).toHaveBeenCalledTimes(1);
      fault.mockRestore();
      expect(f.state.getPrCommand(key)).toBeNull();
      expect(f.state.getWebhookDelivery("1")?.command_claim_token).toBeNull();
      f.state.settleWebhookCallback({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "a",
        now: at,
      });
      expect(f.state.getWebhookDelivery("1")).toMatchObject({
        status: "deferred",
        retry_phase: "execution",
        dispatched_at: null,
      });
      const later = "2026-10-01T01:00:00.000Z";
      expect(
        f.state.claimWebhookDelivery({
          delivery_id: "1",
          lane: "execution",
          owner: "a",
          now: new Date(Date.parse(later) + 3_600_000).toISOString(),
        }),
      ).not.toBeNull();
      expect(
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          ...receipt,
          delivery_id: "1",
          owner: "a",
        }),
      ).toBe(true);
      expect(f.state.getWebhookDelivery("1")?.command_claim_token).toBe(receipt.claim_token);
      // Simulate a crash immediately after the atomic commit, before onClaim can observe it.
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "b", now: later });
      expect(f.state.recoverWebhookDeliveries({ owner: "b", now: later })).toBe(1);
      expect(f.state.getPrCommand(key)).toBeNull();
      expect(
        f.state.claimWebhookDelivery({
          delivery_id: "1",
          lane: "execution",
          owner: "b",
          now: new Date(Date.parse(later) + 3_600_000).toISOString(),
        }),
      ).not.toBeNull();
      expect(
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          ...receipt,
          claim_token: "retry-claim",
          delivery_id: "1",
          owner: "b",
        }),
      ).toBe(true);
      expect(f.state.getPrCommand(key)?.status).toBe("claimed");
      expect(f.state.getWebhookDelivery("1")?.status).toBe("running");
    } finally {
      fault?.mockRestore();
      await f.close();
    }
  });
}

test("spend ordering uses creation time and numeric IDs; free commands never win", async () => {
  const f = await webhookWorkerFixture();
  try {
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
    for (const [id, command] of [
      ["2", "fix"],
      ["10", "review"],
      ["9", "ultrareview"],
    ] as const) {
      f.delivery(id, { command });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: id, lane: "ack", owner: "a", now: at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery(id)),
        delivery_id: id,
        owner: "a",
        now: at,
        status: "queued",
      });
    }
    expect(f.state.firstWebhookSpend({ repo: "owner/repo", pr: 1 })?.comment_id).toBe("9");
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "2", lane: "execution", owner: "a", now: at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("2")),
      delivery_id: "2",
      owner: "a",
      now: at,
      status: "superseded",
    });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "9", lane: "execution", owner: "a", now: at }),
    ).not.toBeNull();
    expect(f.state.getWebhookDelivery("10")?.spend_blocked_by).toBe("9");
    expect(f.state.getWebhookDelivery("9")?.spend_blocked_by).toBeNull();
    expect(f.state.getWebhookDelivery("2")?.spend_blocked_by).toBeNull();
  } finally {
    await f.close();
  }
});

for (const dispatched of [false, true]) {
  test(`a ${dispatched ? "dispatched" : "running"} spend retains a delayed older blocker only after dispatch`, async () => {
    const f = await webhookWorkerFixture();
    const scope = { repo: "owner/repo", pr: 1 };
    try {
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
      f.delivery("10");
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "10", lane: "ack", owner: "a", now: at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("10")),
        delivery_id: "10",
        owner: "a",
        now: at,
        status: "queued",
      });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "10", lane: "execution", owner: "a", now: at }),
      ).not.toBeNull();
      if (dispatched) {
        f.state.claimWebhookPrCommand({
          ...webhookClaimFence(f.state.getWebhookDelivery("10")),
          delivery_id: "10",
          owner: "a",
          repo: "owner/repo",
          pr: 1,
          comment_id: "10",
          command: "review",
          actor: "owner",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: at,
          claim_token: "dispatch",
        });
      }
      if (dispatched)
        expect(
          f.state.markWebhookDispatched({
            prepared_head: "a".repeat(40),
            ...webhookClaimFence(f.state.getWebhookDelivery("10")),
            delivery_id: "10",
            owner: "a",
            now: at,
          }),
        ).toBe(true);

      f.delivery("9", { created_at: "2026-09-30T23:59:00.000Z" });
      const acknowledged = f.state.claimWebhookDelivery({
        delivery_id: "9",
        lane: "ack",
        owner: "a",
        now: at,
      });
      expect(acknowledged?.spend_blocked_by).toBe("10");
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("9")),
        delivery_id: "9",
        owner: "a",
        now: at,
        status: "queued",
      });
      expect(f.state.firstWebhookSpend(scope)?.comment_id).toBe("10");
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("10")),
        delivery_id: "10",
        owner: "a",
        now: at,
        status: "superseded",
      });
      const execution = f.state.claimWebhookDelivery({
        delivery_id: "9",
        lane: "execution",
        owner: "a",
        now: at,
      });
      expect(execution?.spend_blocked_by).toBe(dispatched ? "10" : null);
    } finally {
      await f.close();
    }
  });
}

test("starting a due newer spend does not overtake an older deferred spend", async () => {
  const f = await webhookWorkerFixture();
  try {
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
    for (const id of ["9", "10"]) {
      f.delivery(id);
      expect(
        f.state.claimWebhookDelivery({ delivery_id: id, lane: "ack", owner: "a", now: at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery(id)),
        delivery_id: id,
        owner: "a",
        now: at,
        status: "queued",
      });
    }
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "9", lane: "execution", owner: "a", now: at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("9")),
      delivery_id: "9",
      owner: "a",
      now: at,
      status: "deferred",
      phase: "execution",
    });
    const execution = f.state.claimWebhookDelivery({
      delivery_id: "10",
      lane: "execution",
      owner: "a",
      now: at,
    });
    expect(execution?.spend_blocked_by).toBe("9");
    expect(f.state.getWebhookDelivery("9")?.spend_blocked_by).toBeNull();
  } finally {
    await f.close();
  }
});

test("acknowledgement to execution resets the phase attempt counter", async () => {
  const f = await webhookWorkerFixture();
  try {
    f.delivery("1");
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", lane: "ack", owner: "a", now: at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("1")),
      delivery_id: "1",
      owner: "a",
      now: at,
      status: "queued",
    });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", lane: "execution", owner: "a", now: at })?.attempts,
    ).toBe(1);
  } finally {
    await f.close();
  }
});

test("callback settlement fences displaced owners and never replays dispatched work", async () => {
  const f = await webhookWorkerFixture();
  const key = { repo: "owner/repo", pr: 1, comment_id: "1" };
  try {
    f.delivery("1");
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", lane: "ack", owner: "a", now: at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("1")),
      delivery_id: "1",
      owner: "a",
      now: at,
      status: "queued",
    });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", lane: "execution", owner: "a", now: at }),
    ).not.toBeNull();
    f.state.claimPrCommand({
      ...key,
      command: "review",
      actor: "owner",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: at,
      claim_token: "bound",
    });
    f.state.bindWebhookCommandClaim({
      ...webhookClaimFence(f.state.getWebhookDelivery("1")),
      delivery_id: "1",
      owner: "a",
      token: "bound",
    });
    if (!f.state.getPrCommand({ repo: "owner/repo", pr: 1, comment_id: "1" }))
      f.state.claimWebhookPrCommand({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "a",
        repo: "owner/repo",
        pr: 1,
        comment_id: "1",
        command: "review",
        actor: "owner",
        target_head: "a".repeat(40),
        body_digest: "b".repeat(64),
        created_at: at,
        claim_token: "dispatch",
      });
    f.state.markWebhookDispatched({
      prepared_head: "a".repeat(40),
      ...webhookClaimFence(f.state.getWebhookDelivery("1")),
      delivery_id: "1",
      owner: "a",
      now: at,
    });
    expect(f.state.releaseUndispatchedPrCommand({ ...key, claim_token: "bound" })).toBe(false);
    expect(() =>
      f.state.settleWebhookCallback({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "stale",
        now: at,
      }),
    ).toThrow("ownership lost");
    expect(f.state.getWebhookDelivery("1")?.status).toBe("running");
    f.state.settleWebhookCallback({
      ...webhookClaimFence(f.state.getWebhookDelivery("1")),
      delivery_id: "1",
      owner: "a",
      now: at,
    });
    expect(f.state.getWebhookDelivery("1")).toMatchObject({
      status: "deferred",
      retry_phase: "cleanup",
      attempts: 1,
      dispatched_at: at,
    });
    expect(f.state.getPrCommand(key)?.status).toBe("failed");
    expect(
      f.state.claimWebhookDelivery({
        delivery_id: "1",
        lane: "execution",
        owner: "a",
        now: "2026-10-01T01:00:00.000Z",
      })?.retry_phase,
    ).toBe("cleanup");
  } finally {
    await f.close();
  }
});

test("dispatched recovery is cleanup-only, not another execution", async () => {
  const f = await webhookWorkerFixture();
  try {
    f.delivery("1");
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "a", now: at });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", lane: "ack", owner: "a", now: at }),
    ).not.toBeNull();
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "a",
        now: at,
        status: "queued",
      }),
    ).toBe(true);
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "1", lane: "execution", owner: "a", now: at }),
    ).not.toBeNull();
    f.state.claimWebhookPrCommand({
      ...webhookClaimFence(f.state.getWebhookDelivery("1")),
      delivery_id: "1",
      owner: "a",
      repo: "owner/repo",
      pr: 1,
      comment_id: "1",
      command: "review",
      actor: "owner",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: at,
      claim_token: "dispatch",
    });
    expect(
      f.state.markWebhookDispatched({
        prepared_head: "a".repeat(40),
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "a",
        now: at,
      }),
    ).toBe(true);
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "a",
        now: at,
        status: "queued",
      }),
    ).toBe(false);
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "b", now: "2026-10-01T00:10:00.000Z" });
    f.state.recoverWebhookDeliveries({ owner: "b", now: at });
    expect(f.state.nextWebhookDelivery("execution", "2026-10-01T00:01:00.000Z")?.retry_phase).toBe("cleanup");
    expect(
      f.state.markWebhookDispatched({
        prepared_head: "a".repeat(40),
        ...webhookClaimFence(f.state.getWebhookDelivery("1")),
        delivery_id: "1",
        owner: "a",
        now: at,
      }),
    ).toBe(false);
  } finally {
    await f.close();
  }
});
