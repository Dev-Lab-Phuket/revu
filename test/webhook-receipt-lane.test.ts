import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const at = "2026-10-01T00:00:00.000Z";
const recoveryAt = "2026-10-01T01:00:00.000Z";

for (const settlement of ["callback", "shutdown", "recovery"] as const)
  for (const lane of ["poll", "webhook"] as const)
    for (const status of ["queued", "running", "superseded"] as const)
      for (const heartbeat of ["fresh", "stale"] as const)
        test(`${settlement}: ${lane} receipt, W ${status}, ${heartbeat} heartbeat`, async () => {
          const f = await webhookWorkerFixture();
          const sql = new Database(f.env.REVU_STATE_PATH);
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
            const claim = { ...input, target_head: "a".repeat(40), claim_token: "command-token" };
            if (lane === "poll") {
              expect(f.state.claimPrCommand(claim)).toBe(true);
              expect(
                f.state.markPrCommandDispatched({ ...claim, prepared_head: "a".repeat(40), now: at }),
              ).toBe(true);
            } else {
              expect(
                f.state.claimWebhookDelivery({
                  delivery_id: "1",
                  owner: "worker",
                  lane: "execution",
                  now: at,
                }),
              ).not.toBeNull();
              expect(
                f.state.claimWebhookPrCommand({
                  ...claim,
                  ...webhookClaimFence(f.state.getWebhookDelivery("1")),
                  owner: "worker",
                }),
              ).toBe(true);
              expect(
                f.state.markWebhookDispatched({
                  ...webhookClaimFence(f.state.getWebhookDelivery("1")),
                  delivery_id: "1",
                  owner: "worker",
                  prepared_head: "a".repeat(40),
                  now: at,
                }),
              ).toBe(true);
            }
            // Persist legacy/racing queue shapes, retaining the real dispatch lane and token.
            // Poll's matching token is not authority; only the webhook execution generation owns C.
            sql.run(
              "UPDATE webhook_deliveries SET status = ?, worker_owner = ?, claim_lane = 'execution' WHERE delivery_id = '1'",
              [status, status === "running" ? "worker" : null],
            );
            sql.run("UPDATE pr_commands SET claimed_at = ?", [heartbeat === "fresh" ? recoveryAt : at]);
            const before = f.state.getPrCommand(input);
            expect(
              f.state.listClaimedPrCommands(input.repo, input.pr, "2026-10-01T00:50:00.000Z"),
            ).toHaveLength(heartbeat === "stale" ? 1 : 0);
            if (settlement === "callback")
              f.state.settleWebhookCallback({
                ...webhookClaimFence(f.state.getWebhookDelivery("1")),
                delivery_id: "1",
                owner: "worker",
                now: recoveryAt,
              });
            else if (settlement === "shutdown")
              f.state.settleWebhookShutdown({ owner: "worker", now: recoveryAt });
            else {
              expect(
                f.state.acquireServiceLease({
                  name: "webhook-worker",
                  owner: "replacement",
                  now: recoveryAt,
                }),
              ).toBe(true);
              expect(f.state.recoverWebhookDeliveries({ owner: "replacement", now: recoveryAt })).toBe(
                status === "running" ? 1 : 0,
              );
            }
            if (lane === "webhook" && status === "running") {
              expect(f.state.getPrCommand(input)?.status).toBe("failed");
              expect(f.state.getPrCommand(input)?.reply).toContain("Interrupted");
            } else {
              expect(f.state.getPrCommand(input)).toEqual(before);
              expect(f.state.listPendingPrCommands(input.repo, input.pr)).toEqual([]);
            }
          } finally {
            sql.close();
            await f.close();
          }
        });

for (const settlement of ["callback", "shutdown", "recovery"] as const)
  test(`${settlement} cannot settle a receipt bound to an earlier webhook generation`, async () => {
    const f = await webhookWorkerFixture();
    const sql = new Database(f.env.REVU_STATE_PATH);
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
        f.state.claimWebhookPrCommand({
          ...input,
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          owner: "worker",
          target_head: "a".repeat(40),
          claim_token: "old-token",
        }),
      ).toBe(true);
      expect(
        f.state.markWebhookDispatched({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          prepared_head: "a".repeat(40),
          now: at,
        }),
      ).toBe(true);
      sql.run(
        "UPDATE webhook_deliveries SET claim_generation = claim_generation + 1 WHERE delivery_id = '1'",
      );
      const before = f.state.getPrCommand(input);
      if (settlement === "callback")
        f.state.settleWebhookCallback({
          ...webhookClaimFence(f.state.getWebhookDelivery("1")),
          delivery_id: "1",
          owner: "worker",
          now: recoveryAt,
        });
      else if (settlement === "shutdown") f.state.settleWebhookShutdown({ owner: "worker", now: recoveryAt });
      else {
        f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: recoveryAt });
        f.state.recoverWebhookDeliveries({ owner: "replacement", now: recoveryAt });
      }
      expect(f.state.getPrCommand(input)).toEqual(before);
    } finally {
      sql.close();
      await f.close();
    }
  });

test("poll dispatch retires queued W before worker claim and crash recovery; poll completes normally", async () => {
  const f = await serviceFixture();
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repo");
  let claimAfterDispatch: unknown;
  let receiptAfterRecovery: unknown;
  const host = buildCommandHost({
    config: f.config,
    repo,
    repoPath: ".",
    pr: f.pr,
    provider: f.provider,
    state: f.state,
    expectedBotLogin: "revu[bot]",
    deps: {
      now: () => f.at,
      runner: f.runner,
      review: async (input) => {
        if (!input.wrapRunner) throw new Error("missing Runner fence");
        await input.wrapRunner(f.runner, f.pr.head_sha).run({ agent: "reviewer", cwd: ".", prompt: "" });
        const dispatched = f.state.getPrCommand(f.key);
        claimAfterDispatch = f.state.claimWebhookDelivery({
          delivery_id: "d",
          owner: "worker",
          lane: "execution",
          now: f.at,
        });
        // Simulate worker process death while the independent poll callback is live.
        f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
        expect(f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: f.at })).toBe(
          true,
        );
        f.state.recoverWebhookDeliveries({ owner: "replacement", now: f.at });
        receiptAfterRecovery = f.state.getPrCommand(f.key);
        expect(receiptAfterRecovery).toEqual(dispatched);
        expect(f.state.listPendingPrCommands(f.key.repo, f.key.pr)).toEqual([]);
        expect(f.effects).not.toContain("reply");
        return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
      },
    },
  });
  try {
    f.enqueue();
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "ack",
      now: f.at,
    });
    if (!delivery) throw new Error("missing ack claim");
    await acknowledgeWebhook(
      {
        state: f.state,
        vcs: f.provider,
        maxCommandAgeHours: 24,
        expectedBotLogin: "revu[bot]",
        now: f.clock.now,
      },
      delivery,
      { owner: "worker", signal: new AbortController().signal, owns: () => true },
    );
    expect(f.state.getWebhookDelivery("d")?.status).toBe("queued");
    const result = await processPrCommand({ ...host.opts, now: f.clock.now }, f.comment);
    expect(claimAfterDispatch).toBeNull();
    expect(receiptAfterRecovery).toMatchObject({ status: "claimed", dispatched_at: f.at });
    expect(result.reviewRan).toBe(true);
    expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "completed", acked_at: f.at });
    expect(f.state.getWebhookDelivery("d")).toMatchObject({
      status: "superseded",
      worker_owner: null,
      next_attempt_at: null,
    });
    expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
    expect(f.effects).not.toContain("reply");
    expect(f.effects).not.toContain("confused");
  } finally {
    host.release();
    f.state.close();
  }
});
