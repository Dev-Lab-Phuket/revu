import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { addCommandEyes, removeCommandEyes } from "../src/feedback/command-reactions.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { VcsWriteNotDispatched } from "../src/vcs/provider.ts";
import { EFFECT_WRITE_FAILURE_TABLE, effectWrite } from "../src/webhook/lifecycle.ts";
import { checkedGhResponses } from "./helpers/webhook-worker/gh-responses.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

async function transport(slow = false) {
  const dir = await mkdtemp(join(tmpdir(), "revu-unsent-"));
  const bin = join(dir, "gh");
  const log = join(dir, "calls");
  const [reaction] = await checkedGhResponses([{ id: 4 }], (gh) =>
    gh.addIssueCommentReaction({ repo: "o/r", number: 1 }, "123", "eyes"),
  );
  await Bun.write(
    bin,
    `#!${process.execPath}\nimport {appendFileSync} from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, 'POST\\n');\n${slow ? "await Bun.sleep(10000);" : `console.log(JSON.stringify(${JSON.stringify(reaction)}));`}\n`,
  );
  await chmod(bin, 0o755);
  return { dir, bin, calls: async () => readFile(log, "utf8").catch(() => "") };
}

for (const failure of ["HTTP 500", "token refresh timed out", "ownership lost"])
  test(`eyes ${failure} before spawn settles only the unsent attempt and allows retry/cleanup`, async () => {
    const f = await serviceFixture();
    const t = await transport();
    let owns = true;
    let failing = true;
    const gh = new GhVcsProvider(t.bin, {
      tokenForRepo: async () => {
        if (failing) {
          if (failure === "ownership lost") owns = false;
          else throw new Error(failure);
        }
        return "offline-token";
      },
    });
    f.provider.addIssueCommentReaction = gh.addIssueCommentReaction.bind(gh);
    const opts = {
      state: f.state,
      ref: f.pr,
      vcs: f.provider,
      post: true,
      expectedBotLogin: "revu[bot]",
      now: f.clock.now,
    };
    try {
      await addCommandEyes(opts, "123", () => owns);
      expect(await t.calls()).toBe("");
      expect(f.state.hasUnresolvedEyes(f.key)).toBe(false);
      const intent = f.state.getCommandEffect({ ...f.key, effect: "eyes-add" });
      expect(intent?.attempts).toBe(1);
      expect(intent?.next_at).toBe(new Date(f.clock.now() + 60_000).toISOString());
      failing = false;
      owns = true;
      await addCommandEyes(opts, "123", () => owns);
      expect(await t.calls()).toBe("");
      await f.clock.advance(60_000);
      await addCommandEyes(opts, "123", () => owns);
      expect(await t.calls()).toBe("POST\n");
      expect(f.state.hasUnresolvedEyes(f.key)).toBe(false);
      f.enqueue();
      f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: new Date(f.clock.now()).toISOString() });
      expect(await removeCommandEyes(opts, "123", () => true)).toBe(true);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
    } finally {
      f.state.close();
      await rm(t.dir, { recursive: true, force: true });
    }
  });

for (const [classification, policy] of Object.entries(EFFECT_WRITE_FAILURE_TABLE))
  test(`shared effect failure table: ${classification}`, async () => {
    let settled = 0;
    const error =
      classification === "not-dispatched"
        ? new VcsWriteNotDispatched(new Error("auth"))
        : new Error("sent timeout");
    await expect(
      effectWrite(
        async () => {
          throw error;
        },
        () => {
          settled++;
        },
      ),
    ).rejects.toBe(error);
    expect(settled).toBe(policy.settle ? 1 : 0);
  });

for (const phase of ["auth", "env", "fence", "abort", "spawn"] as const)
  test(`transport ${phase} failure proves no dispatch with typed cause`, async () => {
    const cause = new Error(`${phase} failed`);
    const controller = new AbortController();
    const gh = new GhVcsProvider("/does-not-exist/revu-gh", {
      tokenForRepo: async () => {
        if (phase === "auth") throw cause;
        return phase === "env" ? "" : "offline-token";
      },
    });
    if (phase === "abort") controller.abort(cause);
    try {
      await gh.addIssueCommentReaction({ repo: "o/r", number: 1 }, "123", "eyes", {
        signal: controller.signal,
        beforeWrite: () => {
          if (phase === "fence") throw cause;
        },
      });
      throw new Error("expected transport rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(VcsWriteNotDispatched);
      expect((error as VcsWriteNotDispatched).cause).toBeTruthy();
      if (["auth", "fence", "abort"].includes(phase))
        expect((error as VcsWriteNotDispatched).cause).toBe(cause);
    }
  });

test("late no-write settlement preserves successor eyes and reply state", async () => {
  const f = await serviceFixture();
  const owner = { ...f.key, owner: "old", at: f.at };
  try {
    expect(f.state.acquireCommandEffects(owner)).toBe(true);
    f.state.recordPrCommandReactionIntent({ ...owner, content: "eyes" });
    expect(f.state.prepareCommandEffect({ ...owner, effect: "eyes-add" })).toBe(true);
    const oldAttempt = f.state.beginEyesAttempt(owner);
    f.state.releaseCommandEffects(owner);
    const successor = { ...owner, owner: "new", at: new Date(Date.parse(f.at) + 60_000).toISOString() };
    expect(f.state.acquireCommandEffects(successor)).toBe(true);
    expect(f.state.prepareCommandEffect({ ...successor, effect: "eyes-add" })).toBe(true);
    const nextAttempt = f.state.beginEyesAttempt(successor);
    const before = f.state.getCommandEffect({ ...f.key, effect: "eyes-add" });
    f.state.settleEffectNotDispatched({
      ...owner,
      kind: "eyes-add",
      identity: { attempts: 1, eyesAttempt: oldAttempt },
    });
    expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-add" })).toEqual(before);
    expect(f.state.hasUnresolvedEyes(f.key)).toBe(true);
    // Idempotent definitive evidence cannot settle a successor's separate request.
    f.state.settleEffectNotDispatched({
      ...owner,
      kind: "eyes-add",
      identity: { attempts: 1, eyesAttempt: oldAttempt },
    });
    f.state.settleEyesAttempt({ id: nextAttempt, at: successor.at, outcome: "success" });
    expect(f.state.hasUnresolvedEyes(f.key)).toBe(false);
    expect(
      f.state.claimPrCommand({
        ...f.key,
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "claim",
      }),
    ).toBe(true);
    expect(
      f.state.finishPrCommand({ ...f.key, claim_token: "claim", status: "completed", reply: "done" }),
    ).toBe(true);
    expect(f.state.acquirePrCommandDelivery({ ...f.key, owner: "new", staleBefore: f.at })).toBe(true);
    f.state.recordPrCommandReplyAttempt({ ...f.key, owner: "new", at: successor.at, reply_kind: "text" });
    const receipt = f.state.getPrCommand(f.key);
    f.state.settleEffectNotDispatched({
      ...owner,
      kind: "reply",
      identity: { attempts: receipt?.delivery_attempts ?? 1, previousReplyAttempt: null },
    });
    expect(f.state.getPrCommand(f.key)).toEqual(receipt);
  } finally {
    f.state.close();
  }
});

test("unsent reply clears only its ambiguity and retains D backoff", async () => {
  const f = await serviceFixture();
  const gh = new GhVcsProvider("never-spawn", {
    tokenForRepo: async () => {
      throw new Error("HTTP 500");
    },
  });
  f.provider.postIssueComment = gh.postIssueComment.bind(gh);
  try {
    expect(
      f.state.claimPrCommand({
        ...f.key,
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "claim",
      }),
    ).toBe(true);
    expect(
      f.state.finishPrCommand({ ...f.key, claim_token: "claim", status: "completed", reply: "done" }),
    ).toBe(true);
    await deliverCommand({ state: f.state, vcs: f.provider, ref: f.pr, post: true, now: f.clock.now }, "123");
    expect(f.state.getPrCommand(f.key)?.reply_attempted_at).toBeNull();
    expect(f.state.getPrCommand(f.key)?.delivery_attempts).toBe(1);
    expect(f.state.getPrCommand(f.key)?.next_delivery_at).toBe(
      new Date(f.clock.now() + 60_000).toISOString(),
    );
  } finally {
    f.state.close();
  }
});

test("eyes timeout after spawn stays ambiguous and blocks another POST", async () => {
  const f = await serviceFixture();
  const t = await transport(true);
  const gh = new GhVcsProvider(t.bin, { timeoutMs: 2_000, tokenForRepo: async () => "offline-token" });
  f.provider.addIssueCommentReaction = gh.addIssueCommentReaction.bind(gh);
  const opts = {
    state: f.state,
    ref: f.pr,
    vcs: f.provider,
    post: true,
    expectedBotLogin: "revu[bot]",
    now: f.clock.now,
  };
  try {
    await addCommandEyes(opts, "123", () => true);
    expect(await t.calls()).toBe("POST\n");
    expect(f.state.hasUnresolvedEyes(f.key)).toBe(true);
    await f.clock.advance(60_000);
    await addCommandEyes(opts, "123", () => true);
    expect(await t.calls()).toBe("POST\n");
    expect(f.state.hasUnresolvedEyes(f.key)).toBe(true);
  } finally {
    f.state.close();
    await rm(t.dir, { recursive: true, force: true });
  }
});
