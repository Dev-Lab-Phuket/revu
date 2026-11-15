import { expect, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

test("acknowledgement that already delegated a prior poll receipt does not revoke dispatch", async () => {
  const f = await serviceFixture();
  const claim = {
    ...f.key,
    command: "review",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "poll",
  };
  try {
    expect(f.state.claimPrCommand(claim)).toBe(true);
    f.enqueue();
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "ack",
      now: f.at,
    });
    if (!delivery) throw new Error("missing acknowledgement");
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
    expect(f.state.getWebhookDelivery("d")?.status).toBe("superseded");
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at })).toBe(
      true,
    );
    expect(f.state.releaseUndispatchedPrCommand(claim)).toBe(false);
    // A late unbound delivery cannot revoke an already persisted dispatch.
    f.enqueue("new-delivery");
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at })).toBe(
      true,
    );
    expect(f.state.getPrCommand(claim)?.dispatched_at).toBe(f.at);
  } finally {
    f.state.close();
  }
});
for (const phase of ["pending_ack", "running", "deferred"] as const)
  test(`poll claim defers to webhook ${phase} without creating a receipt`, async () => {
    const f = await serviceFixture();
    try {
      f.enqueue();
      if (phase !== "pending_ack") {
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
        ).not.toBeNull();
        if (phase === "deferred")
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(f.state.getWebhookDelivery("d")),
            delivery_id: "d",
            owner: "worker",
            status: "deferred",
            phase: "authorization",
            now: f.at,
          });
      }
      expect(
        f.state.claimPrCommand({
          ...f.key,
          command: "review",
          actor: "owner",
          target_head: f.pr.head_sha,
          body_digest: "c".repeat(64),
          created_at: f.at,
          claim_token: "poll",
        }),
      ).toBe(false);
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getWebhookDelivery("d")?.status).toBe(phase);
    } finally {
      f.state.close();
    }
  });

for (const effect of ["runner", "review-post"] as const)
  for (const phase of ["pending_ack", "running"] as const)
    test(`poll claimed first then webhook ${phase}: ${effect} rejection releases instead of failing`, async () => {
      const f = await serviceFixture();
      const repo = f.config.repos[0];
      if (!repo) throw new Error("missing repo");
      let callbacks = 0;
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
            callbacks++;
            if (callbacks === 1) {
              f.enqueue();
              if (phase === "running")
                expect(
                  f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
                ).not.toBeNull();
            }
            if (effect === "review-post") input.onBeforeReviewPost?.("a".repeat(40));
            else {
              if (!input.wrapRunner) throw new Error("missing wrapper");
              await input
                .wrapRunner(f.runner, "a".repeat(40))
                .run({ agent: "reviewer", cwd: ".", prompt: "" });
            }
            return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
          },
        },
      });
      try {
        const result = await processPrCommand({ ...host.opts, now: f.clock.now }, f.comment);
        expect(result).toMatchObject({ reviewRan: false, dispatch: "deferred" });
        expect(f.state.getPrCommand(f.key)).toBeNull();
        expect(f.effects).not.toContain("run");
        expect(f.effects).not.toContain("reply");
        expect(f.state.getWebhookDelivery("d")?.dispatched_at).toBeNull();
        const delivery =
          phase === "running"
            ? f.state.getWebhookDelivery("d")
            : f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at });
        expect(delivery).not.toBeNull();
        if (!delivery) throw new Error("missing acknowledgement claim");
        await acknowledgeWebhook(
          {
            state: f.state,
            vcs: f.provider,
            maxCommandAgeHours: 24,
            expectedBotLogin: "revu[bot]",
            now: f.clock.now,
          },
          delivery,
          {
            owner: "worker",
            signal: new AbortController().signal,
            owns: () => f.state.ownsWebhookWorker("worker"),
          },
        );
        expect(f.state.getWebhookDelivery("d")?.status).toBe("queued");
        // Once acknowledged, the shared poll lane may execute exactly once.
        const retry = await processPrCommand({ ...host.opts, now: f.clock.now }, f.comment);
        expect(retry.reviewRan).toBe(true);
        expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
        expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(f.at);
        expect(callbacks).toBe(2);
      } finally {
        host.release();
        f.state.close();
      }
    });

test("a rejected stale poll token cannot release a different claim or dispatched work", async () => {
  const f = await serviceFixture();
  const claim = {
    ...f.key,
    command: "review",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "current",
  };
  try {
    expect(f.state.claimPrCommand(claim)).toBe(true);
    f.enqueue();
    expect(
      f.state.markPrCommandDispatched({
        prepared_head: "a".repeat(40),
        ...claim,
        claim_token: "stale",
        now: f.at,
      }),
    ).toBe(false);
    expect(f.state.getPrCommand(f.key)?.claim_token).toBe("current");
    // Explicit dispatch evidence, not absence of a webhook row, fences release.
    expect(f.state.releaseUndispatchedPrCommand(claim)).toBe(true);
    f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: f.at });
    const other = { ...claim, comment_id: "124" };
    expect(f.state.claimPrCommand(other)).toBe(true);
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...other, now: f.at })).toBe(
      true,
    );
    expect(f.state.releaseUndispatchedPrCommand(other)).toBe(false);
    expect(f.state.getPrCommand(other)?.dispatched_at).toBe(f.at);
  } finally {
    f.state.close();
  }
});
