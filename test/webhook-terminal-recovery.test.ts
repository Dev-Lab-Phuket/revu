import { expect, spyOn, test } from "bun:test";
import { executeWebhook } from "../src/webhook/execution.ts";
import { LIVE_PR_READ_TABLE, webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

for (const [phase, required] of Object.entries(LIVE_PR_READ_TABLE)) {
  test(`live PR dependency: ${phase}`, () => {
    expect(required).toBe(!["reply-pending", "reply-confirmed", "retired"].includes(phase));
  });
}

test("silent retirement cleans eyes during a PR metadata outage without inventing a receipt", async () => {
  const f = await serviceFixture();
  const reads = spyOn(f.provider, "prInfo").mockRejectedValue(new Error("GraphQL unavailable"));
  let worker: ReturnType<typeof startWebhookService> | undefined;
  try {
    f.enqueue();
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "ack",
      now: f.at,
    });
    if (!delivery) throw new Error("missing acknowledgement claim");
    f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
    f.state.recordPrCommandReactionAdded({ ...f.key, content: "eyes", reaction_id: "4" });
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(delivery),
        delivery_id: "d",
        owner: "worker",
        status: "cancelled",
        now: f.at,
      }),
    ).toBe(true);
    worker = startWebhookService({ ...f, owner: "worker", mode: "execute", now: f.clock.now });
    await f.clock.advance(120_000);
    expect(f.state.getPrCommand(f.key)).toBeNull();
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
    expect(f.effects).toEqual(["delete"]);
    expect(reads).not.toHaveBeenCalled();
  } finally {
    await worker?.stop();
    reads.mockRestore();
    f.state.close();
  }
});

for (const lane of ["maintenance", "execution"] as const) {
  for (const status of ["completed", "refused", "failed"] as const) {
    for (const confirmed of [false, true]) {
      test(`${lane} delivers ${status}/${confirmed ? "reply-confirmed" : "reply-pending"} receipt without a live PR read`, async () => {
        const f = await serviceFixture();
        let worker: ReturnType<typeof startWebhookService> | undefined;
        const reads = spyOn(f.provider, "prInfo").mockRejectedValue(new Error("GraphQL rate limited"));
        try {
          if (lane === "execution") {
            f.enqueue();
            expect(
              f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
            ).not.toBeNull();
            expect(
              f.state.transitionWebhookDelivery({
                ...webhookClaimFence(f.state.getWebhookDelivery("d")),
                delivery_id: "d",
                owner: "worker",
                status: "queued",
                now: f.at,
              }),
            ).toBe(true);
          }
          expect(
            f.state.claimPrCommand({
              ...f.key,
              command: "review",
              actor: "owner",
              target_head: f.pr.head_sha,
              body_digest: "c".repeat(64),
              created_at: f.at,
              claim_token: "receipt",
            }),
          ).toBe(true);
          expect(
            f.state.finishPrCommand({
              ...f.key,
              claim_token: "receipt",
              status,
              reply: "Durable terminal reply",
            }),
          ).toBe(true);
          if (confirmed) f.state.markPrCommandReplyPosted(f.key);
          f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
          f.state.recordPrCommandReactionAdded({ ...f.key, content: "eyes", reaction_id: "4" });
          if (lane === "maintenance") {
            // A stale claim on the same PR must not gate terminal effects either.
            expect(
              f.state.claimPrCommand({
                ...f.key,
                comment_id: "124",
                command: "review",
                actor: "owner",
                target_head: f.pr.head_sha,
                body_digest: "d".repeat(64),
                created_at: f.at,
                claim_token: "stale",
              }),
            ).toBe(true);
            await f.clock.advance(11 * 60_000);
            worker = startWebhookService({ ...f, owner: "worker", mode: "execute", now: f.clock.now });
            await f.clock.advance(120_000);
          } else {
            const delivery = f.state.claimWebhookDelivery({
              delivery_id: "d",
              owner: "worker",
              lane: "execution",
              now: f.at,
            });
            if (!delivery) throw new Error("missing execution claim");
            const repo = f.config.repos[0];
            if (!repo) throw new Error("missing repo");
            await executeWebhook(
              {
                mode: "execute",
                state: f.state,
                now: f.clock.now,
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
              {
                owner: "worker",
                owns: () => f.state.ownsWebhookWorker("worker"),
                signal: new AbortController().signal,
              },
            );
            expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
            expect(reads).not.toHaveBeenCalled();
          }
          expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
          expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
          expect(f.effects).toEqual([
            ...(confirmed ? [] : ["reply"]),
            ...(status === "completed" ? [] : ["confused"]),
            "delete",
          ]);
        } finally {
          await worker?.stop();
          reads.mockRestore();
          f.state.close();
        }
      });
    }
  }
}
