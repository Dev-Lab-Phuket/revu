import { expect, spyOn, test } from "bun:test";
import { compositePhase, effectPolicy, transitionDelivery } from "../src/webhook/lifecycle.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

for (const available of [false, true]) {
  test(`removed repo eyes cleanup with App installation ${available ? "available" : "unavailable"}`, async () => {
    const f = await serviceFixture();
    f.enqueue();
    f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
    f.state.recordPrCommandReactionAdded({ ...f.key, content: "eyes", reaction_id: "4" });
    const resolve = async () => {
      if (!available) throw new Error("offline installation unavailable");
      return { expectedBotLogin: "revu[bot]" };
    };
    const list = spyOn(f.provider, "listIssueCommentReactions");
    const worker = startWebhookService({
      ...f,
      repositories: [],
      owner: "worker",
      mode: "execute",
      now: f.clock.now,
      resolveCleanupIdentity: resolve,
    });
    try {
      await f.clock.advance(60_010);
      if (available) {
        expect(f.effects).toEqual(["delete"]);
        expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
      } else {
        expect(f.effects).toEqual([]);
        expect(list).not.toHaveBeenCalled();
        expect(f.state.listStuckCommandEffects()[0]).toMatchObject({ effect: "eyes-delete" });
        expect(f.state.listCommandEyesWork(new Date(f.clock.now()).toISOString())).toEqual([]);
      }
      expect(f.state.getPrCommand(f.key)).toBeNull();
    } finally {
      await worker.stop();
      f.state.close();
    }
  });
}

for (const status of ["claimed", "completed", "failed"] as const) {
  test(`unconfigured ${status} receipt cannot publish or spin in maintenance`, async () => {
    const f = await serviceFixture();
    f.state.claimPrCommand({
      ...f.key,
      command: "review",
      actor: "owner",
      created_at: f.at,
      claim_token: "token",
      body_digest: "c".repeat(64),
      target_head: "a".repeat(40),
    });
    if (status !== "claimed")
      f.state.finishPrCommand({ ...f.key, claim_token: "token", status, reply: "reply" });
    f.enqueue();
    f.state.retireUnconfiguredWebhookRepositories({ owner: "worker", configuredRepos: [], now: f.at });
    try {
      const w = f.state.getWebhookDelivery("d");
      const c = f.state.getPrCommand(f.key);
      if (!w || !c) throw new Error("Missing retirement evidence");
      expect(c.stuck_at).toBeTruthy();
      expect(compositePhase(w, c)).toBe("retired");
      for (const effect of ["eyes-add", "reply", "ack-add", "runner", "fix-ref"] as const)
        expect(
          effectPolicy(
            { phase: compositePhase(w, c), trustedIntent: true, replyConfirmed: true, fixPublication: true },
            effect,
            f.at,
          ).allowed,
        ).toBe(false);
      expect(
        f.state.listCommandMaintenancePrs({
          at: "2027-01-01T00:00:00.000Z",
          staleBefore: "2027-01-01T00:00:00.000Z",
        }),
      ).toEqual([]);
    } finally {
      f.state.close();
    }
  });
}

test("claim CAS retires removed work without acquiring callback generation", async () => {
  const f = await serviceFixture();
  f.enqueue();
  try {
    const before = f.state.getWebhookDelivery("d");
    if (!before) throw new Error("Missing delivery");
    expect(
      f.state.claimWebhookDelivery({
        delivery_id: "d",
        owner: "worker",
        lane: "ack",
        now: f.at,
        configuredRepos: [],
      }),
    ).toBeNull();
    const after = f.state.getWebhookDelivery("d");
    expect(after).toMatchObject({
      retirement_reason: "unconfigured",
      claim_generation: before.claim_generation,
      worker_owner: null,
    });
    expect(
      f.state.claimPrCommand({
        ...f.key,
        command: "review",
        actor: "owner",
        created_at: f.at,
        body_digest: "c".repeat(64),
        claim_token: "poll",
        target_head: "a".repeat(40),
      }),
    ).toBe(false);
    expect(f.state.getPrCommand(f.key)).toBeNull();
    const next = transitionDelivery(
      { delivery: before },
      { type: "claim", lane: "ack", configured: false },
      f.at,
    );
    expect(next).toMatchObject({ status: "cancelled", retirement_reason: "unconfigured", effect: "none" });
  } finally {
    f.state.close();
  }
});
