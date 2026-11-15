import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import {
  addCommandEyes,
  completeCommandReactions,
  removeCommandEyes,
} from "../src/feedback/command-reactions.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { type DeliveryEffect, EFFECT_RETRY_TABLE, prepareEffectDispatch } from "../src/webhook/lifecycle.ts";
import { checkedGhResponses } from "./helpers/webhook-worker/gh-responses.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());
for (const [phase, effects] of Object.entries(EFFECT_RETRY_TABLE)) {
  for (const kind of ["eyes-add", "eyes-delete", "ack-add", "reply", "fix-ref"] as const) {
    test(`dispatch eligibility follows ${phase}/${kind}/${effects[kind]}`, () => {
      const at = "2026-10-31T00:02:00.000Z";
      const result = prepareEffectDispatch(
        kind as DeliveryEffect,
        {
          phase: phase as keyof typeof EFFECT_RETRY_TABLE,
          trustedIntent: true,
          replyConfirmed: kind === "eyes-delete" || kind === "ack-add",
          ackAdded: true,
          successfulReview: false,
          fixPublication: true,
          due: "2099-01-01T00:00:00.000Z",
        },
        { attempts: 3, started_at: "2026-10-31T00:00:00.000Z" },
        { attempts: 3 },
        at,
      );
      expect(result.allowed).toBe(effects[kind] !== "I" && !(kind === "reply" && phase === "cleanup"));
      expect(result.attempts).toBe(3);
      expect(result.next_at).toBe("2026-10-31T00:17:00.000Z");
    });
  }
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const f = await serviceFixture();
  setSystemTime(f.clock.now());
  const dir = await mkdtemp(join(tmpdir(), "revu-effect-dispatch-"));
  const bin = join(dir, "gh.ts");
  const log = join(dir, "calls.json");
  const comment = {
    id: 999,
    body: "done",
    user: { login: "revu[bot]", type: "Bot" },
    author_association: "NONE",
    created_at: "2026-10-28T00:00:00Z",
    updated_at: "2026-10-28T00:00:00Z",
  };
  const reaction = { id: 4 };
  await checkedGhResponses([comment], (gh) => gh.postIssueComment(f.pr, "done"));
  await checkedGhResponses([reaction], (gh) => gh.addIssueCommentReaction(f.pr, "123", "eyes"));
  await checkedGhResponses([[]], (gh) => gh.listIssueCommentReactions(f.pr, "123", { content: "eyes" }));
  await checkedGhResponses([[]], (gh) => gh.listIssueComments(f.pr));
  await Bun.write(
    bin,
    [
      "#!/usr/bin/env bun",
      "await Bun.stdin.text();",
      `const log = ${JSON.stringify(log)};`,
      "const calls = await Bun.file(log).exists() ? await Bun.file(log).json() : [];",
      "const args = Bun.argv.slice(2); calls.push(args); await Bun.write(log, JSON.stringify(calls));",
      "const write = args.includes('POST') || args.includes('DELETE');",
      `process.stdout.write(JSON.stringify(write ? (args.some((arg) => arg.endsWith('/comments')) ? ${JSON.stringify(comment)} : ${JSON.stringify(reaction)}) : []));`,
    ].join("\n"),
  );
  await chmod(bin, 0o755);
  const refreshing = gate();
  const refreshed = gate();
  let tokens = 0;
  let pauseAt = 2; // Reaction listing is a read, then the write refresh blocks.
  const vcs = new GhVcsProvider(bin, {
    tokenForRepo: async () => {
      if (++tokens === pauseAt) {
        refreshing.resolve();
        await refreshed.promise;
      }
      return "fake-token";
    },
  });
  const opts = {
    post: true,
    state: f.state,
    ref: f.pr,
    vcs,
    expectedBotLogin: "revu[bot]",
    now: () => f.clock.now(),
  };
  const terminal = (command: "review" | "ignore" = "review") => {
    expect(
      f.state.claimPrCommand({
        ...f.key,
        command,
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "claim",
      }),
    ).toBe(true);
    expect(
      f.state.finishPrCommand({
        ...f.key,
        claim_token: "claim",
        status: "completed",
        reply: "done",
        at: f.at,
      }),
    ).toBe(true);
  };
  const calls = async (): Promise<string[][]> => ((await Bun.file(log).exists()) ? Bun.file(log).json() : []);
  return {
    ...f,
    opts,
    terminal,
    refreshing,
    refreshed,
    calls,
    pauseFirst: () => {
      pauseAt = 1;
    },
    close: async () => {
      refreshed.resolve();
      f.state.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const event of ["retirement", "reply confirmation"] as const) {
  test(`eyes dispatch rechecks ${event} after authentication`, async () => {
    const f = await fixture();
    if (event === "retirement") f.enqueue();
    const pending = addCommandEyes(f.opts, f.key.comment_id, () => true);
    try {
      await f.refreshing.promise;
      if (event === "retirement") f.state.cancelQueuedWebhookDeliveries(f.key);
      else {
        f.terminal();
        f.state.markPrCommandReplyPosted(f.key);
      }
      f.refreshed.resolve();
      await pending;
      expect((await f.calls()).filter((args) => args.includes("POST"))).toHaveLength(0);
      expect(f.state.hasUnresolvedEyes(f.key)).toBe(false);
      expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-add" })).toMatchObject({
        attempts: 0,
        next_at: null,
      });
      if (event === "retirement") {
        expect(await removeCommandEyes(f.opts, f.key.comment_id, () => true)).toBe(true);
        expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
      }
    } finally {
      f.refreshed.resolve();
      await pending;
      await f.close();
    }
  });
}

test("fix-ref dispatch rechecks publication and anchors the prepared D step", async () => {
  const f = await fixture();
  try {
    expect(
      f.state.claimPrCommand({
        ...f.key,
        command: "fix",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "fix",
      }),
    ).toBe(true);
    const publication = { ...f.key, claim_token: "fix", branch: "revu/fix", commit: "b".repeat(40) };
    f.state.recordPrCommandFixPublication({
      ...publication,
      fix_branch: publication.branch,
      fix_commit: publication.commit,
    });
    const owner = { ...f.key, owner: "effect", at: f.at };
    expect(f.state.acquireCommandEffects(owner)).toBe(true);
    const staleBefore = new Date(f.clock.now() + 1).toISOString();
    expect(f.state.preparePrCommandFixRecovery({ ...owner, ...publication, staleBefore })).toBe(true);
    await f.clock.advance(120_000);
    const at = new Date(f.clock.now()).toISOString();
    const identity = {
      attempts: 1,
      claim_token: "fix",
      branch: publication.branch,
      commit: publication.commit,
      staleBefore,
    };
    const saved = f.state.getCommandEffect({ ...f.key, effect: "fix-ref" });
    expect(
      f.state.prepareEffectDispatch({ ...owner, kind: "fix-ref", identity, at, owns: () => false }),
    ).toBe(false);
    expect(f.state.getCommandEffect({ ...f.key, effect: "fix-ref" })).toEqual(saved);
    expect(f.state.prepareEffectDispatch({ ...owner, kind: "fix-ref", identity, at, owns: () => true })).toBe(
      true,
    );
    expect(f.state.getCommandEffect({ ...f.key, effect: "fix-ref" })).toMatchObject({
      attempts: 1,
      attempted_at: at,
      next_at: new Date(f.clock.now() + 60_000).toISOString(),
    });
  } finally {
    await f.close();
  }
});

for (const effect of ["eyes-add", "ack-add", "eyes-delete", "reply"] as const) {
  test(`${effect} dispatch anchors retry to send time and crash successor waits`, async () => {
    const f = await fixture();
    if (effect === "reply") {
      f.terminal();
      f.pauseFirst();
    }
    if (effect === "ack-add") {
      f.terminal("ignore");
      f.state.markPrCommandReplyPosted(f.key);
    }
    if (effect === "eyes-delete") {
      f.enqueue();
      f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
      f.state.recordPrCommandReactionAdded({ ...f.key, content: "eyes", reaction_id: "4" });
      f.state.cancelQueuedWebhookDeliveries(f.key);
    }
    // A process crash after the write must leave the pre-send retry receipt intact.
    const crash =
      effect === "reply"
        ? spyOn(f.state, "markPrCommandReplyPosted").mockImplementation(() => {
            throw new Error("crash");
          })
        : effect === "eyes-delete"
          ? spyOn(f.state, "recordPrCommandReactionDeleted").mockImplementation(() => {
              throw new Error("crash");
            })
          : spyOn(f.state, "recordPrCommandReactionAdded").mockImplementation(() => {
              throw new Error("crash");
            });
    const run = () =>
      effect === "reply"
        ? deliverCommand(f.opts, f.key.comment_id)
        : effect === "ack-add"
          ? completeCommandReactions(f.opts, f.key.comment_id, () => true)
          : effect === "eyes-delete"
            ? removeCommandEyes(f.opts, f.key.comment_id, () => true)
            : addCommandEyes(f.opts, f.key.comment_id, () => true);
    const pending = run().catch(() => undefined);
    try {
      await f.refreshing.promise;
      await f.clock.advance(120_000);
      setSystemTime(f.clock.now());
      const send = f.clock.now();
      f.refreshed.resolve();
      await pending;
      expect(crash).toHaveBeenCalledTimes(1);
      const due = new Date(send + 60_000).toISOString();
      if (effect === "reply") {
        expect(crash).toHaveBeenCalledWith(expect.objectContaining({ reply_comment_id: "999" }));
        expect(f.state.getPrCommand(f.key)).toMatchObject({
          reply_posted_at: null,
          delivery_attempts: 1,
          reply_attempted_at: new Date(send).toISOString(),
          next_delivery_at: due,
        });
      } else
        expect(f.state.getCommandEffect({ ...f.key, effect })).toMatchObject({
          attempts: 1,
          attempted_at: new Date(send).toISOString(),
          next_at: due,
        });
      const before = (await f.calls()).length;
      crash.mockRestore();
      await f.clock.advance(59_999);
      setSystemTime(f.clock.now());
      await run();
      expect((await f.calls()).length).toBe(before);
    } finally {
      f.refreshed.resolve();
      await pending;
      crash.mockRestore();
      await f.close();
    }
  });
}
