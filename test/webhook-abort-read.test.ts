import { expect, spyOn, test } from "bun:test";
import type { IssueComment, PrInfo } from "../src/vcs/provider.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import {
  WEBHOOK_DEFERRAL_TABLE,
  webhookClaimFence,
  webhookDeferredReason,
} from "../src/webhook/lifecycle.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

async function fixture() {
  const f = await serviceFixture();
  f.enqueue();
  expect(
    f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
  ).not.toBeNull();
  f.state.recordWebhookHead({
    ...webhookClaimFence(f.state.getWebhookDelivery("d")),
    delivery_id: "d",
    owner: "worker",
    head: f.pr.head_sha,
  });
  f.state.transitionWebhookDelivery({
    ...webhookClaimFence(f.state.getWebhookDelivery("d")),
    delivery_id: "d",
    owner: "worker",
    status: "queued",
    now: f.at,
  });
  const delivery = f.state.claimWebhookDelivery({
    delivery_id: "d",
    owner: "worker",
    lane: "execution",
    now: f.at,
  });
  if (!delivery) throw new Error("missing execution claim");
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repo");
  const controller = new AbortController();
  return {
    ...f,
    controller,
    delivery,
    context: {
      owner: "worker",
      signal: controller.signal,
      owns: () => f.state.ownsWebhookWorker("worker"),
    },
    options: {
      mode: "execute" as const,
      state: f.state,
      now: () => f.clock.now(),
      host: {
        config: f.config,
        repo,
        repoPath: ".",
        provider: f.provider,
        state: f.state,
        deps: { runner: f.runner },
      },
    },
  };
}

test("already-aborted execution does not start a PR read while ownership remains valid", async () => {
  const f = await fixture();
  const read = spyOn(f.provider, "prInfo");
  try {
    f.controller.abort(new Error("shutdown"));
    expect(f.context.owns()).toBe(true);
    await executeWebhook(f.options, f.delivery, f.context);
    expect(read).not.toHaveBeenCalled();
    expect(f.state.getWebhookDelivery("d")).toMatchObject({
      status: "deferred",
      retry_phase: "execution",
    });
    expect(f.state.getPrCommand(f.key)).toBeNull();
    expect(f.effects).toEqual([]);
  } finally {
    read.mockRestore();
    f.state.close();
  }
});

for (const stage of ["pr", "comment", "before-read"] as const) {
  test(`metadata deferral survives shutdown at ${stage} and comment failures through deadline`, async () => {
    const f = await fixture();
    const prRead = f.provider.prInfo;
    const commentRead = f.provider.getIssueComment;
    const claim = async () => {
      const due = f.state.getWebhookDelivery("d")?.next_attempt_at;
      if (!due) throw new Error("missing retry due");
      await f.clock.advance(Date.parse(due) - f.clock.now());
      expect(f.state.renewServiceLease({ name: "webhook-worker", owner: "worker", now: due })).toBe(true);
      const row = f.state.claimWebhookDelivery({
        delivery_id: "d",
        owner: "worker",
        lane: "execution",
        now: due,
      });
      if (!row) throw new Error("missing retry claim");
      return row;
    };
    try {
      f.provider.prInfo = async () => {
        throw new Error("metadata unavailable");
      };
      await executeWebhook(f.options, f.delivery, f.context);
      const retry = await claim();
      expect(retry).toMatchObject({ retry_phase: "metadata", attempts: 2 });
      const abort = async () => {
        f.controller.abort(new Error("shutdown during read"));
        throw f.controller.signal.reason;
      };
      if (stage === "comment") f.provider.getIssueComment = abort;
      else if (stage === "pr") f.provider.prInfo = abort;
      else f.controller.abort(new Error("shutdown before read"));
      await executeWebhook(f.options, retry, f.context);
      const deferred = f.state.getWebhookDelivery("d");
      expect(deferred).toMatchObject({
        status: "deferred",
        retry_phase: "metadata",
        attempts: retry.attempts,
        last_error: WEBHOOK_DEFERRAL_TABLE.metadata.code,
        next_attempt_at: new Date(f.clock.now() + 120_000).toISOString(),
      });
      if (!deferred) throw new Error("missing deferral");
      expect(webhookDeferredReason(deferred)).toBe("pr_metadata_retry");
      expect(f.state.getPrCommand(f.key)).toBeNull();

      // A restarted callback cannot get past comment reads before the fixed deadline.
      const context = { ...f.context, signal: new AbortController().signal };
      f.provider.prInfo = prRead;
      f.provider.getIssueComment = async () => {
        throw new Error("comment unavailable");
      };
      let attempts = retry.attempts;
      while (!f.state.getPrCommand(f.key)) {
        const row = await claim();
        expect(row.attempts).toBe(++attempts);
        await executeWebhook(f.options, row, context);
        const persisted = f.state.getWebhookDelivery("d");
        if (persisted?.status === "deferred")
          expect(persisted).toMatchObject({
            retry_phase: "metadata",
            attempts,
            last_error: WEBHOOK_DEFERRAL_TABLE.metadata.code,
          });
      }
      expect(f.state.getPrCommand(f.key)).toMatchObject({
        status: "failed",
        result: WEBHOOK_DEFERRAL_TABLE.metadata.failure,
      });
      expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      expect(f.effects).not.toContain("run");
    } finally {
      f.provider.prInfo = prRead;
      if (commentRead) f.provider.getIssueComment = commentRead;
      f.state.close();
    }
  });
}

for (const stage of ["pr", "comment"] as const) {
  test(`${stage} read rejection is observed when the provider aborts before returning its promise`, async () => {
    const f = await fixture();
    const pending = Promise.withResolvers<PrInfo & IssueComment>();
    const observed = spyOn(pending.promise, "then");
    const read = () => {
      f.controller.abort(new Error("shutdown during read"));
      return pending.promise;
    };
    if (stage === "pr") f.provider.prInfo = read;
    else f.provider.getIssueComment = read;
    try {
      await executeWebhook(f.options, f.delivery, f.context);
      expect(observed).toHaveBeenCalled();
      expect(f.state.getWebhookDelivery("d")).toMatchObject({
        status: "deferred",
        retry_phase: "execution",
      });
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.effects).toEqual([]);
    } finally {
      // Keep the failing baseline safe too: attach this test's fallback observer
      // only after asserting that production installed its own rejection handler.
      const settled = pending.promise.catch(() => {});
      pending.reject(new Error("late provider rejection"));
      await settled;
      observed.mockRestore();
      f.state.close();
    }
  });
}
