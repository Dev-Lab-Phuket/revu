import { expect, spyOn, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { retireWebhookCommand } from "../src/webhook/retirement.ts";
import { startWebhookWorker } from "../src/webhook/worker.ts";
import { controlledWork } from "./helpers/webhook-worker/clock.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

for (const eyes of [false, true]) {
  test(`poll completion during failed acknowledgement stays eligible (eyes intent: ${eyes})`, async () => {
    const f = await webhookWorkerFixture();
    const pending = controlledWork();
    const errors: unknown[] = [];
    const key = { repo: "owner/repo", pr: 1, comment_id: "1" };
    let calls = 0;
    const worker = startWebhookWorker({
      state: f.state,
      clock: f.clock,
      owner: "worker",
      async acknowledge(row, context) {
        calls++;
        if (calls === 1) {
          if (eyes) f.state.recordPrCommandReactionIntent({ ...key, content: "eyes" });
          await pending.promise;
          throw new Error("transient DB failure before queueing");
        }
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(row),
            delivery_id: row.delivery_id,
            owner: context.owner,
            now: new Date(f.clock.now()).toISOString(),
            status: "superseded",
          }),
        ).toBe(true);
      },
      async execute() {
        throw new Error("must not execute poll receipt");
      },
      async maintain() {},
      onError: (error) => errors.push(error),
    });
    try {
      // Poll claimed before intake; completion may race a subsequent acknowledgement.
      expect(
        f.state.claimPrCommand({
          ...key,
          command: "review",
          actor: "owner",
          body_digest: "b".repeat(64),
          created_at: new Date(f.clock.now()).toISOString(),
          target_head: "a".repeat(40),
          claim_token: "poll",
        }),
      ).toBe(true);
      f.delivery("1");
      worker.notify();
      await f.clock.advance(0);
      expect(f.state.finishPrCommand({ ...key, claim_token: "poll", status: "completed" })).toBe(true);
      pending.resolve();
      await f.clock.advance(0);
      expect(f.state.getWebhookDelivery("1")).toMatchObject({
        status: "deferred",
        retry_phase: "authorization",
        acknowledged_at: null,
      });
      await f.clock.advance(60_000);
      expect(f.state.getWebhookDelivery("1")?.status).toBe("superseded");
      expect(f.state.countNonterminalWebhookDeliveries()).toBe(0);
      expect(errors).toHaveLength(1);
    } finally {
      pending.resolve();
      await worker.stop();
      await f.close();
    }
  });
}

test("rejected settlement transition keeps worker tracking until heartbeat retry", async () => {
  const f = await webhookWorkerFixture();
  const errors: unknown[] = [];
  let calls = 0;
  let fault: ReturnType<typeof spyOn> | undefined;
  const worker = startWebhookWorker({
    state: f.state,
    clock: f.clock,
    owner: "worker",
    async acknowledge(row, context) {
      if (++calls === 1) {
        fault = spyOn(f.state, "transitionWebhookDelivery").mockReturnValueOnce(false);
        throw new Error("callback failed");
      }
      expect(
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(row),
          delivery_id: row.delivery_id,
          owner: context.owner,
          now: new Date(f.clock.now()).toISOString(),
          status: "superseded",
        }),
      ).toBe(true);
    },
    async execute() {},
    async maintain() {},
    onError: (error) => errors.push(error),
  });
  try {
    f.delivery("1");
    worker.notify();
    await f.clock.advance(0);
    expect(f.state.getWebhookDelivery("1")?.status).toBe("running");
    expect(errors).toHaveLength(2);
    await f.clock.advance(120_000);
    expect(calls).toBe(2);
    expect(f.state.getWebhookDelivery("1")?.status).toBe("superseded");
  } finally {
    fault?.mockRestore();
    await worker.stop();
    await f.close();
  }
});

test("shutdown settlement failure still releases the service lease and reports failure", async () => {
  const f = await webhookWorkerFixture();
  const worker = startWebhookWorker({
    state: f.state,
    clock: f.clock,
    owner: "worker",
    async acknowledge() {},
    async execute() {},
    async maintain() {},
  });
  const fault = spyOn(f.state, "settleWebhookShutdown").mockImplementation(() => {
    throw new Error("settlement rejected");
  });
  try {
    f.delivery("1");
    expect(
      f.state.claimWebhookDelivery({
        delivery_id: "1",
        owner: "worker",
        lane: "ack",
        now: new Date(f.clock.now()).toISOString(),
      }),
    ).not.toBeNull();
    await expect(worker.stop()).rejects.toThrow("settlement rejected");
    expect(f.state.ownsWebhookWorker("worker")).toBe(false);
    expect(f.state.getWebhookDelivery("1")?.status).toBe("running");
  } finally {
    fault.mockRestore();
    await f.close();
  }
});

for (const recovery of ["callback", "shutdown", "restart"] as const) {
  for (const dispatched of [false, true]) {
    test(`${recovery} preserves claims when ${dispatched ? "completion" : "release"} CAS is rejected`, async () => {
      const f = await webhookWorkerFixture();
      let fault: ReturnType<typeof spyOn> | undefined;
      try {
        const input = f.delivery("1");
        const at = new Date(f.clock.now()).toISOString();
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
            claim_token: "webhook",
          }),
        ).toBe(true);
        if (dispatched)
          expect(
            f.state.markWebhookDispatched({
              prepared_head: "a".repeat(40),
              ...webhookClaimFence(f.state.getWebhookDelivery("1")),
              delivery_id: "1",
              owner: "worker",
              now: at,
            }),
          ).toBe(true);
        fault = spyOn(
          f.state,
          dispatched ? "finishPrCommand" : "releaseUndispatchedPrCommand",
        ).mockReturnValue(false);
        if (recovery === "callback")
          expect(() =>
            f.state.settleWebhookCallback({
              ...webhookClaimFence(f.state.getWebhookDelivery("1")),
              delivery_id: "1",
              owner: "worker",
              now: at,
            }),
          ).toThrow("settlement rejected");
        else if (recovery === "shutdown")
          expect(() => f.state.settleWebhookShutdown({ owner: "worker", now: at })).toThrow(
            "settlement rejected",
          );
        else {
          f.state.acquireServiceLease({
            name: "webhook-worker",
            owner: "next",
            now: "2026-10-01T00:10:00.000Z",
          });
          expect(() => f.state.recoverWebhookDeliveries({ owner: "next", now: at })).toThrow(
            "settlement rejected",
          );
        }
        expect(f.state.getPrCommand(input)?.status).toBe("claimed");
        expect(f.state.getWebhookDelivery("1")?.status).toBe("running");
      } finally {
        fault?.mockRestore();
        await f.close();
      }
    });
  }
}

for (const policy of ["acknowledgement", "execution", "retirement"] as const) {
  test(`${policy} surfaces a rejected delivery transition`, async () => {
    const f = await webhookWorkerFixture();
    const at = new Date(f.clock.now()).toISOString();
    let fault: ReturnType<typeof spyOn> | undefined;
    try {
      f.delivery("1");
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      let row = f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "ack", now: at });
      expect(row).not.toBeNull();
      if (policy === "execution") {
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          status: "queued",
          now: at,
        });
        row = f.state.claimWebhookDelivery({ delivery_id: "1", owner: "worker", lane: "execution", now: at });
        expect(row).not.toBeNull();
      }
      if (!row) throw new Error("missing delivery");
      const context = { owner: "worker", signal: new AbortController().signal, owns: () => true };
      const vcs = {
        getIssueComment: async () => {
          throw new Error("offline");
        },
      } as unknown as VcsProvider;
      fault = spyOn(f.state, "transitionWebhookDelivery").mockReturnValue(false);
      if (policy === "acknowledgement")
        await expect(
          acknowledgeWebhook(
            { state: f.state, vcs, maxCommandAgeHours: 24, expectedBotLogin: "revu[bot]", now: f.clock.now },
            row,
            context,
          ),
        ).rejects.toThrow("transition rejected");
      else if (policy === "retirement")
        await expect(
          retireWebhookCommand({ state: f.state, vcs }, row, context, "cancelled", f.clock.now()),
        ).rejects.toThrow("transition rejected");
      else {
        const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
        const repo = config.repos[0];
        if (!repo) throw new Error("missing repo");
        await expect(
          executeWebhook(
            {
              mode: "ack-only",
              state: f.state,
              now: f.clock.now,
              host: { config, repo, repoPath: ".", provider: vcs, state: f.state },
            },
            row,
            context,
          ),
        ).rejects.toThrow("transition rejected");
      }
    } finally {
      fault?.mockRestore();
      await f.close();
    }
  });
}
