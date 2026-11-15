import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const resources: Awaited<ReturnType<typeof serviceFixture>>[] = [];
afterEach(() => {
  for (const f of resources.splice(0)) f.state.close();
  setSystemTime();
});
async function fixture() {
  const f = await serviceFixture();
  resources.push(f);
  setSystemTime(f.clock.now());
  const opts = {
    post: true,
    ref: f.pr,
    state: f.state,
    vcs: f.provider,
    expectedBotLogin: "revu[bot]",
    now: () => f.clock.now(),
    acquireReviewLease: () => true,
    review: async () => {
      f.effects.push("review");
      return {};
    },
  };
  const claim = (id: string, token = id) =>
    f.state.claimPrCommand({
      ...f.key,
      comment_id: id,
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: token,
    });
  const enqueue = (id: string, created = f.at) => {
    f.state.admitWebhookDelivery(
      {
        ...f.key,
        comment_id: id,
        delivery_id: id,
        event: "issue_comment",
        actor: "owner",
        command: "review",
        body_digest: "c".repeat(64),
        created_at: created,
        received_at: f.at,
      },
      { status: "pending_ack" },
    );
    expect(
      f.state.claimWebhookDelivery({ delivery_id: id, owner: "worker", lane: "ack", now: f.at }),
    ).toBeTruthy();
    f.state.recordWebhookHead({
      ...webhookClaimFence(f.state.getWebhookDelivery(id)),
      delivery_id: id,
      owner: "worker",
      head: f.pr.head_sha,
    });
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery(id)),
        delivery_id: id,
        owner: "worker",
        status: "queued",
        now: f.at,
      }),
    ).toBe(true);
  };
  return { ...f, opts, claim, enqueue };
}

test("poll revalidates a queued blocker that terminates during eyes reconciliation", async () => {
  const f = await fixture();
  f.enqueue("100", new Date(Date.parse(f.at) - 1000).toISOString());
  const list = f.provider.listIssueCommentReactions;
  if (!list) throw new Error("missing reaction listing");
  const evidence: {
    blocker: string | null | undefined;
    delivery: ReturnType<typeof f.state.claimWebhookDelivery>;
    claimed: boolean;
    finished: boolean;
  }[] = [];
  f.provider.listIssueCommentReactions = async () => {
    const blocker = f.state.getPrCommand(f.key)?.spend_blocked_by;
    const d = f.state.claimWebhookDelivery({
      delivery_id: "100",
      owner: "worker",
      lane: "execution",
      now: f.at,
    });
    expect(d).not.toBeNull();
    const claimed = f.state.claimWebhookPrCommand({
      ...webhookClaimFence(f.state.getWebhookDelivery("100")),
      ...f.key,
      comment_id: "100",
      delivery_id: "100",
      owner: "worker",
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "old",
    });
    const finished = f.state.finishPrCommand({
      ...f.key,
      comment_id: "100",
      claim_token: "old",
      status: "refused",
      reply: "ack-only",
    });
    evidence.push({ blocker, delivery: d, claimed, finished });
    f.provider.listIssueCommentReactions = list;
    return [];
  };
  await processPrCommand(f.opts, f.comment);
  expect(evidence).toHaveLength(1);
  expect(evidence[0]).toMatchObject({
    blocker: "100",
    delivery: { delivery_id: "100" },
    claimed: true,
    finished: true,
  });
  expect(f.effects).toContain("review");
  expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "completed", spend_blocked_by: null });
});

test("claimed polling work stays running despite its queued webhook row and a late older comment", async () => {
  const f = await fixture();
  f.enqueue("123");
  const list = f.provider.listIssueCommentReactions;
  if (!list) throw new Error("missing reaction listing");
  const winners: { first: string | undefined; blocker: string | null }[] = [];
  f.provider.listIssueCommentReactions = async () => {
    f.enqueue("100", new Date(Date.parse(f.at) - 1000).toISOString());
    winners.push({
      first: f.state.firstWebhookSpend(f.key)?.comment_id,
      blocker: f.state.commandSpendBlocker({ ...f.key, comment_id: "100" }),
    });
    f.provider.listIssueCommentReactions = list;
    return [];
  };
  await processPrCommand(f.opts, f.comment);
  expect(winners).toEqual([{ first: "123", blocker: "123" }]);
  expect(f.effects).toContain("review");
  expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
});

test("polling fixer persists dispatch immediately before its first Runner call", async () => {
  const f = await fixture();
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repo");
  repo.fix_agent = true;
  const fp = "d".repeat(40);
  spyOn(f.state, "listOpenFindings").mockReturnValue([
    {
      fingerprint: fp,
      comment_id: "12",
      file: "src/a.ts",
      line: 1,
      severity: "medium",
    } as ReturnType<typeof f.state.listOpenFindings>[number],
  ]);
  f.provider.listThreads = async () =>
    ({
      status: "ok",
      threads: [
        {
          id: "thread",
          fingerprint: fp,
          resolved: false,
          comments: [{ body: "bug" }],
        },
      ],
    }) as Awaited<ReturnType<typeof f.provider.listThreads>>;
  let calls = 0;
  const host = buildCommandHost({
    ...f,
    repo,
    repoPath: ".",
    deps: {
      runner: {
        ...f.runner,
        run: async (input) => {
          calls++;
          expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeTruthy();
          return f.runner.run(input);
        },
      },
      fix: async (input) => {
        expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeNull();
        await input.runner.run({ agent: "fixer", prompt: "", cwd: "." });
        return { status: "completed", reply: "fixed", cost_complete: true };
      },
    },
  });
  try {
    await processPrCommand(host.opts, { ...f.comment, body: "@revu fix" });
    expect(calls).toBe(1);
    expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "completed" });
    expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeTruthy();
  } finally {
    host.release();
  }
});

test("eyes cleanup uses its own one-minute schedule after repeated ack failures", async () => {
  const f = await fixture();
  const react = f.provider.addIssueCommentReaction;
  let ackAttempts = 0;
  let deletes = 0;
  f.provider.addIssueCommentReaction = async (...args) => {
    if (args[2] !== "eyes" && ++ackAttempts <= 3) throw new Error("ack unavailable");
    const result = await react?.(...args);
    return result || undefined;
  };
  f.provider.deleteIssueCommentReaction = async () => {
    if (++deletes === 1) throw new Error("delete unavailable");
    return "deleted";
  };
  // Failure acknowledgements retain their independent ack-before-eyes schedule.
  await processPrCommand(
    {
      ...f.opts,
      review: async () => {
        throw new Error("review failed");
      },
    },
    f.comment,
  );
  for (const delay of [60_000, 300_000, 900_000]) {
    await f.clock.advance(delay);
    setSystemTime(f.clock.now());
    await deliverCommand(f.opts, "123");
  }
  expect(ackAttempts).toBe(4);
  expect(deletes).toBe(1);
  const due = f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" })?.next_at;
  expect(Date.parse(due ?? "") - f.clock.now()).toBe(60_000);
  await f.clock.advance(59_999);
  setSystemTime(f.clock.now());
  await deliverCommand(f.opts, "123");
  expect(deletes).toBe(1);
  await f.clock.advance(1);
  setSystemTime(f.clock.now());
  expect(
    f.state.listCommandMaintenancePrs({ at: new Date(f.clock.now()).toISOString(), staleBefore: f.at }),
  ).toContainEqual({ repo: "o/r", pr: 1 });
  await deliverCommand(f.opts, "123");
  expect(deletes).toBe(2);
  expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
});

for (const mutation of ["completion", "error"] as const) {
  test(`revoked delivery owner cannot persist ${mutation} after retry and successor failure`, async () => {
    const f = await fixture();
    expect(f.claim("123", "claim")).toBe(true);
    f.state.finishPrCommand({ ...f.key, claim_token: "claim", status: "completed", reply: "done" });
    expect(f.state.acquirePrCommandDelivery({ ...f.key, owner: "old", staleBefore: f.at })).toBe(true);
    // Simulate suspension after owns() but before the database mutation.
    await f.clock.advance(600_001);
    setSystemTime(f.clock.now());
    expect(f.state.retryPrCommandDelivery(f.key)).toBe(true);
    expect(f.state.acquirePrCommandDelivery({ ...f.key, owner: "new", staleBefore: f.at })).toBe(true);
    f.state.recordPrCommandDeliveryError({
      ...f.key,
      owner: "new",
      stuck: true,
      error: "HTTP 403 successor",
    } as Parameters<typeof f.state.recordPrCommandDeliveryError>[0]);
    const before = f.state.getPrCommand(f.key);
    expect(() =>
      mutation === "completion"
        ? f.state.markPrCommandReplyPosted({ ...f.key, owner: "old", reply_comment_id: "999" } as Parameters<
            typeof f.state.markPrCommandReplyPosted
          >[0])
        : f.state.recordPrCommandDeliveryError({
            ...f.key,
            owner: "old",
            error: "late error",
            next_delivery_at: f.at,
          } as Parameters<typeof f.state.recordPrCommandDeliveryError>[0]),
    ).toThrow(/ownership|persistence rejected/);
    expect(f.state.getPrCommand(f.key)).toEqual(before);
  });
}
