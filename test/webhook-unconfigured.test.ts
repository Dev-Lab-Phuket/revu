import { expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWebhookStatus } from "../src/cli/webhook.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { VcsWriteNotDispatched } from "../src/vcs/provider.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

for (const phase of ["pending_ack", "queued", "authorization", "execution", "metadata"] as const) {
  test(`removed repository retires ${phase} without callbacks and stays retired after re-add`, async () => {
    const f = await serviceFixture();
    f.enqueue();
    if (phase !== "pending_ack") {
      let d = f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at });
      if (!d) throw new Error("Missing acknowledgement claim");
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(d),
        delivery_id: "d",
        owner: "worker",
        status: phase === "authorization" ? "deferred" : "queued",
        now: f.at,
      });
      if (phase === "execution" || phase === "metadata") {
        d = f.state.claimWebhookDelivery({
          delivery_id: "d",
          owner: "worker",
          lane: "execution",
          now: f.at,
        });
        if (!d) throw new Error("Missing execution claim");
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(d),
          delivery_id: "d",
          owner: "worker",
          status: "deferred",
          phase,
          now: f.at,
        });
      }
    }
    const read = spyOn(f.provider, "getIssueComment");
    const worker = startWebhookService({
      ...f,
      repositories: [],
      owner: "worker",
      mode: "execute",
      now: f.clock.now,
    });
    try {
      await f.clock.advance(10);
      expect(f.state.getWebhookDelivery("d")).toMatchObject({
        status: "cancelled",
        retirement_reason: "unconfigured",
        worker_owner: null,
        next_attempt_at: null,
      });
      expect(read).not.toHaveBeenCalled();
      expect(f.effects).toEqual([]);
      const result = await runWebhookStatus({ state: f.state, outputFormat: "json", stdout: () => {} });
      expect(result.recent[0]).toMatchObject({ retirement_reason: "unconfigured" });
      await f.clock.advance(120_000);
      expect(f.state.getWebhookDelivery("d")?.attempts).toBeLessThanOrEqual(1);
    } finally {
      await worker.stop();
    }
    f.state.acquireServiceLease({
      name: "webhook-worker",
      owner: "worker",
      now: new Date(f.clock.now()).toISOString(),
    });
    const again = startWebhookService({ ...f, owner: "worker", mode: "execute", now: f.clock.now });
    try {
      await f.clock.advance(10);
      expect(read).not.toHaveBeenCalled();
      expect(f.state.getWebhookDelivery("d")).toMatchObject({ retirement_reason: "unconfigured" });
    } finally {
      await again.stop();
      f.state.close();
    }
  });
}

for (const effect of ["reply", "eyes", "ack", "review-success-delete"] as const) {
  test(`maintenance fences ${effect} when configuration is withdrawn during transport authentication`, async () => {
    const f = await serviceFixture();
    const repo = f.config.repos[0];
    if (!repo) throw new Error("Missing repository");
    const status = effect === "ack" ? "failed" : "completed";
    f.state.claimPrCommand({
      ...f.key,
      claim_token: "terminal",
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
    });
    expect(
      f.state.finishPrCommand({
        ...f.key,
        claim_token: "terminal",
        status,
        reply: status === "completed" ? "Completed" : "Review failed",
        at: f.at,
      }),
    ).toBe(true);
    f.enqueue();
    const pending = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "ack",
      now: f.at,
    });
    if (!pending) throw new Error("Missing acknowledgement claim");
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(pending),
      delivery_id: "d",
      owner: "worker",
      status: "superseded",
      now: f.at,
    });
    if (effect === "eyes") f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
    if (effect === "ack" || effect === "review-success-delete")
      f.state.markPrCommandReplyPosted({ ...f.key, at: f.at });
    if (effect === "review-success-delete") {
      f.state.recordPrCommandReactionIntent({ ...f.key, content: "+1" });
      f.state.recordPrCommandReactionAdded({ ...f.key, content: "+1", reaction_id: "81" });
    }
    const dir = await mkdtemp(join(tmpdir(), "revu-maintenance-withdrawal-"));
    const bin = join(dir, "gh.ts");
    const log = join(dir, "sent");
    await Bun.write(
      bin,
      `#!/usr/bin/env bun\nawait Bun.stdin.text();\nawait Bun.write(${JSON.stringify(log)}, 'sent');\nprocess.stdout.write('{}');\n`,
    );
    await chmod(bin, 0o755);
    const authenticating = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    let rejected: unknown;
    const gh = new GhVcsProvider(bin, {
      tokenForRepo: async () => {
        authenticating.resolve();
        await resume.promise;
        return "offline-token";
      },
    });
    const provider = {
      ...f.provider,
      deleteIssueCommentReaction: async (...args: Parameters<typeof gh.deleteIssueCommentReaction>) => {
        try {
          return await gh.deleteIssueCommentReaction(...args);
        } catch (error) {
          rejected = error;
          throw error;
        } finally {
          finished.resolve();
        }
      },
      postIssueComment: async (...args: Parameters<typeof gh.postIssueComment>) => {
        try {
          return await gh.postIssueComment(...args);
        } catch (error) {
          rejected = error;
          throw error;
        } finally {
          finished.resolve();
        }
      },
      addIssueCommentReaction: async (...args: Parameters<typeof gh.addIssueCommentReaction>) => {
        try {
          return await gh.addIssueCommentReaction(...args);
        } catch (error) {
          rejected = error;
          throw error;
        } finally {
          finished.resolve();
        }
      },
    };
    const worker = startWebhookService({
      ...f,
      provider,
      owner: "worker",
      mode: "ack-only",
      now: f.clock.now,
      resolveCleanupIdentity: async () => {
        throw new Error("Offline cleanup identity unavailable");
      },
    });
    try {
      await f.clock.advance(60_000);
      await authenticating.promise;
      f.config.repos = [];
      resume.resolve();
      await finished.promise;
      await f.clock.flush();
      expect(rejected).toBeInstanceOf(VcsWriteNotDispatched);
      expect(await Bun.file(log).exists()).toBe(false);
      expect(f.state.getWebhookDelivery("d")).toMatchObject({
        status: "cancelled",
        retirement_reason: "unconfigured",
      });
      expect(f.state.getPrCommand(f.key)).toMatchObject({ status, delivery_owner: null });
      if (effect === "review-success-delete") {
        expect(f.state.getPrCommandReaction({ ...f.key, content: "+1" })).toMatchObject({
          reaction_id: "81",
          removed_at: null,
          deleted_reaction_id: null,
        });
      }
      expect(f.state.getPrCommand(f.key)?.stuck_at).toBeTruthy();
      const retired = f.state.getPrCommand(f.key);
      f.config.repos = [repo];
      await f.clock.advance(120_000);
      expect(f.state.getPrCommand(f.key)).toEqual(retired);
      expect(await Bun.file(log).exists()).toBe(false);
    } finally {
      resume.resolve();
      await worker.stop();
      f.state.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("maintenance retires live configuration removal even for future-due work", async () => {
  const f = await serviceFixture();
  f.enqueue();
  const delivery = f.state.claimWebhookDelivery({
    delivery_id: "d",
    owner: "worker",
    lane: "ack",
    now: f.at,
  });
  if (!delivery) throw new Error("Missing delivery");
  f.state.transitionWebhookDelivery({
    ...webhookClaimFence(delivery),
    delivery_id: "d",
    owner: "worker",
    status: "deferred",
    now: new Date(f.clock.now() + 3_600_000).toISOString(),
  });
  const worker = startWebhookService({ ...f, owner: "worker", mode: "execute", now: f.clock.now });
  try {
    f.config.repos = [];
    await f.clock.advance(60_000);
    expect(f.state.getWebhookDelivery("d")).toMatchObject({
      status: "cancelled",
      retirement_reason: "unconfigured",
      next_attempt_at: null,
    });
    expect(f.effects).toEqual([]);
  } finally {
    await worker.stop();
    f.state.close();
  }
});

test("removed repository rows cannot exhaust configured queue admission", async () => {
  const f = await serviceFixture();
  try {
    f.enqueue();
    const old = f.state.getWebhookDelivery("d");
    if (!old) throw new Error("Missing delivery");
    expect(
      f.state.admitWebhookDelivery({ ...old, delivery_id: "new", repo: "o/other" }, {
        status: "pending_ack",
        max_queue: 1,
        configuredRepos: ["o/other"],
      } as Parameters<typeof f.state.admitWebhookDelivery>[1]).status,
    ).toBe("inserted");
  } finally {
    f.state.close();
  }
});
